// Ledger size inspection, path-dictionary + Zstd column compaction, and 2B/2A retention pruning.
//
// Modes:
//   - 'ledger_only'  (2B, Owner default): Permanently keeps `usage_daily_rollup`, `session_model_usage`,
//     `sessions_view`, topic-link/session-anchor events, and per-host vector-clock head anchors;
//     prunes fine-grained step rows older than `hotDays` and compacts remaining rows in-place.
//   - 'cold_archive' (2A): Atomically exports prunable step rows older than `hotDays` into monthly
//     `~/.yunna/archives/events-YYYY-MM.jsonl.zst` bundles (deduplicated by `event_id`) before pruning.
//
// Safety invariant: `te_immutable_update` and `te_immutable_delete` triggers are always restored
// inside the same SQLite transaction before COMMIT (and rolled back automatically on any error).

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { RETENTION_MODES } from '../contracts/api-contract.mjs'
import { fail } from '../lib/errors.mjs'
import { hydrateTraceRow, packTraceColumns } from '../lib/trace-zstd-codec.mjs'
import { IMMUTABLE_TRIGGERS_SQL } from './schema.mjs'

const DAY_MS = 24 * 3_600_000
const COMPACT_BATCH_SIZE = 2_000

// Never prune session.* lifecycle/topic-link anchors or the newest event per origin_host (preserves vector-clock watermarks & hash tail).
const PRUNABLE_PREDICATE_SQL = `
  ts_ms < ?1
  AND kind NOT LIKE 'session.%'
  AND seq NOT IN (
    SELECT MAX(seq) FROM trace_events GROUP BY origin_host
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

function writeMonthlyColdArchives(archivesDir, rows, resolvePathById) {
  if (!rows.length) return []
  fs.mkdirSync(archivesDir, { recursive: true, mode: 0o700 })
  /** @type {Map<string, Record<string, any>[]>} */
  const byMonth = new Map()
  for (const rawRow of rows) {
    const hydrated = hydrateTraceRow(rawRow, resolvePathById)
    const ym = formatYearMonth(Number(hydrated.ts_ms))
    let bucket = byMonth.get(ym)
    if (!bucket) {
      bucket = []
      byMonth.set(ym, bucket)
    }
    bucket.push(hydrated)
  }

  const touched = []
  for (const [ym, monthRows] of byMonth.entries()) {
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
    fs.renameSync(tmpPath, targetPath)
    touched.push(fileName)
  }
  touched.sort()
  return touched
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
      SELECT seq, source_kind, kind, attrs_json, raw_ref_json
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
    const clampedDays = Math.min(3650, Math.max(7, Math.trunc(Number(hotDays) || 30)))
    const cutoffMs = nowMs - clampedDays * DAY_MS
    const beforeBytes = statBytesSafe(dbPath) + statBytesSafe(dbPath && dbPath !== ':memory:' ? `${dbPath}-wal` : null)

    let prunedEvents = 0
    let archivedEvents = 0
    let compressedRows = 0
    const touchedArchives = new Set()

    // Phase 1 & 2: Batch archive (when 2A 'cold_archive') + prune expired step rows + pack remaining hot rows
    withTransaction(() => {
      db.exec('DROP TRIGGER IF EXISTS te_immutable_update; DROP TRIGGER IF EXISTS te_immutable_delete;')
      try {
        while (true) {
          const batch = stmts.selectPrunableBatch.all(cutoffMs)
          if (batch.length === 0) break
          if (mode === 'cold_archive') {
            if (!archivesDir) fail('YUNNA_ARCHIVE_DIR_REQUIRED', 'cold_archive 模式需要有效的归档目录')
            const written = writeMonthlyColdArchives(archivesDir, batch, resolvePathById)
            for (const f of written) touchedArchives.add(f)
            archivedEvents += batch.length
          }
          const seqJson = JSON.stringify(batch.map(r => r.seq))
          stmts.deleteFtsBySeqList.run(seqJson)
          const delRes = stmts.deleteBySeqList.run(seqJson)
          prunedEvents += Number(delRes.changes ?? 0)
          if (batch.length < COMPACT_BATCH_SIZE) break
        }

        let cursorSeq = 0
        while (true) {
          const hotBatch = stmts.selectUnpackedHot.all(cursorSeq)
          if (hotBatch.length === 0) break
          for (const row of hotBatch) {
            cursorSeq = Number(row.seq)
            const packed = packTraceColumns(row, internPath)
            if (packed.attrs_zst !== null || packed.raw_zst !== null) {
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
      archive_files: [...touchedArchives].sort(),
    }
  }

  return {
    getLedgerStatus,
    compactLedger,
  }
}
