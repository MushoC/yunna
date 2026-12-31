// Active read/state query layer for Yunna host.db (FTS5, sessions, segments, cursors, plugin_kv).

import { fail } from '../lib/errors.mjs'
import { clipText } from './event-codec.mjs'
import { SESSION_ACTIVITY_SQL } from './schema.mjs'

const DEFAULT_QUERY_LIMIT = 50
const MAX_QUERY_LIMIT = 1_000
const PREVIEW_MAX_CHARS = 200

function toPlainRow(row) {
  return row ? { ...row } : null
}

function toPlainRows(rows) {
  return rows.map(row => ({ ...row }))
}

function clampLimit(limit, fallback = DEFAULT_QUERY_LIMIT) {
  const n = Number(limit)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(MAX_QUERY_LIMIT, Math.trunc(n))
}

function nullableText(value) {
  if (value === null || value === undefined) return null
  const s = String(value)
  return s.length > 0 ? s : null
}

function serializeJsonField(jsonStr, objVal, fallback, fieldName) {
  if (typeof jsonStr === 'string') {
    try { JSON.parse(jsonStr) } catch (error) {
      fail('DESK_TRACE_INVALID', `${fieldName} 不是合法 JSON：${error.message}`, { field: fieldName })
    }
    return jsonStr
  }
  if (objVal !== undefined && objVal !== null) return JSON.stringify(objVal)
  return fallback
}

function buildFtsMatchExpr(rawQuery) {
  // FTS5 把 NUL 当作查询串结尾（引号内也会报 unterminated string）：与 recall 检索同口径，先把控制字符换成空白
  const cleaned = String(rawQuery ?? '').replace(/\p{Cc}/gu, ' ').trim()
  if (!cleaned) return null
  const tokens = cleaned
    .split(/\s+/)
    .map(t => t.replace(/"/g, '').trim())
    .filter(Boolean)
    .slice(0, 12)
  if (tokens.length === 0) return null
  return tokens.map(t => `"${t}"`).join(' AND ')
}

export function createHostDbQueries({ db = undefined, withClaudeOrigin = undefined, hydrateEvent = r => r } = {}) {
  const qStmts = {
    lastSessionActivityBefore: db.prepare(`
      SELECT ts_ms FROM trace_events
      WHERE session_id = ? AND ts_ms <= ? AND ${SESSION_ACTIVITY_SQL}
      ORDER BY ts_ms DESC LIMIT 1
    `),
    sessionGitBranch: db.prepare(`
      SELECT json_extract(attrs_json, '$.git_branch') AS git_branch FROM trace_events
      WHERE session_id = ? AND kind IN ('turn.user', 'session.start') AND json_extract(attrs_json, '$.git_branch') IS NOT NULL
      ORDER BY ts_ms DESC LIMIT 1
    `),
    // 沿 UNIQUE(origin_host, origin_seq) 逐台设备跳着取：GROUP BY 会把整条索引扫一遍，一轮同步要问好几次
    originWatermarks: db.prepare(`
      WITH RECURSIVE hosts(host) AS (
        SELECT MIN(origin_host) FROM trace_events
        UNION ALL
        SELECT (SELECT MIN(origin_host) FROM trace_events WHERE origin_host > host) FROM hosts WHERE host IS NOT NULL
      )
      SELECT host AS origin_host, (SELECT MAX(origin_seq) FROM trace_events WHERE origin_host = host) AS max_origin_seq
      FROM hosts WHERE host IS NOT NULL
    `),
    searchFts: db.prepare(`
      SELECT te.*, bm25(trace_events_fts) AS rank
      FROM trace_events_fts
      JOIN trace_events te ON te.seq = trace_events_fts.rowid
      WHERE trace_events_fts MATCH ?
      ORDER BY rank ASC, te.seq DESC
      LIMIT ?
    `),
    sessionsAll: db.prepare('SELECT * FROM sessions_view WHERE state = ? ORDER BY last_ms DESC LIMIT ?'),
    sessionsAnyState: db.prepare('SELECT * FROM sessions_view ORDER BY last_ms DESC LIMIT ?'),
    patchSessionDisplay: db.prepare(`
      UPDATE sessions_view SET
        title             = CASE WHEN title = '' AND ?1 <> '' THEN ?1 ELSE title END,
        first_preview     = CASE
                              WHEN ?2 <> '' AND (first_preview IS NULL OR first_preview = '' OR first_preview = 'agy' OR (last_model IS NOT NULL AND last_model <> '' AND first_preview = 'agy ' || last_model)) THEN ?2
                              ELSE first_preview
                            END,
        parent_session_id = CASE WHEN parent_session_id IS NULL AND ?3 <> '' THEN ?3 ELSE parent_session_id END
      WHERE session_id = ?4
        AND ((title = '' AND ?1 <> '')
          OR (?2 <> '' AND (first_preview IS NULL OR first_preview = '' OR first_preview = 'agy' OR (last_model IS NOT NULL AND last_model <> '' AND first_preview = 'agy ' || last_model)) AND first_preview IS NOT ?2)
          OR (parent_session_id IS NULL AND ?3 <> ''))
    `),
    getCollectorCursor: db.prepare('SELECT * FROM collector_cursors WHERE collector_id = ? AND source_path = ?'),
    getCollectorCursorByFile: db.prepare('SELECT * FROM collector_cursors WHERE collector_id = ? AND file_identity = ? ORDER BY updated_ms DESC LIMIT 1'),
    upsertCollectorCursor: db.prepare(`
      INSERT INTO collector_cursors (
        collector_id, source_path, file_identity, byte_offset, row_watermark,
        line_no, mtime_ms, file_size, head_hash, parser_state_json, updated_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(collector_id, source_path) DO UPDATE SET
        file_identity     = excluded.file_identity,
        byte_offset       = excluded.byte_offset,
        row_watermark     = excluded.row_watermark,
        line_no           = excluded.line_no,
        mtime_ms          = excluded.mtime_ms,
        file_size         = excluded.file_size,
        head_hash         = excluded.head_hash,
        parser_state_json = excluded.parser_state_json,
        updated_ms        = excluded.updated_ms
    `),
    kvGet: db.prepare('SELECT val_json, updated_ms FROM plugin_kv WHERE plugin_id = ? AND ns_key = ?'),
    kvSet: db.prepare(`
      INSERT INTO plugin_kv (plugin_id, ns_key, val_json, updated_ms)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(plugin_id, ns_key) DO UPDATE SET
        val_json   = excluded.val_json,
        updated_ms = excluded.updated_ms
    `),
  }

  function searchEventsFts(query, limit = DEFAULT_QUERY_LIMIT) {
    const expr = buildFtsMatchExpr(query)
    if (!expr) return []
    const capped = clampLimit(limit, DEFAULT_QUERY_LIMIT)
    return toPlainRows(qStmts.searchFts.all(expr, capped)).map(r => withClaudeOrigin(hydrateEvent(r)))
  }

  function patchSessionDisplay({ sessionId = undefined, title = null, firstPreview = null, parentSessionId = null } = {}) {
    if (typeof sessionId !== 'string' || !sessionId) return false
    const res = qStmts.patchSessionDisplay.run(
      String(title ?? ''),
      clipText(firstPreview, PREVIEW_MAX_CHARS) ?? '',
      String(parentSessionId ?? ''),
      sessionId,
    )
    return Number(res.changes) > 0
  }

  function querySessionSegments(sessionIds = [], gapMs) {
    const ids = [...new Set(sessionIds.map(id => String(id ?? '')).filter(Boolean))]
    if (ids.length === 0) return []
    return toPlainRows(db.prepare(`
      WITH ev AS (
        SELECT session_id, ts_ms, seq, LAG(ts_ms) OVER (PARTITION BY session_id ORDER BY ts_ms, seq) AS prev_ms
        FROM trace_events
        WHERE session_id IN (${ids.map(() => '?').join(', ')}) AND ${SESSION_ACTIVITY_SQL}
      ), marked AS (
        SELECT session_id, ts_ms,
               SUM(prev_ms IS NULL OR ts_ms - prev_ms > ?) OVER (PARTITION BY session_id ORDER BY ts_ms, seq ROWS UNBOUNDED PRECEDING) AS seg
        FROM ev
      )
      SELECT session_id, MIN(ts_ms) AS start_ms, MAX(ts_ms) AS end_ms, COUNT(*) AS events
      FROM marked GROUP BY session_id, seg ORDER BY start_ms, session_id
    `).all(...ids, gapMs))
  }

  /** Model calls and explicit context compactions, oldest first. */
  function querySessionCalls(sessionIds) {
    return toPlainRows(db.prepare(`
      SELECT session_id, ts_ms, source_app, kind, json_extract(attrs_json, '$.usage_kind') AS usage_kind,
             json_extract(attrs_json, '$.tokens_before') AS tokens_before,
             COALESCE(tokens_in, 0) + COALESCE(tokens_cache_rd, 0) + COALESCE(tokens_cache_wr, 0) AS tokens,
             json_extract(attrs_json, '$.agent_id') AS agent, json_extract(attrs_json, '$.source_path') AS path
      FROM trace_events
      WHERE session_id IN (SELECT value FROM json_each(?)) AND kind IN ('llm.call', 'chat.compact') AND billing_source IS NOT 'proxied_dedup'
      ORDER BY ts_ms, seq
    `).all(JSON.stringify(sessionIds)))
  }

  function lastSessionActivityBefore(sessionId, tsMs) {
    return qStmts.lastSessionActivityBefore.get(sessionId, tsMs)?.ts_ms ?? null
  }

  /** 这个会话最近一次记下的分支名（Claude 的用户消息、Codex 的 session.start 带 attrs.git_branch）；没记过返回 null。 */
  function getSessionGitBranch(sessionId) {
    return qStmts.sessionGitBranch.get(sessionId)?.git_branch ?? null
  }

  function querySessionsView({ state = 'active', limit = DEFAULT_QUERY_LIMIT } = {}) {
    const capped = clampLimit(limit, DEFAULT_QUERY_LIMIT)
    return toPlainRows(!state || state === 'all' ? qStmts.sessionsAnyState.all(capped) : qStmts.sessionsAll.all(state, capped))
  }

  function getOriginWatermarks() {
    const map = {}
    for (const row of qStmts.originWatermarks.all()) {
      map[row.origin_host] = Number(row.max_origin_seq)
    }
    return map
  }

  /** 读取采集器持久化游标，不存在返回 null。 */
  function getCollectorCursor(collectorId, sourcePath) {
    return toPlainRow(qStmts.getCollectorCursor.get(String(collectorId), String(sourcePath)))
  }

  /** 按文件标识找这个采集器最近更新的一条游标（文件被挪了位置时用来接着原进度读），没有返回 null。 */
  function getCollectorCursorByFile(collectorId, fileIdentity) {
    return toPlainRow(qStmts.getCollectorCursorByFile.get(String(collectorId), String(fileIdentity)))
  }

  /** 持久化采集器游标（覆盖更新）。 */
  function upsertCollectorCursor(cursor) {
    if (!cursor?.collector_id || !cursor?.source_path || !cursor?.file_identity) {
      fail('DESK_CURSOR_INVALID', 'collector_cursor 缺少 collector_id/source_path/file_identity')
    }
    const parserStateJson = serializeJsonField(cursor.parser_state_json, cursor.parser_state, '{}', 'parser_state_json')
    qStmts.upsertCollectorCursor.run(
      String(cursor.collector_id),
      String(cursor.source_path),
      String(cursor.file_identity),
      Math.trunc(cursor.byte_offset ?? 0),
      nullableText(cursor.row_watermark),
      Math.trunc(cursor.line_no ?? 0),
      Math.trunc(cursor.mtime_ms ?? 0),
      Math.trunc(cursor.file_size ?? 0),
      nullableText(cursor.head_hash),
      parserStateJson,
      Math.trunc(cursor.updated_ms ?? Date.now()),
    )
  }

  function pluginKvGet(pluginId, nsKey) {
    if (!pluginId || !nsKey) fail('DESK_PLUGIN_KV_INVALID', 'pluginId 与 nsKey 不能为空')
    const row = qStmts.kvGet.get(String(pluginId), String(nsKey))
    if (!row) return null
    try {
      return JSON.parse(String(row.val_json))
    } catch (error) {
      fail('DESK_PLUGIN_KV_CORRUPT', `插件 KV JSON 损坏（${pluginId}/${nsKey}）`, { cause: error.message })
    }
  }

  /** 写入插件隔离 KV（按 JSON 序列化存储）。 */
  function pluginKvSet(pluginId, nsKey, value, nowMs = Date.now()) {
    if (!pluginId || !nsKey) fail('DESK_PLUGIN_KV_INVALID', 'pluginId 与 nsKey 不能为空')
    const serialized = JSON.stringify(value)
    if (serialized === undefined) {
      fail('DESK_PLUGIN_KV_INVALID', `插件 KV 值不可序列化（${pluginId}/${nsKey}）`)
    }
    qStmts.kvSet.run(String(pluginId), String(nsKey), serialized, Math.trunc(nowMs))
  }

  return {
    searchEventsFts,
    patchSessionDisplay,
    querySessionSegments,
    querySessionCalls,
    lastSessionActivityBefore,
    getSessionGitBranch,
    querySessionsView,
    getOriginWatermarks,
    getCollectorCursor,
    getCollectorCursorByFile,
    upsertCollectorCursor,
    pluginKvGet,
    pluginKvSet,
  }
}
