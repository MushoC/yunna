// Local SQLite-WAL append-only trace engine for Yunna (host.db).
// Schema lives in ./schema.mjs; read/state queries live in ./host-db-queries.mjs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { isClaudeSshMirror } from '../lib/claude-project-key.mjs'
import { fail } from '../lib/errors.mjs'
import { resolveHostDbPath, resolveYunnaHome } from '../lib/paths.mjs'
import { randomSpanId, randomTraceId } from '../lib/trace-ids.mjs'
import { ulid } from '../lib/ulid.mjs'
import {
  clipText,
  computeContentHash,
  formatLocalDay,
  hasUsageSignal,
  isToolKind,
  isTurnKind,
  nullableInt,
  nullableReal,
  nullableText,
  parseJsonSafe,
  serializeJsonField,
} from './event-codec.mjs'
import { createHostDbQueries } from './host-db-queries.mjs'
import { createLedgerMaintenance } from './ledger-maintenance.mjs'
import { hydrateTraceRow, packTraceColumns } from '../lib/trace-zstd-codec.mjs'
import {
  HOST_IDENTITY_KV_KEY,
  HOST_IDENTITY_KV_PLUGIN_ID,
  isGenericHostId,
  resolveDefaultHostId,
} from './host-identity.mjs'
import {
  CLAUDE_MESSAGE,
  CLAUDE_REQUEST,
  CLAUDE_USAGE_APPS,
  CLAUDE_USAGE_PREDICATE,
  ensureCompressionColumns,
  HOST_DB_SCHEMA_VERSION,
  INDEX_DIET_SQL,
  INSERT_EVENT_TAIL,
  LEGACY_CHAT_USAGE,
  migrateSchema,
  readUserVersion,
  SESSION_USAGE_COLUMNS,
  USAGE_SEQ_KEY,
} from './schema.mjs'

const SQLITE_BUSY_TIMEOUT_MS = 5_000
// 不开 mmap：整库映射会让 RSS 多出一个库的大小（132 MB）；代价是看板与用量重算约慢 20 ms，库没变时本来就不重算
const SQLITE_CACHE_SIZE_KIB = -8_192
const SUMMARY_MAX_CHARS = 240
const PREVIEW_MAX_CHARS = 200
const VALID_LINK_CONFIDENCE = new Set(['exact', 'inferred'])
const NATIVE_CHAT_BODIES = new Map([['claude_cli', 'claude-cli'], ['codex_cli', 'codex-cli'], ['kimi_cli', 'kimi-cli']])

export { resolveYunnaHome, resolveHostDbPath, randomTraceId, randomSpanId, HOST_DB_SCHEMA_VERSION, formatLocalDay, hasUsageSignal }

export function openHostDb({
  dbPath = undefined,
  deskHome = undefined,
  hostId = undefined,
  allowSystemProbe = true,
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const resolvedPath = resolveHostDbPath({ dbPath, deskHome, platform, env, homeDir })
  if (resolvedPath !== ':memory:') {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 })
  }

  const db = new DatabaseSync(resolvedPath)
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = ${SQLITE_CACHE_SIZE_KIB};
      PRAGMA foreign_keys = ON;
    `)

    if (readUserVersion(db) < HOST_DB_SCHEMA_VERSION) migrateSchema(db)
    const currentVersion = readUserVersion(db)
    if (currentVersion > HOST_DB_SCHEMA_VERSION) {
      fail(
        'DESK_HOSTDB_SCHEMA_UNSUPPORTED',
        `host.db schema 版本 ${currentVersion} 高于当前支持版本 ${HOST_DB_SCHEMA_VERSION}`,
        { currentVersion, supportedVersion: HOST_DB_SCHEMA_VERSION, path: resolvedPath },
      )
    }
    db.exec(INDEX_DIET_SQL)
  } catch (error) {
    db.close()
    throw error
  }

  const persistedHostRow = db.prepare(
    'SELECT val_json FROM plugin_kv WHERE plugin_id = ? AND ns_key = ?',
  ).get(HOST_IDENTITY_KV_PLUGIN_ID, HOST_IDENTITY_KV_KEY)
  let persistedHostId = null
  if (persistedHostRow?.val_json) {
    try {
      const parsed = JSON.parse(String(persistedHostRow.val_json))
      if (typeof parsed === 'string' && parsed.trim()) persistedHostId = parsed.trim()
    } catch (err) {
      console.warn(`[yunna-hostdb] ignoring corrupt persisted host_id: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const effectiveHostId = resolveDefaultHostId({
    explicit: hostId,
    persisted: persistedHostId,
    allowSystemProbe,
    fallback: 'local-host',
    platform,
    env,
  })
  if (!isGenericHostId(effectiveHostId) && (!persistedHostId || isGenericHostId(persistedHostId))) {
    try {
      db.prepare(`
        INSERT INTO plugin_kv (plugin_id, ns_key, val_json, updated_ms)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(plugin_id, ns_key) DO UPDATE SET
          val_json   = excluded.val_json,
          updated_ms = excluded.updated_ms
      `).run(HOST_IDENTITY_KV_PLUGIN_ID, HOST_IDENTITY_KV_KEY, JSON.stringify(effectiveHostId), Date.now())
    } catch (err) {
      if (err?.errstr !== 'attempt to write a readonly database') {
        console.warn(`[yunna-hostdb] failed to persist host_id: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
  hostId = effectiveHostId

  const stmts = {
    insertEventLocal: db.prepare(`INSERT ${INSERT_EVENT_TAIL} ON CONFLICT(event_id) DO NOTHING`),
    insertEvent: db.prepare(`INSERT OR IGNORE ${INSERT_EVENT_TAIL}`),
    maxSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM trace_events'),
    claudeCallHeads: db.prepare(`
      SELECT seq, event_id FROM trace_events WHERE ${CLAUDE_USAGE_PREDICATE}
        AND ${CLAUDE_MESSAGE} = ? AND ${CLAUDE_REQUEST} = ?
      ORDER BY ts_ms, event_id LIMIT 2
    `),
    // 历史聊天没有原生会话号。仅在同机、同模型、同轮时间窗及完整用量均吻合时排除重复。
    matchingNativeCall: db.prepare(`
      SELECT 1 FROM trace_events WHERE ts_ms BETWEEN ? AND ? AND origin_host = ? AND seq <> ?
        AND source_app = ? AND kind = 'llm.call' AND billing_source = 'subscription' AND model = ?
        AND tokens_out = ? AND tokens_in + COALESCE(tokens_cache_rd,0) + COALESCE(tokens_cache_wr,0) = ?
      LIMIT 1
    `),
    matchingLegacyChats: db.prepare(`
      SELECT * FROM trace_events WHERE ${LEGACY_CHAT_USAGE}
        AND origin_host = ? AND model = ? AND tokens_out = ? AND tokens_in = ?
        AND ts_ms >= ? AND ts_ms - duration_ms <= ?
    `),
    previousCall: db.prepare('SELECT * FROM trace_events WHERE seq = ?'),
    adjustSessionUsage: db.prepare(`
      UPDATE sessions_view SET tokens_in = tokens_in + ?, tokens_out = tokens_out + ?,
        tokens_cache_rd = tokens_cache_rd + ?, tokens_cache_wr = tokens_cache_wr + ?, cost_usd = cost_usd + ?
      WHERE session_id = ?
    `),
    removeEmptyUsage: db.prepare('DELETE FROM usage_daily_rollup WHERE calls = 0'),
    upsertSessionModelUsage: db.prepare(`
      INSERT INTO session_model_usage (session_id, source_app, provider, model, billing_source, ${SESSION_USAGE_COLUMNS.join(', ')})
      VALUES (?, ?, ?, ?, ?, ${SESSION_USAGE_COLUMNS.map(() => '?').join(', ')})
      ON CONFLICT(session_id, source_app, provider, model, billing_source)
      DO UPDATE SET ${SESSION_USAGE_COLUMNS.map(col => `${col} = ${col} + excluded.${col}`).join(', ')}
    `),
    clearSessionModelUsage: db.prepare('DELETE FROM session_model_usage'),
    upsertUsageRollup: db.prepare(`
      INSERT INTO usage_daily_rollup (
        local_day, project_id, source_kind, source_app, provider, model, billing_source,
        calls, tokens_in, tokens_out, tokens_cache_rd, tokens_cache_wr, tokens_reasoning, cost_usd, updated_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(local_day, project_id, source_kind, source_app, provider, model, billing_source)
      DO UPDATE SET
        calls            = calls + excluded.calls,
        tokens_in        = tokens_in + excluded.tokens_in,
        tokens_out       = tokens_out + excluded.tokens_out,
        tokens_cache_rd  = tokens_cache_rd + excluded.tokens_cache_rd,
        tokens_cache_wr  = tokens_cache_wr + excluded.tokens_cache_wr,
        tokens_reasoning = tokens_reasoning + excluded.tokens_reasoning,
        cost_usd         = cost_usd + excluded.cost_usd,
        updated_ms       = MAX(updated_ms, excluded.updated_ms)
    `),
    upsertSessionView: db.prepare(`
      INSERT INTO sessions_view (
        session_id, source_kind, source_app, origin_host, trace_id,
        parent_session_id, project_id, cwd, entry, title,
        first_preview, last_preview, last_model,
        turn_count, tool_count,
        tokens_in, tokens_out, tokens_cache_rd, tokens_cache_wr, cost_usd,
        started_ms, last_ms, source_path, state
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?
      )
      ON CONFLICT(session_id) DO UPDATE SET
        parent_session_id = COALESCE(excluded.parent_session_id, sessions_view.parent_session_id),
        project_id        = COALESCE(excluded.project_id, sessions_view.project_id),
        cwd               = COALESCE(excluded.cwd, sessions_view.cwd),
        entry             = COALESCE(excluded.entry, sessions_view.entry),
        title             = CASE
                              WHEN excluded.last_ms >= sessions_view.last_ms AND excluded.title <> '' THEN excluded.title
                              WHEN sessions_view.title = '' THEN excluded.title
                              ELSE sessions_view.title
                            END,
        first_preview     = CASE
                              WHEN sessions_view.first_preview IS NULL THEN excluded.first_preview
                              WHEN excluded.started_ms < sessions_view.started_ms AND excluded.first_preview IS NOT NULL THEN excluded.first_preview
                              ELSE sessions_view.first_preview
                            END,
        last_preview      = CASE
                              WHEN excluded.last_ms >= sessions_view.last_ms THEN COALESCE(excluded.last_preview, sessions_view.last_preview)
                              ELSE COALESCE(sessions_view.last_preview, excluded.last_preview)
                            END,
        last_model        = CASE
                              WHEN excluded.last_ms >= sessions_view.last_ms THEN COALESCE(excluded.last_model, sessions_view.last_model)
                              ELSE COALESCE(sessions_view.last_model, excluded.last_model)
                            END,
        turn_count        = sessions_view.turn_count + excluded.turn_count,
        tool_count        = sessions_view.tool_count + excluded.tool_count,
        tokens_in         = sessions_view.tokens_in + excluded.tokens_in,
        tokens_out        = sessions_view.tokens_out + excluded.tokens_out,
        tokens_cache_rd   = sessions_view.tokens_cache_rd + excluded.tokens_cache_rd,
        tokens_cache_wr   = sessions_view.tokens_cache_wr + excluded.tokens_cache_wr,
        cost_usd          = sessions_view.cost_usd + excluded.cost_usd,
        started_ms        = MIN(sessions_view.started_ms, excluded.started_ms),
        last_ms           = MAX(sessions_view.last_ms, excluded.last_ms),
        source_path       = COALESCE(excluded.source_path, sessions_view.source_path),
        state             = CASE
                              WHEN excluded.last_ms >= sessions_view.last_ms AND excluded.state <> 'active' THEN excluded.state
                              ELSE sessions_view.state
                            END
    `),
    insertTraceLink: db.prepare(`
      INSERT OR IGNORE INTO trace_links (
        link_id, from_span_id, to_span_id, trace_id, relation, confidence, evidence_json, created_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    maxOriginSeq: db.prepare('SELECT COALESCE(MAX(origin_seq), 0) AS max_seq FROM trace_events WHERE origin_host = ?'),
    lastHashForHost: db.prepare('SELECT content_hash FROM trace_events WHERE origin_host = ? ORDER BY origin_seq DESC LIMIT 1'),
    maxLamport: db.prepare('SELECT COALESCE(MAX(lamport_ts), 0) AS max_lamport FROM trace_events'),
    eventById: db.prepare('SELECT * FROM trace_events WHERE event_id = ?'),
    // 只有最初创建会话的那条镜像能修正会话来源，不能用后来的跨机续聊覆盖。
    correctMirrorSession: db.prepare(`UPDATE sessions_view SET origin_host = ?
      WHERE session_id = ? AND source_app = 'claude_cli' AND origin_host = ?
      AND ? = (SELECT MIN(seq) FROM trace_events WHERE session_id = ?)`),
    getEventIdByOrigin: db.prepare('SELECT event_id FROM trace_events WHERE origin_host = ? AND origin_seq = ?'),
    dataVersion: db.prepare('PRAGMA data_version'),
    clearUsageRollup: db.prepare('DELETE FROM usage_daily_rollup'),
    traceEventsBatchBySeq: db.prepare('SELECT * FROM trace_events WHERE seq > ? ORDER BY seq ASC LIMIT ?'),
    insertSourceFile: db.prepare('INSERT OR IGNORE INTO source_files (path) VALUES (?)'),
    selectSourceFileId: db.prepare('SELECT file_id FROM source_files WHERE path = ?'),
    selectSourceFilePath: db.prepare('SELECT path FROM source_files WHERE file_id = ?'),
  }

  const pathToId = new Map()
  const idToPath = new Map()

  function internPath(filePath) {
    if (typeof filePath !== 'string' || !filePath) return null
    const cached = pathToId.get(filePath)
    if (cached !== undefined) return cached
    stmts.insertSourceFile.run(filePath)
    const row = stmts.selectSourceFileId.get(filePath)
    const fid = row ? Number(row.file_id) : null
    if (fid && Number.isSafeInteger(fid)) {
      pathToId.set(filePath, fid)
      idToPath.set(fid, filePath)
    }
    return fid
  }

  function resolvePathById(fileId) {
    if (!Number.isSafeInteger(fileId) || fileId <= 0) return null
    const cached = idToPath.get(fileId)
    if (cached !== undefined) return cached
    const row = stmts.selectSourceFilePath.get(fileId)
    const p = typeof row?.path === 'string' ? row.path : null
    if (p) {
      idToPath.set(fileId, p)
      pathToId.set(p, fileId)
    }
    return p
  }

  function hydrateEvent(row) {
    return hydrateTraceRow(row, resolvePathById)
  }

  function hydrateEventStrict(row) {
    return hydrateTraceRow(row, resolvePathById, { strict: true })
  }

  const originSeqByHost = new Map()
  const lastHashByHost = new Map()
  let maxLamportTs = Number(stmts.maxLamport.get()?.max_lamport ?? 0)
  let lastDataVersion = Number(stmts.dataVersion.get()?.data_version ?? 0)
  let txDepth = 0

  /** 在单个 SQLite 写事务内执行回调（支持嵌套 SAVEPOINT），异常自动回滚。 */
  function withTransaction(fn) {
    if (typeof fn !== 'function') fail('DESK_TRACE_INVALID', 'withTransaction 需要函数回调')
    const isRoot = txDepth === 0
    const spName = isRoot ? null : `desk_sp_${txDepth}`
    db.exec(isRoot ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${spName}`)
    txDepth += 1
    try {
      const result = fn()
      db.exec(isRoot ? 'COMMIT' : `RELEASE SAVEPOINT ${spName}`)
      return result
    } catch (error) {
      try {
        db.exec(isRoot ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName}`)
      } catch (rbErr) {
        void rbErr
      }
      // 回滚（根事务或 SAVEPOINT）撤掉的写入可能已推进内存水位与路径字典缓存：清空内存字典并置 -1 按库重载
      pathToId.clear()
      idToPath.clear()
      lastDataVersion = -1
      throw error
    } finally {
      txDepth -= 1
    }
  }

  const getDataVersion = () => Number(stmts.dataVersion.get()?.data_version ?? 0)

  function refreshHostStateIfStale() {
    const dv = getDataVersion()
    if (dv !== lastDataVersion) {
      originSeqByHost.clear()
      lastHashByHost.clear()
      pathToId.clear()
      idToPath.clear()
      maxLamportTs = Number(stmts.maxLamport.get()?.max_lamport ?? 0)
      lastDataVersion = dv
    }
  }

  function getNextOriginSeq(host) {
    let cur = originSeqByHost.get(host)
    if (cur === undefined) {
      cur = Number(stmts.maxOriginSeq.get(host)?.max_seq ?? 0)
    }
    const next = cur + 1
    originSeqByHost.set(host, next)
    return next
  }

  function getLastHash(host) {
    if (lastHashByHost.has(host)) return lastHashByHost.get(host)
    const row = stmts.lastHashForHost.get(host)
    const hash = row?.content_hash ?? null
    lastHashByHost.set(host, hash)
    return hash
  }

  function normalizeEventInput(raw, { requireRemoteOrigin = false } = {}) {
    if (!raw || typeof raw !== 'object') {
      fail('DESK_TRACE_INVALID', '事件必须是普通对象')
    }
    const sourceKind = nullableText(raw.source_kind)
    const sourceApp = nullableText(raw.source_app)
    const kind = nullableText(raw.kind)
    if (!sourceKind) fail('DESK_TRACE_INVALID', '事件缺少必需字段 source_kind')
    if (!sourceApp) fail('DESK_TRACE_INVALID', '事件缺少必需字段 source_app')
    if (!kind) fail('DESK_TRACE_INVALID', '事件缺少必需字段 kind')

    let tsMs = raw.ts_ms
    if (tsMs === undefined || tsMs === null) {
      if (typeof raw.ts === 'string') {
        tsMs = Date.parse(raw.ts)
      } else {
        tsMs = Date.now()
      }
    }
    if (typeof tsMs !== 'number' || !Number.isFinite(tsMs)) {
      fail('DESK_TRACE_INVALID', '事件字段 ts_ms 必须是有限毫秒时间戳')
    }
    tsMs = Math.trunc(tsMs)

    const originHost = nullableText(raw.origin_host) ?? (requireRemoteOrigin ? null : hostId)
    if (!originHost) fail('DESK_TRACE_INVALID', '远端事件缺少必需字段 origin_host')

    let originSeq
    if (raw.origin_seq !== undefined && raw.origin_seq !== null) {
      originSeq = Math.trunc(Number(raw.origin_seq))
      if (!Number.isFinite(originSeq) || originSeq <= 0) {
        fail('DESK_TRACE_INVALID', '事件字段 origin_seq 必须是正整数')
      }
      const tracked = originSeqByHost.get(originHost) ?? 0
      if (originSeq > tracked) originSeqByHost.set(originHost, originSeq)
    } else if (requireRemoteOrigin) {
      fail('DESK_TRACE_INVALID', '远端事件缺少必需字段 origin_seq')
    } else {
      originSeq = getNextOriginSeq(originHost)
    }

    const linkConfidence = nullableText(raw.link_confidence) ?? 'exact'
    if (!VALID_LINK_CONFIDENCE.has(linkConfidence)) {
      fail('DESK_TRACE_INVALID', `非法 link_confidence：${linkConfidence}`)
    }

    const rawLamport = raw.lamport_ts !== undefined && raw.lamport_ts !== null
      ? Math.trunc(Number(raw.lamport_ts))
      : 0
    if (!Number.isFinite(rawLamport) || rawLamport < 0) {
      fail('DESK_TRACE_INVALID', '事件字段 lamport_ts 必须是非负整数')
    }
    const lamportTs = requireRemoteOrigin
      ? (rawLamport > 0 ? rawLamport : maxLamportTs + 1)
      : Math.max(maxLamportTs + 1, rawLamport)
    if (lamportTs > maxLamportTs) maxLamportTs = lamportTs

    const attrsJson = serializeJsonField(raw.attrs_json, raw.attrs, '{}', 'attrs_json')
    const rawRefJson = serializeJsonField(raw.raw_ref_json, raw.raw_ref, null, 'raw_ref_json')

    const eventId = nullableText(raw.event_id) ?? ulid(tsMs)
    const traceId = nullableText(raw.trace_id) ?? randomTraceId()
    const spanId = nullableText(raw.span_id) ?? randomSpanId()
    const prevHash = nullableText(raw.prev_hash) ?? (requireRemoteOrigin ? null : getLastHash(originHost))

    const ev = {
      event_id: eventId,
      trace_id: traceId,
      span_id: spanId,
      parent_span_id: nullableText(raw.parent_span_id),
      link_confidence: linkConfidence,
      source_kind: sourceKind,
      source_app: sourceApp,
      origin_host: originHost,
      origin_seq: originSeq,
      lamport_ts: lamportTs,
      project_id: nullableText(raw.project_id),
      session_id: nullableText(raw.session_id),
      ticket_id: nullableText(raw.ticket_id),
      group_id: nullableText(raw.group_id),
      kind,
      actor: nullableText(raw.actor) ?? sourceApp,
      provider: nullableText(raw.provider),
      model: nullableText(raw.model),
      status: nullableText(raw.status) ?? 'ok',
      ts_ms: tsMs,
      duration_ms: nullableInt(raw.duration_ms, 'duration_ms'),
      billing_source: nullableText(raw.billing_source),
      tokens_in: nullableInt(raw.tokens_in, 'tokens_in'),
      tokens_out: nullableInt(raw.tokens_out, 'tokens_out'),
      tokens_cache_rd: nullableInt(raw.tokens_cache_rd, 'tokens_cache_rd'),
      tokens_cache_wr: nullableInt(raw.tokens_cache_wr, 'tokens_cache_wr'),
      tokens_reasoning: nullableInt(raw.tokens_reasoning, 'tokens_reasoning'),
      cost_usd: nullableReal(raw.cost_usd, 'cost_usd'),
      summary_text: clipText(raw.summary_text, SUMMARY_MAX_CHARS),
      attrs_json: attrsJson,
      raw_ref_json: rawRefJson,
      prev_hash: prevHash,
      content_hash: nullableText(raw.content_hash),
    }

    if (!ev.content_hash) {
      ev.content_hash = computeContentHash(ev)
    }
    return ev
  }


  function matchesNativeCall(ev, exceptSeq = -1) {
    if (ev.source_app !== 'desk-chat' || ev.kind !== 'chat.assistant' || ev.billing_source !== 'subscription' || !(ev.duration_ms > 0)) return false
    const body = parseJsonSafe(ev.attrs_json).body
    const app = typeof body === 'string' ? body.replace('-', '_') : ''
    return Boolean(app && NATIVE_CHAT_BODIES.get(app) === body && stmts.matchingNativeCall.get(
      ev.ts_ms - ev.duration_ms, ev.ts_ms, ev.origin_host, exceptSeq, app, ev.model, ev.tokens_out, ev.tokens_in,
    ))
  }

  function projectUsage(ev, sign, adjustSession) {
    stmts.upsertUsageRollup.run(
      formatLocalDay(ev.ts_ms), ev.project_id ?? '', ev.source_kind, ev.source_app,
      ev.provider ?? '', ev.model ?? '', ev.billing_source ?? '', sign,
      sign * (ev.tokens_in ?? 0), sign * (ev.tokens_out ?? 0), sign * (ev.tokens_cache_rd ?? 0),
      sign * (ev.tokens_cache_wr ?? 0), sign * (ev.tokens_reasoning ?? 0), sign * (ev.cost_usd ?? 0), ev.ts_ms,
    )
    if (!ev.session_id || ev.source_kind === 'gov' || ev.kind.startsWith('gov.')) return
    stmts.upsertSessionModelUsage.run(
      ev.session_id, ev.source_app, ev.provider ?? '', ev.model ?? '', ev.billing_source ?? '', sign,
      sign * (ev.tokens_in ?? 0), sign * (ev.tokens_out ?? 0), sign * (ev.tokens_cache_rd ?? 0),
      sign * (ev.tokens_cache_wr ?? 0), sign * (ev.tokens_reasoning ?? 0), sign * (ev.cost_usd ?? 0),
      sign * (ev.duration_ms ?? 0), ev.duration_ms == null ? 0 : sign,
    )
    if (adjustSession) {
      stmts.adjustSessionUsage.run(
        sign * (ev.tokens_in ?? 0), sign * (ev.tokens_out ?? 0), sign * (ev.tokens_cache_rd ?? 0),
        sign * (ev.tokens_cache_wr ?? 0), sign * (ev.cost_usd ?? 0), ev.session_id,
      )
    }
  }

  // 本机、远端与重建都按 (ts_ms, event_id) 选同一个首块。晚到的更早首块必须冲回旧日与旧会话。
  function projectInsertedEvent(ev, seq, mode = 'live') {
    const claude = CLAUDE_USAGE_APPS.includes(ev.source_app) && ev.kind === 'llm.call' && ev.billing_source !== 'proxied_dedup'
    const attrs = (claude || (mode !== 'usage' && (ev.session_id || ev.ticket_id))) ? parseJsonSafe(ev.attrs_json) : null
    let duplicate = false
    if (claude && typeof attrs?.message_id === 'string' && attrs.message_id && typeof attrs.request_id === 'string' && attrs.request_id) {
      const [head, previous] = stmts.claudeCallHeads.all(attrs.message_id, attrs.request_id)
      duplicate = Boolean(head && head.event_id !== ev.event_id)
      if (mode === 'live' && !duplicate && previous) {
        projectUsage(hydrateEvent(stmts.previousCall.get(previous.seq)), -1, true)
        stmts.removeEmptyUsage.run()
      }
    }
    // 旧聊天先到时，第一条匹配的原生记录负责冲回。重放能看到全表，不再冲回。
    if (mode === 'live' && ev.kind === 'llm.call' && ev.billing_source === 'subscription'
      && NATIVE_CHAT_BODIES.has(ev.source_app) && ev.tokens_in != null && ev.tokens_out != null) {
      const input = ev.tokens_in + (ev.tokens_cache_rd ?? 0) + (ev.tokens_cache_wr ?? 0)
      for (const chat of stmts.matchingLegacyChats.all(ev.origin_host, ev.model, ev.tokens_out, input, ev.ts_ms, ev.ts_ms)) {
        if (parseJsonSafe(chat.attrs_json).body !== NATIVE_CHAT_BODIES.get(ev.source_app) || matchesNativeCall(chat, seq)) continue
        projectUsage(chat, -1, true)
        stmts.removeEmptyUsage.run()
      }
    }
    const countUsage = !duplicate && ev.billing_source !== 'proxied_dedup' && !matchesNativeCall(ev)
    if (countUsage && hasUsageSignal(ev)) projectUsage(ev, 1, mode === 'usage')
    if (mode === 'usage') return duplicate

    // gov.* 是附着在既有会话上的监控事件：不创建也不改写 sessions_view，防止异步落库顺序把原对话来源/预览覆盖成 gov
    if (ev.session_id && ev.source_kind !== 'gov' && !String(ev.kind || '').startsWith('gov.')) {
      const preview = clipText(ev.summary_text, PREVIEW_MAX_CHARS)
      const title = typeof attrs.title === 'string' ? attrs.title : ''
      const state = typeof attrs.session_state === 'string' ? attrs.session_state : 'active'
      // 同一回复的去重后续块（attrs.usage_of）不另加 turn_count，确保实时与历史重建口径一致
      const isTurn = isTurnKind(ev.kind) && !(ev.kind === 'turn.assistant' && typeof attrs?.usage_of === 'string' && attrs.usage_of)
      stmts.upsertSessionView.run(
        ev.session_id,
        ev.source_kind,
        ev.source_app,
        withClaudeOrigin(ev).origin_host,
        ev.trace_id,
        nullableText(attrs.parent_session_id ?? attrs['desk.parent_session_id']),
        ev.project_id,
        nullableText(attrs.cwd),
        nullableText(attrs.entry),
        title,
        preview,
        preview,
        ev.model,
        isTurn ? 1 : 0,
        isToolKind(ev.kind) ? 1 : 0,
        countUsage ? (ev.tokens_in ?? 0) : 0,
        countUsage ? (ev.tokens_out ?? 0) : 0,
        countUsage ? (ev.tokens_cache_rd ?? 0) : 0,
        countUsage ? (ev.tokens_cache_wr ?? 0) : 0,
        countUsage ? (ev.cost_usd ?? 0) : 0,
        ev.ts_ms,
        ev.ts_ms,
        nullableText(attrs.source_path),
        state,
      )
    }

  }

  const queries = createHostDbQueries({ db, withClaudeOrigin, hydrateEvent })
  const ledgerMaintenance = createLedgerMaintenance({
    db,
    dbPath: resolvedPath,
    withTransaction,
    internPath,
    resolvePathById,
  })

  // 旧版先采了 SSH 镜像时，原机 Delta 会命中相同的 event_id。只在原生路径和内容
  // 都核实后记录来源；账本、哈希链和供同步使用的设备序号保持原样。
  function confirmClaudeOrigin(ev, mirror) {
    if (!ev.session_id || mirror.origin_host === ev.origin_host || mirror.source_app !== ev.source_app) return
    const local = parseJsonSafe(mirror.attrs_json)
    const native = parseJsonSafe(ev.attrs_json)
    if (typeof local?.source_path !== 'string' || !isClaudeSshMirror(local.source_path) || typeof native?.source_path !== 'string') return
    const file = native.source_path.replaceAll('\\', '/')
    if (!/\/\.claude\/projects\/(?:-|[A-Z]--)[^/]+\//i.test(file)
      || path.posix.basename(file) !== path.posix.basename(local.source_path.replaceAll('\\', '/'))) return
    // project_id 是各端按自己认得的项目名从工作目录归出来的（工作目录本身在 attrs 里照比），不算业务字段
    const metadata = ['origin_host', 'origin_seq', 'lamport_ts', 'attrs_json', 'raw_ref_json', 'prev_hash', 'content_hash', 'project_id']
    if (Object.keys(ev).some(key => !metadata.includes(key) && ev[key] !== mirror[key])) return
    // 标题取决于各端扫描时是否已读到改名行，不能用它判定两条事件是否相同。
    // 除设备路径、文件标识和显示标题外，原文位置、请求及全部业务字段必须一致。
    const localRef = parseJsonSafe(mirror.raw_ref_json)
    const nativeRef = parseJsonSafe(ev.raw_ref_json)
    if (localRef.path !== local.source_path || nativeRef.path !== native.source_path
      || !Number.isSafeInteger(localRef.byte_offset) || !Number.isSafeInteger(localRef.byte_len)) return
    for (const attrs of [local, native]) {
      delete attrs.source_path
      delete attrs.title
      delete attrs.git_branch // 2026-12-16 起才采，旧版采下的镜像没有这一项
    }
    for (const ref of [localRef, nativeRef]) {
      delete ref.path
      delete ref.file_id
    }
    if (!isDeepStrictEqual(localRef, nativeRef) || !isDeepStrictEqual(local, native)) return
    const key = `claude-origin:${ev.event_id}`
    if (queries.pluginKvGet('_system.collectors', key)) return
    queries.pluginKvSet('_system.collectors', key, { origin_host: ev.origin_host, origin_seq: ev.origin_seq })
    stmts.correctMirrorSession.run(ev.origin_host, ev.session_id, mirror.origin_host, mirror.seq, ev.session_id)
  }

  function withClaudeOrigin(ev) {
    if (ev.source_app !== 'claude_cli' || !/ssh-/i.test(ev.attrs_json)) return ev
    const native = queries.pluginKvGet('_system.collectors', `claude-origin:${ev.event_id}`)
    return native ? { ...ev, collected_host: ev.origin_host, collected_seq: ev.origin_seq, ...native } : ev
  }

  function writeBatchInternal(events, { requireRemoteOrigin }) {
    if (!Array.isArray(events)) {
      fail('DESK_TRACE_INVALID', 'events 必须是数组')
    }
    if (events.length === 0) {
      return { inserted: 0, ignored: 0 }
    }

    // 事务回滚时需恢复内存水位缓存，避免失败事务污染后续 origin_seq / lamport_ts
    const prevLamport = maxLamportTs
    const prevOriginSeq = new Map(originSeqByHost)
    const prevHashSnap = new Map(lastHashByHost)
    let inserted = 0
    let lastInsertedSeq = 0
    let ignored = 0
    const insertStmt = requireRemoteOrigin ? stmts.insertEvent : stmts.insertEventLocal

    try {
      withTransaction(() => {
        refreshHostStateIfStale()
        // 还开着的旧版进程写进来的事件没进新投影：进度键接不上就不推进，留给下次打开时整体重算
        const usageCaughtUp = queries.pluginKvGet('_system.usage', USAGE_SEQ_KEY) === stmts.maxSeq.get().seq
        for (let i = 0; i < events.length; i++) {
          const raw = events[i]
          const autoAllocatedSeq = !requireRemoteOrigin && (raw?.origin_seq === undefined || raw?.origin_seq === null)
          const hostKey = nullableText(raw?.origin_host) ?? (requireRemoteOrigin ? null : hostId)
          const hadSeq = hostKey ? originSeqByHost.has(hostKey) : false
          const seqBefore = hostKey ? originSeqByHost.get(hostKey) : undefined
          const lamportBefore = maxLamportTs

          const ev = normalizeEventInput(raw, { requireRemoteOrigin })
          // 旧版查看端可能比原机先送达 SSH 副本。将其计作已处理，保留原件的入库机会。
          // 复核已存在的 Claude 事件也不执行 INSERT OR IGNORE，避免空耗本地自增序号。
          const claudeDelta = requireRemoteOrigin && ev.source_app === 'claude_cli'
          const knownRaw = claudeDelta && stmts.eventById.get(ev.event_id)
          const known = knownRaw ? hydrateEvent(knownRaw) : null
          const mirrored = claudeDelta && /ssh-/i.test(ev.attrs_json) && isClaudeSshMirror(parseJsonSafe(ev.attrs_json).source_path)
          const packed = known || mirrored ? null : packTraceColumns(ev, internPath)
          const res = known || mirrored ? { changes: 0 } : insertStmt.run(
            ev.event_id,
            ev.trace_id,
            ev.span_id,
            ev.parent_span_id,
            ev.link_confidence,
            ev.source_kind,
            ev.source_app,
            ev.origin_host,
            ev.origin_seq,
            ev.lamport_ts,
            ev.project_id,
            ev.session_id,
            ev.ticket_id,
            ev.group_id,
            ev.kind,
            ev.actor,
            ev.provider,
            ev.model,
            ev.status,
            ev.ts_ms,
            ev.duration_ms,
            ev.billing_source,
            ev.tokens_in,
            ev.tokens_out,
            ev.tokens_cache_rd,
            ev.tokens_cache_wr,
            ev.tokens_reasoning,
            ev.cost_usd,
            ev.summary_text,
            packed.attrs_json,
            packed.raw_ref_json,
            ev.content_hash,
            ev.prev_hash,
            packed.attrs_zst,
            packed.raw_zst,
          )
          if (res.changes === 1 && 'lastInsertRowid' in res) {
            const seq = Number(res.lastInsertRowid)
            inserted += 1
            lastInsertedSeq = seq
            if (ev.content_hash) lastHashByHost.set(ev.origin_host, ev.content_hash)
            projectInsertedEvent(ev, seq)
          } else {
            // 远端 Delta 合流若命中同一 (origin_host, origin_seq) 但 event_id 不同，说明两库身份分叉，必须硬拒回滚
            if (requireRemoteOrigin) {
              const existingOriginRow = stmts.getEventIdByOrigin.get(ev.origin_host, ev.origin_seq)
              if (existingOriginRow && existingOriginRow.event_id !== ev.event_id) {
                fail(
                  'DESK_SYNC_DIVERGED',
                  `同步事件分叉：(${ev.origin_host}, ${ev.origin_seq}) 本地为 ${existingOriginRow.event_id}，远端为 ${ev.event_id}`,
                  {
                    origin_host: ev.origin_host,
                    origin_seq: ev.origin_seq,
                    local_event_id: existingOriginRow.event_id,
                    remote_event_id: ev.event_id,
                  },
                )
              }
            }
            if (known && !mirrored) confirmClaudeOrigin(ev, known)
            // 真重复 event_id 被忽略时回退本次预分配序列，防止本机 origin_seq 出现空洞
            if (autoAllocatedSeq && hostKey) {
              if (hadSeq) originSeqByHost.set(hostKey, seqBefore)
              else originSeqByHost.delete(hostKey)
              maxLamportTs = lamportBefore
            }
            ignored += 1
          }
        }
        if (inserted && usageCaughtUp) queries.pluginKvSet('_system.usage', USAGE_SEQ_KEY, lastInsertedSeq)
      })
    } catch (error) {
      maxLamportTs = prevLamport
      originSeqByHost.clear()
      for (const [k, v] of prevOriginSeq) originSeqByHost.set(k, v)
      lastHashByHost.clear()
      for (const [k, v] of prevHashSnap) lastHashByHost.set(k, v)
      lastDataVersion = -1
      throw error
    }

    return { inserted, ignored }
  }

  /** 单事务批量写入本地事件，并原子更新 usage_daily_rollup、sessions_view 与 tickets_view。 */
  function appendEventsBatch(events) {
    return writeBatchInternal(events, { requireRemoteOrigin: false })
  }

  /** 幂等合流远端设备 Delta 批次（要求含 origin_host 与 origin_seq），返回新入库的行与水位。 */
  function applyDeltaBatch(remoteEvents) {
    const result = writeBatchInternal(remoteEvents, { requireRemoteOrigin: true })
    return {
      ...result,
      watermarks: queries.getOriginWatermarks(),
    }
  }

  /** 批量写入因果关联边（trace_links，按 link_id 幂等忽略重复）。 */
  function insertTraceLinks(links) {
    if (!Array.isArray(links)) fail('DESK_TRACE_INVALID', 'links 必须是数组')
    if (links.length === 0) return { inserted: 0, ignored: 0 }
    let inserted = 0
    let ignored = 0
    withTransaction(() => {
      for (const link of links) {
        if (!link || typeof link !== 'object') fail('DESK_TRACE_INVALID', 'trace_link 必须是对象')
        const confidence = link.confidence ?? 'exact'
        if (!VALID_LINK_CONFIDENCE.has(confidence)) {
          fail('DESK_TRACE_INVALID', `非法 trace_links.confidence：${confidence}`)
        }
        const fromSpanId = nullableText(link.from_span_id)
        const toSpanId = nullableText(link.to_span_id)
        const traceId = nullableText(link.trace_id)
        const relation = nullableText(link.relation)
        if (!fromSpanId || !toSpanId || !traceId || !relation) {
          fail('DESK_TRACE_INVALID', 'trace_link 缺少必需字段 from_span_id/to_span_id/trace_id/relation')
        }
        const linkId = nullableText(link.link_id)
          ?? crypto.createHash('sha256').update(`${fromSpanId}\0${toSpanId}\0${relation}`).digest('hex').slice(0, 32)
        const evidenceJson = serializeJsonField(link.evidence_json, link.evidence, '{}', 'evidence_json')
        const createdMs = Number.isFinite(link.created_ms) ? Math.trunc(link.created_ms) : Date.now()
        const res = stmts.insertTraceLink.run(
          linkId, fromSpanId, toSpanId, traceId, relation, confidence, evidenceJson, createdMs,
        )
        if (res.changes === 1) inserted += 1
        else ignored += 1
      }
    })
    return { inserted, ignored }
  }

  function replayProjections(mode, step = 2000) {
    let lastSeq = 0
    while (true) {
      const batch = stmts.traceEventsBatchBySeq.all(lastSeq, step)
      for (const rawEv of batch) {
        const ev = hydrateEvent(rawEv)
        lastSeq = Number(rawEv.seq)
        projectInsertedEvent(ev, rawEv.seq, mode)
      }
      if (batch.length < step) return
    }
  }

  // 旧索引只覆盖 claude_cli。回退到旧版会重建它，再升级时即使事件序号没变也要重算用量。
  const hasCallIndex = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_te_claude_call_v4'
    AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_te_claude_call')`)
  const lastSeq = stmts.maxSeq
  const projected = () => hasCallIndex.get() && queries.pluginKvGet('_system.usage', USAGE_SEQ_KEY) === lastSeq.get().seq
  if (!projected()) {
    try {
      db.exec('PRAGMA busy_timeout = 120000')
      withTransaction(() => {
        if (projected()) return
        db.exec('DROP INDEX IF EXISTS idx_te_claude_call')
        db.exec(`CREATE INDEX IF NOT EXISTS idx_te_claude_call_v4 ON trace_events
          (${CLAUDE_MESSAGE}, ${CLAUDE_REQUEST}, ts_ms, event_id) WHERE ${CLAUDE_USAGE_PREDICATE}`)
        db.exec(`CREATE INDEX IF NOT EXISTS idx_te_legacy_chat ON trace_events
          (origin_host, model, tokens_out, tokens_in, ts_ms) WHERE ${LEGACY_CHAT_USAGE}`)
        const seq = lastSeq.get().seq
        if (seq) {
          stmts.clearUsageRollup.run()
          stmts.clearSessionModelUsage.run()
          db.exec('UPDATE sessions_view SET tokens_in=0, tokens_out=0, tokens_cache_rd=0, tokens_cache_wr=0, cost_usd=0')
          replayProjections('usage')
        }
        queries.pluginKvSet('_system.usage', USAGE_SEQ_KEY, seq)
      })
      db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`)
    } catch (err) {
      db.close()
      throw err
    }
  }

  function close() {
    db.close()
  }

  return {
    path: resolvedPath,
    hostId,
    db,
    withTransaction,
    appendEventsBatch,
    applyDeltaBatch,
    insertTraceLinks,
    hydrateEvent,
    hydrateEventStrict,
    ...ledgerMaintenance,
    ...queries,
    close,
  }
}
