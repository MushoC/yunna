// Ledger size inspection, path-dictionary + Zstd column compaction, and 2B/2A retention pruning.
//
// Modes:
//   - 'ledger_only'  (2B, Owner default): Permanently preserves all billing/token usage rows (Zstd-packed),
//     `usage_daily_rollup`, `session_model_usage`, `sessions_view`, `session.*` / `chat.compact` anchors,
//     archive first-message redaction anchors, and per-host vector-clock head anchors (`MAX(origin_seq)` & `MAX(seq)`);
//     prunes non-ledger fine-grained step rows (`tool.*`, non-billing `turn.*`, `gov.*`) older than `hotDays`.
//   - 'cold_archive' (2A): Strictly hydrates and stages prunable step rows into monthly
//     `~/.yunna/archives/events-YYYY-MM.jsonl.zst` bundles (single-pass per month, published only after SQLite COMMIT).

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fail } from '../lib/errors.mjs'
import { hydrateTraceRow, packTraceColumns } from '../lib/trace-zstd-codec.mjs'
import { IMMUTABLE_TRIGGERS_SQL } from './schema.mjs'

const DAY_MS = 24 * 3_600_000
const COMPACT_BATCH_SIZE = 2_000

// Permanently keep all token/cost ledger rows, session/compaction anchors, archive first-message redaction anchors,
// and both MAX(origin_seq) (vector clock watermark) and MAX(seq) (projection watermark) per origin_host.
const PRUNABLE_PREDICATE_SQL = `
  ts_ms < ?1
  AND kind NOT LIKE 'session.%'
  AND kind <> 'chat.compact'
  AND tokens_in IS NULL
  AND tokens_out IS NULL
  AND tokens_cache_rd IS NULL
  AND tokens_cache_wr IS NULL
  AND tokens_reasoning IS NULL
  AND cost_usd IS NULL
  AND seq NOT IN (
    SELECT MAX(seq) FROM trace_events GROUP BY origin_host
  )
  AND NOT EXISTS (
    SELECT 1 FROM (
      SELECT origin_host AS h, MAX(origin_seq) AS max_oseq
      FROM trace_events GROUP BY origin_host
    ) wm
    WHERE wm.h = trace_events.origin_host AND wm.max_oseq = trace_events.origin_seq
  )
  AND NOT (
    source_kind = 'archive_import'
    AND seq IN (
      SELECT MIN(seq) FROM trace_events WHERE source_kind = 'archive_import' GROUP BY session_id
    )
  )
`

function statBytesSafe(filePath) {
  if (!filePath || filePath === ':memory:') return 0
  try {
    return fs.statSync(filePath).size
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.warn(`[yunna-ledger] stat failed for ${filePath}: ${err instanceof Error ? err.message : String(err)}`)
    }
    return 0
  }
}

function listColdArchives(archivesDir) {
  if (!archivesDir) return { count: 0, bytes: 0, files: [] }
  let entries = []
  try {
    entries = fs.readdirSync(archivesDir, { withFileTypes: true })
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.warn(`[yunna-ledger] readdir failed for ${archivesDir}: ${err instanceof Error ? err.message : String(err)}`)
    }
    return { count: 0, bytes: 0, files: [] }
  }
  let bytes = 0
  const files = []
  for (const ent of entries) {
    if (!ent.isFile() || !/^events-\d{4}-\d{2}\.jsonl\.zst$/.test(ent.name)) continue
    const full = path.join(archivesDir, ent.name)
    bytes += statBytesSafe(full)
    files.push(ent.name)
  }
  files.sort()
  return { count: files.length, bytes, files }
}

function formatYearMonth(tsMs) {
  const d = new Date(tsMs)
  if (!Number.isFinite(d.getTime())) return '1970-01'
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

/**
 * Stage monthly `.jsonl.zst` archive files to `.tmp` paths in a single pass per month.
 * Returns `{ staged: Array<{ tmpPath: string, targetPath: string, fileName: string }> }` so caller
 * publishes via atomic `renameSync` only after SQLite `COMMIT` succeeds (and unlinks `.tmp` on rollback).
 */
function stageMonthlyColdArchives(archivesDir, byMonthRows) {
  if (byMonthRows.size === 0) return []
  fs.mkdirSync(archivesDir, { recursive: true, mode: 0o700 })
  const staged = []
  try {
    for (const [ym, monthRows] of byMonthRows.entries()) {
      const fileName = `events-${ym}.jsonl.zst`
      const targetPath = path.join(archivesDir, fileName)
      const byEventId = new Map()

      if (fs.existsSync(targetPath)) {
        try {
          const existingText = zlib.zstdDecompressSync(fs.readFileSync(targetPath)).toString('utf8')
          for (const line of existingText.split('\n')) {
            if (!line.trim()) continue
            const parsed = JSON.parse(line)
            if (parsed && typeof parsed.event_id === 'string') byEventId.set(parsed.event_id, line)
          }
        } catch (err) {
          fail('YUNNA_ARCHIVE_READ_FAILED', `读取既有冷归档包失败 (${fileName})：${err instanceof Error ? err.message : String(err)}`)
        }
      }

      for (const row of monthRows) {
        if (typeof row.event_id === 'string' && !byEventId.has(row.event_id)) {
          byEventId.set(row.event_id, JSON.stringify(row))
        }
      }

      const body = [...byEventId.values()].join('\n') + '\n'
      const compressed = zlib.zstdCompressSync(Buffer.from(body, 'utf8'))
      const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`
      fs.writeFileSync(tmpPath, compressed, { mode: 0o600 })
      staged.push({ tmpPath, targetPath, fileName })
    }
    return staged
  } catch (err) {
    for (const s of staged) {
      try { fs.unlinkSync(s.tmpPath) } catch (uErr) { void uErr }
    }
    throw err
  }
}

export function createLedgerMaintenance({
  db,
  dbPath,
  withTransaction,
  internPath,
  resolvePathById,
}) {
  const stmts = {
    totals: db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM trace_events) AS total_events,
        (SELECT COUNT(*) FROM trace_events WHERE ${PRUNABLE_PREDICATE_SQL}) AS prunable_events,
        (SELECT COUNT(*) FROM source_files) AS source_files_count
    `),
    selectPrunableBatch: db.prepare(`
      SELECT * FROM trace_events
      WHERE ${PRUNABLE_PREDICATE_SQL}
      ORDER BY seq ASC
      LIMIT ${COMPACT_BATCH_SIZE}
    `),
    deleteBySeqList: db.prepare(`
      DELETE FROM trace_events WHERE seq IN (SELECT value FROM json_each(?))
    `),
    deleteFtsBySeqList: db.prepare(`
      DELETE FROM trace_events_fts WHERE rowid IN (SELECT value FROM json_each(?))
    `),
    selectUnpackedHot: db.prepare(`
      SELECT seq, session_id, project_id, source_kind, kind,
             tokens_in, tokens_out, tokens_cache_rd, tokens_cache_wr, cost_usd,
             attrs_json, raw_ref_json, attrs_zst, raw_zst
      FROM trace_events
      WHERE seq > ?
        AND ((attrs_zst IS NULL AND LENGTH(attrs_json) > 72)
          OR (raw_zst IS NULL AND raw_ref_json IS NOT NULL AND LENGTH(raw_ref_json) > 32 AND instr(raw_ref_json, '"agy_db"') = 0))
      ORDER BY seq ASC
      LIMIT ${COMPACT_BATCH_SIZE}
    `),
    updatePackedRow: db.prepare(`
      UPDATE trace_events
      SET attrs_json = ?, raw_ref_json = ?, attrs_zst = ?, raw_zst = ?
      WHERE seq = ?
    `),
  }

  function getLedgerStatus({
    mode = 'ledger_only',
    hotDays = 30,
    archivesDir = null,
    nowMs = Date.now(),
  } = {}) {
    const validMode = mode === 'cold_archive' ? 'cold_archive' : 'ledger_only'
    const clampedDays = Math.min(3650, Math.max(7, Math.trunc(Number(hotDays) || 30)))
    const cutoffMs = nowMs - clampedDays * DAY_MS
    const counts = stmts.totals.get(cutoffMs) ?? { total_events: 0, prunable_events: 0, source_files_count: 0 }
    const totalEvents = Number(counts.total_events ?? 0)
    const prunableEvents = Number(counts.prunable_events ?? 0)
    const archives = listColdArchives(archivesDir)
    return {
      ok: true,
      mode: validMode,
      hot_days: clampedDays,
      db_bytes: statBytesSafe(dbPath),
      wal_bytes: statBytesSafe(dbPath && dbPath !== ':memory:' ? `${dbPath}-wal` : null),
      total_events: totalEvents,
      hot_events: Math.max(0, totalEvents - prunableEvents),
      prunable_events: prunableEvents,
      source_files_count: Number(counts.source_files_count ?? 0),
      cold_archives_count: archives.count,
      cold_archives_bytes: archives.bytes,
    }
  }

  function compactLedger({
    mode = 'ledger_only',
    hotDays = 30,
    archivesDir = null,
    nowMs = Date.now(),
    vacuum = true,
  } = {}) {
    if (mode !== 'ledger_only' && mode !== 'cold_archive') {
      fail('YUNNA_RETENTION_INVALID', `不支持的账本保留模式：${mode}`)
    }
    if (mode === 'cold_archive' && !archivesDir) {
      fail('YUNNA_ARCHIVE_DIR_REQUIRED', 'cold_archive 模式需要有效的归档目录')
    }
    const clampedDays = Math.min(3650, Math.max(7, Math.trunc(Number(hotDays) || 30)))
    const cutoffMs = nowMs - clampedDays * DAY_MS
    const beforeBytes = statBytesSafe(dbPath) + statBytesSafe(dbPath && dbPath !== ':memory:' ? `${dbPath}-wal` : null)

    let prunedEvents = 0
    let archivedEvents = 0
    let compressedRows = 0
    /** @type {Array<{ tmpPath: string, targetPath: string, fileName: string }>} */
    let stagedArchives = []

    try {
      withTransaction(() => {
        /** @type {Map<string, Record<string, any>[]>} */
        const byMonthRows = new Map()
        db.exec('DROP TRIGGER IF EXISTS te_immutable_update; DROP TRIGGER IF EXISTS te_immutable_delete;')
        try {
          while (true) {
            const batch = stmts.selectPrunableBatch.all(cutoffMs)
            if (batch.length === 0) break
            if (mode === 'cold_archive') {
              for (const rawRow of batch) {
                // Strict hydration guarantees we NEVER prune a row whose compressed body or path dictionary cannot be restored.
                const hydrated = hydrateTraceRow(rawRow, resolvePathById, { strict: true })
                const ym = formatYearMonth(Number(hydrated.ts_ms))
                let bucket = byMonthRows.get(ym)
                if (!bucket) {
                  bucket = []
                  byMonthRows.set(ym, bucket)
                }
                bucket.push(hydrated)
                archivedEvents += 1
              }
            }
            const seqJson = JSON.stringify(batch.map(r => r.seq))
            stmts.deleteFtsBySeqList.run(seqJson)
            const delRes = stmts.deleteBySeqList.run(seqJson)
            prunedEvents += Number(delRes.changes ?? 0)
            if (batch.length < COMPACT_BATCH_SIZE) break
          }

          if (mode === 'cold_archive' && byMonthRows.size > 0) {
            stagedArchives = stageMonthlyColdArchives(archivesDir, byMonthRows)
          }

          let cursorSeq = 0
          while (true) {
            const hotBatch = stmts.selectUnpackedHot.all(cursorSeq)
            if (hotBatch.length === 0) break
            for (const row of hotBatch) {
              cursorSeq = Number(row.seq)
              const hadAttrsZst = row.attrs_zst instanceof Uint8Array && row.attrs_zst.byteLength > 0
              const hadRawZst = row.raw_zst instanceof Uint8Array && row.raw_zst.byteLength > 0
              const packed = packTraceColumns(row, internPath)
              const gainedAttrs = !hadAttrsZst && packed.attrs_zst !== null
              const gainedRaw = !hadRawZst && packed.raw_zst !== null
              if (gainedAttrs || gainedRaw) {
                stmts.updatePackedRow.run(
                  packed.attrs_json,
                  packed.raw_ref_json,
                  packed.attrs_zst,
                  packed.raw_zst,
                  row.seq,
                )
                compressedRows += 1
              }
            }
            if (hotBatch.length < COMPACT_BATCH_SIZE) break
          }
        } finally {
          db.exec(IMMUTABLE_TRIGGERS_SQL)
        }
      })

      // Publish staged `.tmp` archives only AFTER SQLite COMMIT succeeded!
      for (const s of stagedArchives) {
        fs.renameSync(s.tmpPath, s.targetPath)
      }
    } catch (err) {
      for (const s of stagedArchives) {
        try { fs.unlinkSync(s.tmpPath) } catch (uErr) { void uErr }
      }
      throw err
    }

    if (dbPath && dbPath !== ':memory:' && (prunedEvents > 0 || compressedRows > 0)) {
      try {
        if (vacuum) db.exec('VACUUM;')
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
      } catch (err) {
        console.warn(`[yunna-ledger] post-compact vacuum/checkpoint skipped: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const afterBytes = statBytesSafe(dbPath) + statBytesSafe(dbPath && dbPath !== ':memory:' ? `${dbPath}-wal` : null)
    return {
      ok: true,
      mode,
      hot_days: clampedDays,
      before_bytes: beforeBytes,
      after_bytes: afterBytes,
      pruned_events: prunedEvents,
      archived_events: archivedEvents,
      compressed_rows: compressedRows,
      archive_files: stagedArchives.map(s => s.fileName).sort(),
    }
  }

  return {
    getLedgerStatus,
    compactLedger,
  }
}
