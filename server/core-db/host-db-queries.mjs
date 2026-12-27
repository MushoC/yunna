// Active read/state query layer for Yunna host.db (FTS5, sessions, segments, cursors, leases, plugin_kv).

import { fail } from '../lib/errors.mjs'
import { clipText } from './event-codec.mjs'
import { SESSION_ACTIVITY_SQL } from './schema.mjs'

const DEFAULT_QUERY_LIMIT = 50
const MAX_QUERY_LIMIT = 1_000
const DEFAULT_LEASE_TTL_MS = 30_000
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

export function createHostDbQueries({ db = undefined, withTransaction = undefined, hostId = undefined, withClaudeOrigin = undefined } = {}) {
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
    originWatermarks: db.prepare('SELECT origin_host, MAX(origin_seq) AS max_origin_seq FROM trace_events GROUP BY origin_host'),
    searchFts: db.prepare(`
      SELECT te.*, bm25(trace_events_fts) AS rank
      FROM trace_events_fts
      JOIN trace_events te ON te.seq = trace_events_fts.rowid
      WHERE trace_events_fts MATCH ?
      ORDER BY rank ASC, te.seq DESC
      LIMIT ?
    `),
    sessionsAll: db.prepare('SELECT * FROM sessions_view WHERE state = ? ORDER BY last_ms DESC LIMIT ?'),
    sessionsByProject: db.prepare('SELECT * FROM sessions_view WHERE state = ? AND project_id = ? ORDER BY last_ms DESC LIMIT ?'),
    sessionsAnyState: db.prepare('SELECT * FROM sessions_view ORDER BY last_ms DESC LIMIT ?'),
    sessionsByProjectAnyState: db.prepare('SELECT * FROM sessions_view WHERE project_id = ? ORDER BY last_ms DESC LIMIT ?'),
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
    getSessionLease: db.prepare('SELECT * FROM session_leases WHERE session_id = ?'),
    insertSessionLease: db.prepare(`
      INSERT INTO session_leases (
        session_id, active_host, active_product, lease_epoch, lease_expires_ms,
        head_event_id, checkpoint_event_id, draft_json, wip_git_ref, wip_base_commit,
        read_cursors_json, external_ref_json, updated_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    updateSessionLeaseCas: db.prepare(`
      UPDATE session_leases SET
        active_host         = ?,
        active_product      = ?,
        lease_epoch         = ?,
        lease_expires_ms    = ?,
        head_event_id       = ?,
        checkpoint_event_id = ?,
        draft_json          = ?,
        wip_git_ref         = ?,
        wip_base_commit     = ?,
        read_cursors_json   = ?,
        external_ref_json   = ?,
        updated_ms          = ?
      WHERE session_id = ? AND lease_epoch = ?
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
    return toPlainRows(qStmts.searchFts.all(expr, capped)).map(withClaudeOrigin)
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


  function lastSessionActivityBefore(sessionId, tsMs) {
    return qStmts.lastSessionActivityBefore.get(sessionId, tsMs)?.ts_ms ?? null
  }

  /** 这个会话最近一次记下的分支名（Claude 的用户消息、Codex 的 session.start 带 attrs.git_branch）；没记过返回 null。 */
  function getSessionGitBranch(sessionId) {
    return qStmts.sessionGitBranch.get(sessionId)?.git_branch ?? null
  }

  function querySessionsView({ projectId = null, state = 'active', limit = DEFAULT_QUERY_LIMIT } = {}) {
    const capped = clampLimit(limit, DEFAULT_QUERY_LIMIT)
    const anyState = !state || state === 'all'
    if (anyState) {
      const rows = projectId
        ? qStmts.sessionsByProjectAnyState.all(projectId, capped)
        : qStmts.sessionsAnyState.all(capped)
      return toPlainRows(rows)
    }
    const rows = projectId
      ? qStmts.sessionsByProject.all(state, projectId, capped)
      : qStmts.sessionsAll.all(state, capped)
    return toPlainRows(rows)
  }

  /** 查询 tickets_view 工单物化列表（按最后更新时间倒序）。 */

  function getOriginWatermarks() {
    const map = {}
    for (const row of qStmts.originWatermarks.all()) {
      map[row.origin_host] = Number(row.max_origin_seq)
    }
    return map
  }

  /** 按 session_id 读 sessions_view 单行（只读），找不到返回 null。 */

  function getSessionLease(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') return null
    return toPlainRow(qStmts.getSessionLease.get(sessionId))
  }

  /** CAS 写入/续期/接管会话软租约：expected_epoch 与库内 lease_epoch 不一致时拒写并返回 conflict。 */
  function upsertSessionLease(input) {
    if (!input || typeof input !== 'object') {
      fail('DESK_LEASE_INVALID', 'lease 参数必须是对象')
    }
    const sessionId = nullableText(input.session_id)
    const activeHost = nullableText(input.active_host)
    if (!sessionId || !activeHost) {
      fail('DESK_LEASE_INVALID', 'session_id 与 active_host 为必填项')
    }

    const expectedEpoch = input.expected_epoch !== undefined
      ? input.expected_epoch
      : (input.expectedEpoch !== undefined ? input.expectedEpoch : null)
    const nowMs = Number.isFinite(input.now_ms) ? Math.trunc(input.now_ms) : Date.now()
    const ttlMs = Number.isFinite(input.lease_ttl_ms) ? Math.trunc(input.lease_ttl_ms) : DEFAULT_LEASE_TTL_MS
    const leaseExpiresMs = Number.isFinite(input.lease_expires_ms)
      ? Math.trunc(input.lease_expires_ms)
      : nowMs + ttlMs

    db.exec('BEGIN IMMEDIATE')
    try {
      const existing = toPlainRow(qStmts.getSessionLease.get(sessionId))
      if (!existing) {
        if (expectedEpoch !== null && expectedEpoch !== 0) {
          db.exec('COMMIT')
          return {
            ok: false,
            conflict: true,
            code: 'DESK_LEASE_EPOCH_CONFLICT',
            expected_epoch: expectedEpoch,
            current_epoch: 0,
            lease: null,
          }
        }
        const initialEpoch = 1
        const draftJson = serializeJsonField(input.draft_json, input.draft, '{}', 'draft_json')
        const readCursorsJson = serializeJsonField(input.read_cursors_json, input.read_cursors, '{}', 'read_cursors_json')
        const externalRefJson = serializeJsonField(input.external_ref_json, input.external_ref, null, 'external_ref_json')
        qStmts.insertSessionLease.run(
          sessionId,
          activeHost,
          nullableText(input.active_product),
          initialEpoch,
          leaseExpiresMs,
          nullableText(input.head_event_id),
          nullableText(input.checkpoint_event_id),
          draftJson,
          nullableText(input.wip_git_ref),
          nullableText(input.wip_base_commit),
          readCursorsJson,
          externalRefJson,
          nowMs,
        )
        const lease = toPlainRow(qStmts.getSessionLease.get(sessionId))
        db.exec('COMMIT')
        return { ok: true, conflict: false, lease_epoch: initialEpoch, lease }
      }

      if (expectedEpoch === null || Math.trunc(Number(expectedEpoch)) !== existing.lease_epoch) {
        db.exec('COMMIT')
        return {
          ok: false,
          conflict: true,
          code: 'DESK_LEASE_EPOCH_CONFLICT',
          expected_epoch: expectedEpoch,
          current_epoch: existing.lease_epoch,
          active_host: existing.active_host,
          lease: existing,
        }
      }

      const nextEpoch = existing.lease_epoch + 1
      const draftJson = input.draft_json !== undefined || input.draft !== undefined
        ? serializeJsonField(input.draft_json, input.draft, existing.draft_json, 'draft_json')
        : existing.draft_json
      const readCursorsJson = input.read_cursors_json !== undefined || input.read_cursors !== undefined
        ? serializeJsonField(input.read_cursors_json, input.read_cursors, existing.read_cursors_json, 'read_cursors_json')
        : existing.read_cursors_json
      const externalRefJson = input.external_ref_json !== undefined || input.external_ref !== undefined
        ? serializeJsonField(input.external_ref_json, input.external_ref, existing.external_ref_json, 'external_ref_json')
        : existing.external_ref_json

      const res = qStmts.updateSessionLeaseCas.run(
        activeHost,
        input.active_product !== undefined ? nullableText(input.active_product) : existing.active_product,
        nextEpoch,
        leaseExpiresMs,
        input.head_event_id !== undefined ? nullableText(input.head_event_id) : existing.head_event_id,
        input.checkpoint_event_id !== undefined ? nullableText(input.checkpoint_event_id) : existing.checkpoint_event_id,
        draftJson,
        input.wip_git_ref !== undefined ? nullableText(input.wip_git_ref) : existing.wip_git_ref,
        input.wip_base_commit !== undefined ? nullableText(input.wip_base_commit) : existing.wip_base_commit,
        readCursorsJson,
        externalRefJson,
        nowMs,
        sessionId,
        existing.lease_epoch,
      )
      if (res.changes !== 1) {
        const latest = toPlainRow(qStmts.getSessionLease.get(sessionId))
        db.exec('COMMIT')
        return {
          ok: false,
          conflict: true,
          code: 'DESK_LEASE_EPOCH_CONFLICT',
          expected_epoch: expectedEpoch,
          current_epoch: latest?.lease_epoch ?? 0,
          lease: latest,
        }
      }
      const lease = toPlainRow(qStmts.getSessionLease.get(sessionId))
      db.exec('COMMIT')
      return { ok: true, conflict: false, lease_epoch: nextEpoch, lease }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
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

  /** 删除指定采集器游标。 */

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
    lastSessionActivityBefore,
    getSessionGitBranch,
    querySessionsView,
    getOriginWatermarks,
    getSessionLease,
    upsertSessionLease,
    getCollectorCursor,
    getCollectorCursorByFile,
    upsertCollectorCursor,
    pluginKvGet,
    pluginKvSet,
  }
}
