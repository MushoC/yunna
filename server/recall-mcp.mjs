// Read-only cross-AI recall MCP implementation for Yunna.
//
// Responsibilities:
//   1. Opens local host.db in strict read-only mode per call (never creates tables or mutates WAL).
//   2. Exposes history and fleet queries. Fleet probes also work before the first ingestion.
//   3. All egress text (titles, summaries, snippets, message bodies) passes through server/lib/egress-redact.mjs.
//
// Invariant: Never imports openHostDb (which runs migrations and writes host identity).

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { buildRecallToolSpecs, TRANSCRIPT_MAX_CHARS, TRANSCRIPT_MIN_CHARS } from './contracts/recall-tools.mjs'
import { SUBSCRIPTION_QUOTA_IDS } from './contracts/subscription-quota.mjs'
import { HOST_IDENTITY_KV_KEY, HOST_IDENTITY_KV_PLUGIN_ID } from './core-db/host-identity.mjs'
import { createPricingService } from './pricing/pricing-service.mjs'
import { createQuotaKvReader, projectSubscriptionQuota, readQuotaEntries } from './projections/subscription-quota.mjs'
import { redactEgressJson, redactEgressText, redactPrivatePaths } from './lib/egress-redact.mjs'
import { resolveHostDbPath, resolveLedgerArchivesDir, resolveYunnaHome } from './lib/paths.mjs'
import { hydrateTraceRow } from './lib/trace-zstd-codec.mjs'
import { createFleet } from './fleet.mjs'
import { buildSessionHandoff } from './projections/session-handoff.mjs'
import { dispatchPlan } from './projections/dispatch-plan.mjs'
import { computeNeeds, readFleetActivity, recommendCompute } from './projections/fleet.mjs'

const DAY_MS = 24 * 60 * 60_000
const BUSY_TIMEOUT_MS = 2_000
const TITLE_MAX_CHARS = 120
const SNIPPET_RADIUS_CHARS = 60
const SEARCH_MAX_TERMS = 8
const SEARCH_MAX_SCAN_ROWS = 2_000
const TIMELINE_MAX_SESSIONS = 200
const TIMELINE_MAX_SEGMENTS = 300
const TRANSCRIPT_SCAN_EVENTS = 3_000
const TOOL_LINE_MAX_CHARS = 200

const SESSION_ACTIVITY_SQL = "kind NOT LIKE 'gov.%' AND (kind NOT LIKE 'session.%' OR kind IN ('session.start', 'session.created'))"
const MESSAGE_KINDS = ['turn.user', 'turn.assistant', 'chat.user', 'chat.assistant']
const ARCHIVE_IMPORT_SOURCE_KIND = 'archive_import'
const FULL_CONTENT_SOURCE_KINDS = [ARCHIVE_IMPORT_SOURCE_KIND]
const USAGE_ONLY_SUMMARY_RE = /^(?:Codex token_count|Kimi usage\.record)\b/
const TOOL_MARKER_RE = /^\[tool:([^\]]+)\]$/
const SUMMARY_KINDS = new Set(['chat.compact', 'peer.run', 'run.summary', 'swarm.post'])

const redact = value => redactEgressText(String(value ?? '')).text
const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim()
const isHighSurrogate = code => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = code => code >= 0xdc00 && code <= 0xdfff

/** 不劈开 UTF-16 代理对（emoji 等），把省略号算进 max 总长度。 */
function sliceSafe(text, max, fromTail = false) {
  const s = String(text ?? '')
  if (s.length <= max) return s
  if (max <= 1) return '…'
  const room = max - 1
  if (!fromTail) {
    let end = room
    if (end > 0 && isHighSurrogate(s.charCodeAt(end - 1)) && isLowSurrogate(s.charCodeAt(end))) end -= 1
    return `${s.slice(0, end)}…`
  }
  let start = s.length - room
  if (start > 0 && isLowSurrogate(s.charCodeAt(start)) && isHighSurrogate(s.charCodeAt(start - 1))) start += 1
  return `…${s.slice(start)}`
}
const clip = (text, max) => sliceSafe(text, max, false)

function openReadOnlyDb(file, cold = !fs.existsSync(`${file}-wal`) && !fs.existsSync(`${file}-shm`)) {
  // 冷库（目录里没有 -wal 和 -shm，说明没有活跃写连接）用 immutable=1 只读快照打开，绝不在磁盘留下新的 -wal/-shm；
  // 活动库（后台写入中）走常规 WAL 并发只读连接。
  if (cold) {
    const uri = `file:${encodeURI(file).replace(/#/g, '%23').replace(/\?/g, '%3F')}?mode=ro&immutable=1`
    try { return new DatabaseSync(uri, { readOnly: true }) } catch (err) {
      // Fall back to regular readOnly connection if immutable URI is unsupported on this FS.
      void err
    }
  }
  return new DatabaseSync(file, { readOnly: true })
}

function clampInt(value, fallback, min, max) {
  const n = Math.trunc(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.min(Math.max(n, min), max)
}

function parseJson(raw) {
  if (typeof raw !== 'string' || !raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function formatLocal(tsMs) {
  if (!Number.isFinite(tsMs)) return '?'
  const d = new Date(tsMs)
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** host.db path: explicit dbPath > YUNNA_HOST_DB env > default Yunna home. */
export function resolveRecallDbPath({ dbPath = null, env = process.env } = {}) {
  return resolveHostDbPath({ dbPath, env, respectHostDbEnv: true })
}

/** 把用户输入拆成检索词：按空白分，去掉控制字符，最多 SEARCH_MAX_TERMS 个。 */
function splitTermsRaw(query) {
  return String(query ?? '').replace(/\p{Cc}/gu, ' ').split(/\s+/).filter(Boolean)
}
function splitTerms(query) {
  return splitTermsRaw(query).slice(0, SEARCH_MAX_TERMS)
}

/**
 * 把用户输入变成不会报语法错的 FTS5 表达式：每个词各自加双引号（引号本身写两遍），只查摘要列、词之间是「都要有」。
 * 连字符、冒号、括号、AND / OR / NOT / NEAR 这些在引号里都只是普通文字。没有可查的词返回空串。
 */
export function buildFtsQuery(query) {
  const terms = splitTerms(query)
  if (terms.length === 0) return ''
  return `summary_text : (${terms.map(term => `"${term.replace(/"/g, '""')}"`).join(' ')})`
}

const likePattern = term => `%${term.replace(/[\\%_]/g, '\\$&')}%`

/** 命中词前后各留一小段；哪个词都没找到（比如命中在别的字段）就取开头。 */
function snippetAround(text, terms) {
  const flat = oneLine(text)
  const lower = flat.toLowerCase()
  let at = -1
  for (const term of terms) {
    at = lower.indexOf(term.toLowerCase())
    if (at >= 0) break
  }
  if (at < 0) return clip(flat, SNIPPET_RADIUS_CHARS * 2)
  const start = Math.max(0, at - SNIPPET_RADIUS_CHARS)
  const end = Math.min(flat.length, at + SNIPPET_RADIUS_CHARS)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

// 同一个工具目录（sessions/ 与 archived_sessions/ 的上一级）下的同名文件算同一个会话文件；.zst 是归档久了被压缩的同一份
function sessionFileKey(sourcePath) {
  if (typeof sourcePath !== 'string' || !sourcePath) return null
  const m = /^(.*?)\/(?:archived_sessions|sessions)\/(?:.*\/)?([^/]+?)(?:\.zst)?$/.exec(sourcePath.replaceAll('\\', '/'))
  return m ? `${m[1]}|${m[2]}` : null
}

const inArchiveDir = sourcePath => typeof sourcePath === 'string' && /[\\/]archived_sessions[\\/]/.test(sourcePath)

/** 在一条只读连接上备好四个工具共用的东西：全部会话行、主题父链、归档判定。调用结束连接就关，不跨调用缓存。 */
function createReader(db, tables, archivesDir = null) {
  const hasSourceFiles = tables.has('source_files')
  const hasAttrsZst = tables.has('trace_events')
    && db.prepare("SELECT 1 FROM pragma_table_info('trace_events') WHERE name = 'attrs_zst'").get() !== undefined
  const fileByIdCache = new Map()
  const selectPathStmt = hasSourceFiles ? db.prepare('SELECT path FROM source_files WHERE file_id = ?') : null
  function hydrate(row) {
    if (!hasAttrsZst || !row) return row
    return hydrateTraceRow(row, fid => {
      if (fileByIdCache.has(fid)) return fileByIdCache.get(fid)
      const p = selectPathStmt?.get(fid)?.path ?? null
      if (p) fileByIdCache.set(fid, p)
      return p
    })
  }

  const sessions = new Map()
  // 已删除会话按契约永久隐藏，不经召回暴露给外部 AI
  for (const row of db.prepare(`
    SELECT session_id, source_kind, source_app, origin_host, parent_session_id, project_id, title, first_preview,
           started_ms, last_ms, source_path, state
    FROM sessions_view
    WHERE NOT EXISTS (
      SELECT 1 FROM trace_events d
      WHERE d.session_id = sessions_view.session_id AND d.kind = 'session.deleted'
    )
  `).all()) sessions.set(row.session_id, row)

  // 人工归并：后写的盖先写的；父会话为空表示「移出并锁定」，照样盖住下面几种来路；
  // clear_manual_lock（撤销并清手动锁）把这条人工归并整个拿掉，回到下面几种自动识别的来路（和 server.mjs readTopicRelations 同一口径）
  const manualParents = new Map()
  for (const row of db.prepare(`
    SELECT session_id, attrs_json FROM trace_events WHERE kind = 'session.topic.linked'
    ORDER BY ts_ms ASC, lamport_ts ASC, origin_host ASC, origin_seq ASC
  `).all()) {
    // 看板写的是事件自己的 session_id 加 parent_session_id；历史兼容格式写 target_session_id 加 topic_parent_id
    const attrs = parseJson(row.attrs_json)
    const target = String(attrs.target_session_id ?? row.session_id ?? '').trim()
    if (!target) continue
    if (attrs.clear_manual_lock === true || attrs.mode === 'reset') { manualParents.delete(target); continue }
    manualParents.set(target, String(attrs.topic_parent_id ?? attrs.parent_session_id ?? '').trim() || null)
  }

  const handoffParents = new Map()
  for (const row of db.prepare(`
    SELECT session_id, attrs_json FROM trace_events
    WHERE kind = 'session.created' AND attrs_json LIKE '%"handoff_from_session_id"%'
  `).all()) {
    const from = parseJson(row.attrs_json).handoff_from_session_id
    if (row.session_id && typeof from === 'string' && from.trim()) handoffParents.set(row.session_id, from.trim())
  }

  // 两头的会话号：有会话级事件的按 span 找；Claude 没有会话级事件，关联的 evidence 里直接带着两个会话号。
  // CROSS JOIN 让小表 trace_links 在外层，大表 trace_events 走 idx_te_session_span（条件要与索引的 WHERE 一字不差）
  const linkParents = new Map()
  if (tables.has('trace_links')) {
    for (const row of db.prepare(`
      SELECT parent_sid, child_sid FROM (
        SELECT te_from.session_id AS parent_sid, te_to.session_id AS child_sid, tl.created_ms AS created_ms
        FROM trace_links tl
        CROSS JOIN trace_events te_from ON te_from.span_id = tl.from_span_id AND te_from.kind IN ('session.start', 'session.created')
        CROSS JOIN trace_events te_to   ON te_to.span_id   = tl.to_span_id   AND te_to.kind   IN ('session.start', 'session.created')
        WHERE tl.relation IN ('forked_from', 'spawned_subagent')
          AND te_from.session_id IS NOT NULL AND te_to.session_id IS NOT NULL
          AND te_from.session_id <> te_to.session_id
        UNION ALL
        SELECT json_extract(evidence_json, '$.parent_session_id'), json_extract(evidence_json, '$.session_id'), created_ms
        FROM trace_links
        WHERE relation IN ('forked_from', 'spawned_subagent') AND json_valid(evidence_json)
          AND json_extract(evidence_json, '$.session_id') IS NOT NULL
          AND json_extract(evidence_json, '$.parent_session_id') IS NOT NULL
      )
      ORDER BY created_ms ASC, child_sid ASC, parent_sid ASC
    `).all()) {
      if (row.child_sid && row.parent_sid && !linkParents.has(row.child_sid)) linkParents.set(row.child_sid, row.parent_sid)
    }
  }

  function parentOf(sessionId) {
    const pick = (parent, via) => (parent && parent !== sessionId ? { id: parent, via } : null)
    if (manualParents.has(sessionId)) return pick(manualParents.get(sessionId), 'manual')
    const raw = sessions.get(sessionId)?.parent_session_id
    return pick(typeof raw === 'string' ? raw.trim() : '', 'parent')
      ?? pick(handoffParents.get(sessionId), 'handoff')
      ?? pick(linkParents.get(sessionId), 'trace_link')
  }

  // 沿父链走到头；数据里万一成环（A 的父是 B、B 的父又是 A），环上谁先被问到都取环里字典序最小的那个当根，结果不随入口变
  const rootCache = new Map()
  function rootOf(sessionId) {
    const cached = rootCache.get(sessionId)
    if (cached) return cached
    const chain = [sessionId]
    const seen = new Set(chain)
    let root
    for (;;) {
      const cur = chain.at(-1)
      const known = rootCache.get(cur)
      if (known) { root = known; break }
      const parent = parentOf(cur)?.id
      if (!parent) { root = cur; break }
      if (seen.has(parent)) { root = chain.slice(chain.indexOf(parent)).sort()[0]; break }
      seen.add(parent)
      chain.push(parent)
    }
    for (const id of chain) rootCache.set(id, root)
    return root
  }

  let members = null
  function topicMembers() {
    if (members) return members
    members = new Map()
    for (const row of sessions.values()) {
      const root = rootOf(row.session_id)
      if (!members.has(root)) members.set(root, [])
      members.get(root).push(row)
    }
    for (const list of members.values()) list.sort((a, b) => a.started_ms - b.started_ms || a.session_id.localeCompare(b.session_id))
    return members
  }

  // 每个会话文件最近一次被采集器读到时在哪：Codex 归档只挪文件不产生事件，sessions_view.source_path 不一定跟着变
  let latestCursorPath = null
  function cursorPathOf(key) {
    if (!latestCursorPath) {
      latestCursorPath = new Map()
      const rows = tables.has('collector_cursors') ? db.prepare('SELECT source_path, updated_ms FROM collector_cursors').all() : []
      for (const row of rows) {
        const k = sessionFileKey(row.source_path)
        const prev = k && latestCursorPath.get(k)
        if (k && (!prev || row.updated_ms > prev.updated_ms)) latestCursorPath.set(k, row)
      }
    }
    return latestCursorPath.get(key)?.source_path ?? null
  }

  const lastArchiveEvent = db.prepare(`
    SELECT kind FROM trace_events
    WHERE session_id = ? AND kind IN ('session.archived', 'session.unarchived')
    ORDER BY ts_ms DESC, lamport_ts DESC, origin_host DESC, origin_seq DESC LIMIT 1
  `)
  const firstFullEvent = db.prepare(`
    SELECT attrs_json FROM trace_events
    WHERE session_id = ? AND attrs_json IS NOT NULL
    ORDER BY ts_ms ASC, seq ASC LIMIT 1
  `)
  const resolvedSourcePath = row => {
    if (!row?.source_path) return null
    const key = sessionFileKey(row.source_path)
    return (key && cursorPathOf(key)) || row.source_path
  }
  const archivedCache = new Map()
  function isArchived(row) {
    if (archivedCache.has(row.session_id)) return archivedCache.get(row.session_id)
    let archived = row.source_kind === ARCHIVE_IMPORT_SOURCE_KIND || row.state === 'archived'
    if (!archived && row.source_path) archived = inArchiveDir(resolvedSourcePath(row))
    // 归档 / 恢复事件仅由历史兼容对话源写入，其他来源无需查询
    if (!archived && row.source_kind === 'desk') archived = lastArchiveEvent.get(row.session_id)?.kind === 'session.archived'
    archivedCache.set(row.session_id, archived)
    return archived
  }

  const isImported = row => row.source_kind === ARCHIVE_IMPORT_SOURCE_KIND
  function fullFirstAttrs(row) {
    if (!row || !FULL_CONTENT_SOURCE_KINDS.includes(row.source_kind)) return null
    return parseJson(firstFullEvent.get(row.session_id)?.attrs_json)
  }
  // 若标题或首句触及入库截断边界且正文在 attrs 里，先取未截断原文脱敏再裁剪，杜绝跨边界密钥露前半截
  function titleOf(row) {
    let rawTitle = oneLine(row?.title)
    let rawPreview = oneLine(row?.first_preview)
    if (row && (rawTitle.length >= 58 || rawPreview.length >= 195)) {
      const attrs = fullFirstAttrs(row)
      if (attrs && typeof attrs.title === 'string' && oneLine(attrs.title).length > rawTitle.length) rawTitle = oneLine(attrs.title)
      if (attrs && !rawTitle && typeof attrs.content === 'string' && oneLine(attrs.content).length > rawPreview.length) rawPreview = oneLine(attrs.content)
    }
    return clip(redact(rawTitle || rawPreview || row?.session_id || ''), TITLE_MAX_CHARS)
  }
  function previewOf(row) {
    let raw = row?.first_preview ?? ''
    if (row && raw.length >= 195) {
      const attrs = fullFirstAttrs(row)
      if (attrs && typeof attrs.content === 'string' && attrs.content.length > raw.length) raw = attrs.content
    }
    return redact(raw)
  }

  /** 会话清单里的一行。 */
  function describeSession(row) {
    const parent = parentOf(row.session_id)
    return {
      session_id: row.session_id,
      title: titleOf(row),
      source_app: row.source_app,
      project_id: row.project_id ?? null,
      host: row.origin_host,
      archived: isArchived(row),
      imported: isImported(row),
      parent_session_id: parent?.id ?? null,
      link_source: parent?.via ?? null,
      first_ms: row.started_ms,
      last_ms: row.last_ms,
    }
  }

  /** 把一组成员会话汇成主题的一行；只从可见成员里取标题与项目，避免 exclude_archived 时回显已归档母会话的信息。 */
  function describeTopic(topicId, rows) {
    const head = rows.find(r => r.session_id === topicId) ?? rows[0]
    return {
      topic_id: topicId,
      title: titleOf(head),
      project_id: head.project_id ?? rows.find(r => r.project_id)?.project_id ?? null,
      source_apps: [...new Set(rows.map(r => r.source_app))].sort(),
      session_count: rows.length,
      archived: rows.every(isArchived),
      imported: rows.every(isImported),
      first_ms: Math.min(...rows.map(r => r.started_ms)),
      last_ms: Math.max(...rows.map(r => r.last_ms)),
    }
  }

  return { db, sessions, rootOf, topicMembers, isArchived, isImported, resolvedSourcePath, describeSession, describeTopic, titleOf, previewOf, hydrate, hasAttrsZst, archivesDir }
}

function flags(item) {
  return `${item.archived ? ' · 已归档' : ''}${item.imported ? ' · 外部导入' : ''}`
}

function listRecentTopics(reader, args, { now }) {
  const days = clampInt(args.days, 7, 1, 3650)
  const limit = clampInt(args.limit, 20, 1, 100)
  const includeArchived = args.include_archived !== false
  const projectId = typeof args.project_id === 'string' ? args.project_id.trim() : ''
  const sourceApp = typeof args.source_app === 'string' ? args.source_app.trim() : ''
  const sinceMs = now() - days * DAY_MS

  const topics = []
  for (const [topicId, all] of reader.topicMembers()) {
    const rows = includeArchived ? all : all.filter(row => !reader.isArchived(row))
    if (rows.length === 0) continue
    if (sourceApp && !rows.some(row => row.source_app === sourceApp)) continue
    const topic = reader.describeTopic(topicId, rows)
    if (topic.last_ms < sinceMs) continue
    if (projectId && topic.project_id !== projectId && !rows.some(row => row.project_id === projectId)) continue
    topics.push(topic)
  }
  topics.sort((a, b) => b.last_ms - a.last_ms || a.topic_id.localeCompare(b.topic_id))
  const shown = topics.slice(0, limit)

  const lines = shown.map(t => `- ${formatLocal(t.last_ms)} ${t.title}\n  topic_id=${t.topic_id} · ${t.source_apps.join('+')} · ${t.session_count} 个会话${t.project_id ? ` · 项目 ${t.project_id}` : ''}${flags(t)}`)
  const head = shown.length
    ? `最近 ${days} 天有活动的主题 ${topics.length} 个${topics.length > shown.length ? `，列出最近 ${shown.length} 个` : ''}（${includeArchived ? '含' : '不含'}归档）：`
    : `最近 ${days} 天没有符合条件的主题（库里共 ${reader.sessions.size} 个会话）。可以把 days 调大，或用 yunna_search_history 按关键词找。`
  return {
    content: [{ type: 'text', text: [head, ...lines].join('\n') }],
    structuredContent: { days, include_archived: includeArchived, total: topics.length, topics: shown },
  }
}

function searchHistory(reader, args) {
  const rawTerms = splitTermsRaw(args.query)
  const terms = rawTerms.slice(0, SEARCH_MAX_TERMS)
  const termsTruncated = rawTerms.length > SEARCH_MAX_TERMS
  if (terms.length === 0) return errorResult('yunna_search_history 需要非空的 query。')
  const limit = clampInt(args.limit, 10, 1, 50)
  const includeArchived = args.include_archived !== false
  const projectId = typeof args.project_id === 'string' ? args.project_id.trim() : ''
  const sourceApp = typeof args.source_app === 'string' ? args.source_app.trim() : ''
  const { db, sessions } = reader

  const hits = new Map() // 每个会话只留最先排到的一条
  const allowed = row => row
    && (!projectId || row.project_id === projectId)
    && (!sourceApp || row.source_app === sourceApp)
    && (includeArchived || !reader.isArchived(row))
  // 文摘一律先脱敏、再围着命中词截取：反过来的话，密钥被截成半截就认不出来，会把前半段漏出去
  const add = (row, tsMs, text, match) => {
    if (hits.size >= limit || !row || hits.has(row.session_id) || !allowed(row)) return
    hits.set(row.session_id, {
      topic_id: reader.rootOf(row.session_id),
      session_id: row.session_id,
      title: reader.titleOf(row),
      source_app: row.source_app,
      project_id: row.project_id ?? null,
      archived: reader.isArchived(row),
      imported: reader.isImported(row),
      ts_ms: tsMs,
      match,
      snippet: snippetAround(redact(text), terms),
    })
  }

  const fullTextOfEvent = row => {
    const attrs = parseJson(row.attrs_json)
    if (row.kind === 'chat.compact' && typeof attrs.summary === 'string' && attrs.summary.trim()) return attrs.summary
    if (FULL_CONTENT_SOURCE_KINDS.includes(row.source_kind) && typeof attrs.content === 'string' && attrs.content.trim()) return attrs.content
    return row.summary_text ?? ''
  }

  // 1. 标题 / 首句：每个词都要出现（对长标题/首句先过 titleOf 口径防止跨截断边界漏半截密钥）
  const lowered = terms.map(term => term.toLowerCase())
  const titled = [...sessions.values()]
    .filter(row => {
      if (!allowed(row)) return false
      const hay = `${row.title ?? ''}\n${row.first_preview ?? ''}`.toLowerCase()
      return lowered.every(term => hay.includes(term))
    })
    .sort((a, b) => b.last_ms - a.last_ms)
  for (const row of titled) {
    const safeTitle = reader.titleOf(row)
    const preview = reader.previewOf(row)
    add(row, row.last_ms, preview && preview !== safeTitle ? `${safeTitle} ${preview}` : safeTitle, 'title')
  }

  // 项目 / 来源 / 归档 / 已删除直接在 SQL 层预筛，避免归档、已删或单会话刷屏占满 LIMIT 漏掉活跃命中
  const excludedIds = includeArchived ? [] : [...sessions.values()].filter(r => reader.isArchived(r)).map(r => r.session_id)
  const filterSql = `${projectId ? ' AND sv.project_id = ?' : ''}${sourceApp ? ' AND sv.source_app = ?' : ''} AND NOT EXISTS (SELECT 1 FROM trace_events d WHERE d.session_id = te.session_id AND d.kind = 'session.deleted')${excludedIds.length ? ' AND te.session_id NOT IN (SELECT value FROM json_each(?))' : ''}`
  const filterParams = [
    ...(projectId ? [projectId] : []),
    ...(sourceApp ? [sourceApp] : []),
    ...(excludedIds.length ? [JSON.stringify(excludedIds)] : []),
  ]
  const batchSize = Math.max(limit * 10, 60)

  // 2. 全文索引（英文、数字按词命中），分批拉取并在字面校验后再收录（避免 foo-bar 误命中 foo bar）
  const extraZstCol = reader.hasAttrsZst ? ', te.attrs_zst' : ''
  if (hits.size < limit) {
    try {
      const ftsStmt = db.prepare(`
        SELECT te.session_id, te.ts_ms, te.kind, te.source_kind, te.summary_text, te.attrs_json${extraZstCol}
        FROM trace_events_fts
        JOIN trace_events te ON te.seq = trace_events_fts.rowid
        JOIN sessions_view sv ON sv.session_id = te.session_id
        WHERE trace_events_fts MATCH ? AND te.kind NOT LIKE 'gov.%'${filterSql}
        ORDER BY bm25(trace_events_fts) ASC, te.ts_ms DESC
        LIMIT ? OFFSET ?
      `)
      const ftsQuery = buildFtsQuery(args.query)
      for (let offset = 0; hits.size < limit && offset < SEARCH_MAX_SCAN_ROWS; offset += batchSize) {
        const rows = ftsStmt.all(ftsQuery, ...filterParams, batchSize, offset)
        for (const rawRow of rows) {
          const row = reader.hydrate(rawRow)
          const body = fullTextOfEvent(row)
          const bodyLower = body.toLowerCase()
          if (!lowered.every(term => bodyLower.includes(term))) continue
          add(sessions.get(row.session_id), row.ts_ms, body, 'message')
          if (hits.size >= limit) break
        }
        if (rows.length < batchSize) break
      }
    } catch (ftsErr) {
      // FTS5 query syntax fallback: continue to substring LIKE scan below.
      void ftsErr
    }
  }

  // 3. 子串匹配：中文、特殊符号、Desk/归档全文（attrs.content）与跨设备交接正文（chat.compact attrs.summary）
  if (hits.size < limit) {
    const fullKinds = FULL_CONTENT_SOURCE_KINDS.map(kind => `'${kind}'`).join(', ')
    const termSql = terms.map(() => `(te.summary_text LIKE ? ESCAPE '\\'
      OR (te.source_kind IN (${fullKinds}) AND json_valid(te.attrs_json) AND json_extract(te.attrs_json, '$.content') LIKE ? ESCAPE '\\')
      OR (te.kind = 'chat.compact' AND json_valid(te.attrs_json) AND json_extract(te.attrs_json, '$.summary') LIKE ? ESCAPE '\\'))`).join(' AND ')
    const likeStmt = db.prepare(`
      SELECT te.session_id, te.ts_ms, te.kind, te.source_kind, te.summary_text, te.attrs_json
      FROM trace_events te
      JOIN sessions_view sv ON sv.session_id = te.session_id
      WHERE ${termSql} AND te.kind NOT LIKE 'gov.%'${filterSql}
      ORDER BY te.ts_ms DESC
      LIMIT ? OFFSET ?
    `)
    const likeParams = terms.flatMap(term => { const p = likePattern(term); return [p, p, p] })
    for (let offset = 0; hits.size < limit && offset < SEARCH_MAX_SCAN_ROWS; offset += batchSize) {
      const rows = likeStmt.all(...likeParams, ...filterParams, batchSize, offset)
      for (const rawRow of rows) {
        const row = reader.hydrate(rawRow)
        add(sessions.get(row.session_id), row.ts_ms, fullTextOfEvent(row), 'message')
        if (hits.size >= limit) break
      }
      if (rows.length < batchSize) break
    }
  }

  // 4. 2A 冷归档包补充检索（events-YYYY-MM.jsonl.zst）：按最新月份倒序只读流式匹配
  if (includeArchived && hits.size < limit && reader.archivesDir) {
    let files = []
    try {
      files = fs.readdirSync(reader.archivesDir)
        .filter(name => /^events-\d{4}-\d{2}\.jsonl\.zst$/.test(name))
        .sort()
        .reverse()
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.warn(`[yunna-recall] archive dir scan skipped: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    for (const fileName of files) {
      if (hits.size >= limit) break
      try {
        const text = zlib.zstdDecompressSync(fs.readFileSync(path.join(reader.archivesDir, fileName))).toString('utf8')
        const lines = text.split('\n')
        const fastSafeTerms = lowered.filter(t => /^[a-z0-9_-]+$/.test(t))
        for (let i = lines.length - 1; i >= 0 && hits.size < limit; i -= 1) {
          const line = lines[i].trim()
          if (!line) continue
          if (fastSafeTerms.length > 0) {
            const lineLower = line.toLowerCase()
            if (!fastSafeTerms.every(term => lineLower.includes(term))) continue
          }
          const ev = JSON.parse(line)
          if (!ev || typeof ev.session_id !== 'string' || String(ev.kind || '').startsWith('gov.')) continue
          const sRow = sessions.get(ev.session_id)
          if (!sRow) continue
          if (projectId && sRow.project_id !== projectId) continue
          if (sourceApp && sRow.source_app !== sourceApp) continue
          const body = fullTextOfEvent(ev)
          if (!lowered.every(term => body.toLowerCase().includes(term))) continue
          add(sRow, Number(ev.ts_ms) || sRow.last_ms, body, 'message')
        }
      } catch (err) {
        console.warn(`[yunna-recall] cold archive read skipped (${fileName}): ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  const list = [...hits.values()]
  const lines = list.map(h => `- ${formatLocal(h.ts_ms)} [${h.source_app}] ${h.title}${flags(h)}\n  session_id=${h.session_id} · topic_id=${h.topic_id}\n  ${h.snippet}`)
  const truncNote = termsTruncated ? `（查询词超过 ${SEARCH_MAX_TERMS} 个，只按前 ${SEARCH_MAX_TERMS} 个检索）` : ''
  const head = list.length
    ? `「${redact(oneLine(args.query))}」命中 ${list.length} 个会话${truncNote}（每个会话只列一条；看全程用 yunna_get_topic_timeline，读内容用 yunna_get_session_transcript）：`
    : `「${redact(oneLine(args.query))}」没有命中${truncNote}（${includeArchived ? '已含' : '未含'}归档）。换个更短的关键词，或去掉 project_id / source_app 再试。`
  return {
    content: [{ type: 'text', text: [head, ...lines].join('\n') }],
    structuredContent: {
      query: redact(oneLine(args.query)),
      include_archived: includeArchived,
      ...(termsTruncated ? { terms_truncated: true, max_terms: SEARCH_MAX_TERMS } : {}),
      hits: list,
    },
  }
}

function getTopicTimeline(reader, args) {
  const id = typeof args.id === 'string' ? args.id.trim() : ''
  if (!id) return errorResult('yunna_get_topic_timeline 需要 id（topic_id 或 session_id）。')
  const gapMin = clampInt(args.gap_min, 15, 1, 1440)
  const members = reader.topicMembers()
  // 传进来的可以是主题里任何一个会话；也可以是没采到的父会话号（它名下的子会话还在）
  const topicId = reader.sessions.has(id) ? reader.rootOf(id) : (members.has(id) ? id : null)
  const rows = topicId ? members.get(topicId) : null
  if (!rows?.length) return errorResult(`找不到主题或会话：${id}。先用 yunna_list_recent_topics 或 yunna_search_history 拿到 id。`)

  const ids = JSON.stringify(rows.map(row => row.session_id))
  const counts = new Map(reader.db.prepare(`
    SELECT t.session_id, COUNT(*) AS events,
           SUM(t.kind IN (${MESSAGE_KINDS.map(kind => `'${kind}'`).join(', ')})) AS messages
    FROM json_each(?) AS j
    CROSS JOIN trace_events AS t ON t.session_id = j.value
    WHERE ${SESSION_ACTIVITY_SQL}
    GROUP BY t.session_id
  `).all(ids).map(row => [row.session_id, row]))

  const segments = reader.db.prepare(`
    WITH ev AS (
      SELECT t.session_id, t.ts_ms, t.seq, LAG(t.ts_ms) OVER (PARTITION BY t.session_id ORDER BY t.ts_ms, t.seq) AS prev_ms
      FROM json_each(?) AS j
      CROSS JOIN trace_events AS t ON t.session_id = j.value
      WHERE ${SESSION_ACTIVITY_SQL}
    ), marked AS (
      SELECT session_id, ts_ms,
             SUM(prev_ms IS NULL OR ts_ms - prev_ms > ?) OVER (PARTITION BY session_id ORDER BY ts_ms, seq ROWS UNBOUNDED PRECEDING) AS seg
      FROM ev
    )
    SELECT session_id, MIN(ts_ms) AS start_ms, MAX(ts_ms) AS end_ms, COUNT(*) AS events
    FROM marked GROUP BY session_id, seg ORDER BY start_ms, session_id
  `).all(ids, gapMin * 60_000).map(row => ({
    session_id: row.session_id,
    source_app: reader.sessions.get(row.session_id)?.source_app ?? null,
    start_ms: row.start_ms,
    end_ms: row.end_ms,
    events: row.events,
  }))

  const topic = reader.describeTopic(topicId, rows)
  // 子会话太多时明确保留真正的根会话（按 topicId，不盲取时间最早者）和最近的其余成员
  let listed = rows
  if (rows.length > TIMELINE_MAX_SESSIONS) {
    const rootRow = rows.find(r => r.session_id === topicId) ?? rows[0]
    const rest = rows.filter(r => r !== rootRow)
    listed = [rootRow, ...rest.slice(-(TIMELINE_MAX_SESSIONS - 1))]
  }
  const sessionList = listed.map(row => ({
    ...reader.describeSession(row),
    message_count: Number(counts.get(row.session_id)?.messages ?? 0),
    event_count: Number(counts.get(row.session_id)?.events ?? 0),
  }))
  const timeline = segments.slice(-TIMELINE_MAX_SEGMENTS)
  const result = {
    ...topic,
    hosts: [...new Set(rows.map(row => row.origin_host))].sort(),
    gap_min: gapMin,
    sessions: sessionList,
    sessions_truncated: listed.length < rows.length,
    timeline,
    timeline_truncated: timeline.length < segments.length,
  }

  const text = [
    `主题：${topic.title}${flags(topic)}`,
    `topic_id=${topic.topic_id} · ${topic.source_apps.join('+')} · ${topic.session_count} 个会话 · ${formatLocal(topic.first_ms)} → ${formatLocal(topic.last_ms)}${topic.project_id ? ` · 项目 ${topic.project_id}` : ''}`,
    `会话${result.sessions_truncated ? `（只列根会话和最近 ${TIMELINE_MAX_SESSIONS - 1} 个）` : ''}：`,
    ...sessionList.map(s => `- [${s.source_app}] ${s.title}${flags(s)}\n  session_id=${s.session_id} · ${s.message_count} 条消息 / ${s.event_count} 条事件${s.parent_session_id ? ` · 接在 ${s.parent_session_id} 后（${s.link_source}）` : ''}`),
    `时间线（同一会话停顿超过 ${gapMin} 分钟另起一段${result.timeline_truncated ? `，只列最近 ${TIMELINE_MAX_SEGMENTS} 段` : ''}）：`,
    ...timeline.map(seg => `- ${formatLocal(seg.start_ms)} → ${formatLocal(seg.end_ms)} [${seg.source_app ?? '?'}] ${seg.session_id} · ${seg.events} 条事件`),
  ].join('\n')
  return { content: [{ type: 'text', text }], structuredContent: result }
}

/** 一条事件 → 摘录里的一条消息；不值得给外部 AI 看的（只报用量、会话管理、监控）返回 null。 */
function refineEvent(ev) {
  const attrs = parseJson(ev.attrs_json)
  const summary = oneLine(ev.summary_text)
  const compactBody = ev.kind === 'chat.compact' && typeof attrs.summary === 'string' && attrs.summary.trim() ? attrs.summary.trim() : ''
  const body = compactBody || ((typeof attrs.content === 'string' && attrs.content.trim()) ? attrs.content.trim() : summary)
  const tool = TOOL_MARKER_RE.exec(summary)
  if (ev.kind === 'tool.call' || ev.kind === 'tool.result') return summary ? { role: 'tool', text: clip(redact(summary), TOOL_LINE_MAX_CHARS) } : null
  if (ev.kind === 'chat.user' || ev.kind === 'turn.user') return body ? { role: 'user', text: body } : null
  if (ev.kind === 'chat.assistant' || ev.kind === 'turn.assistant' || ev.kind === 'llm.call') {
    if (!body || USAGE_ONLY_SUMMARY_RE.test(summary)) return null
    return tool ? { role: 'tool', text: redact(tool[1]) } : { role: 'assistant', text: body }
  }
  if (SUMMARY_KINDS.has(ev.kind)) return body ? { role: 'summary', text: body } : null
  return null
}

function getSessionTranscript(reader, args) {
  const sessionId = typeof args.session_id === 'string' ? args.session_id.trim() : ''
  if (!sessionId) return errorResult('yunna_get_session_transcript 需要 session_id。')
  const row = reader.sessions.get(sessionId)
  if (!row) return errorResult(`找不到会话：${sessionId}。先用 yunna_search_history 或 yunna_get_topic_timeline 拿到 session_id。`)
  const maxChars = clampInt(args.max_chars, 12_000, TRANSCRIPT_MIN_CHARS, TRANSCRIPT_MAX_CHARS)
  const tail = args.tail !== false

  // 排除 gov.* 监控事件，避免高频巡检占满扫描窗口把真实消息挤出去
  const totalEvents = Number(reader.db.prepare("SELECT COUNT(*) AS n FROM trace_events WHERE session_id = ? AND kind NOT LIKE 'gov.%'").get(sessionId)?.n ?? 0)
  const zstSelect = reader.hasAttrsZst ? ', attrs_zst' : ''
  const scanned = reader.db.prepare(`
    SELECT kind, ts_ms, summary_text, attrs_json${zstSelect} FROM trace_events
    WHERE session_id = ? AND kind NOT LIKE 'gov.%' ORDER BY ts_ms ${tail ? 'DESC' : 'ASC'}, seq ${tail ? 'DESC' : 'ASC'} LIMIT ?
  `).all(sessionId, TRANSCRIPT_SCAN_EVENTS).map(r => reader.hydrate(r))
  if (tail) scanned.reverse()

  // 时间顺整理：连着的工具调用并成一行，同一条回复的重复记录只留一条
  /** @type {{ role: string, ts_ms: any, text?: string, tools?: string[] }[]} */
  const refined = []
  for (const ev of scanned) {
    const msg = refineEvent(ev)
    if (!msg) continue
    const prev = refined.at(-1)
    if (msg.role === 'tool' && prev?.role === 'tool' && prev.tools) {
      prev.tools.push(msg.text)
      continue
    }
    if (prev && prev.role === msg.role && prev.text === msg.text) continue
    refined.push(msg.role === 'tool' ? { role: 'tool', ts_ms: ev.ts_ms, tools: [msg.text] } : { ...msg, ts_ms: ev.ts_ms })
  }
  for (const msg of refined) {
    if (msg.role !== 'tool' || !msg.tools) continue
    const tally = new Map()
    for (const name of msg.tools) tally.set(name, (tally.get(name) ?? 0) + 1)
    msg.text = clip(redact(`工具调用：${[...tally].map(([name, n]) => (n > 1 ? `${name}×${n}` : name)).join('、')}`), TOOL_LINE_MAX_CHARS)
    delete msg.tools
  }

  // 先脱敏再截断：省略号计入 maxChars 预算，且不劈开 UTF-16 代理对
  const ordered = tail ? refined.toReversed() : refined
  const kept = []
  let used = 0
  let cut = false
  for (const msg of ordered) {
    const room = maxChars - used
    if (room <= 0) break
    const full = redact(msg.text)
    cut = full.length > room
    const text = cut ? sliceSafe(full, room, tail) : full
    kept.push({ role: msg.role, ts_ms: msg.ts_ms, text })
    used += text.length
  }
  if (tail) kept.reverse()
  const truncated = cut || kept.length < refined.length || totalEvents > scanned.length

  const fullContent = FULL_CONTENT_SOURCE_KINDS.includes(row.source_kind)
  const rawSourcePath = reader.resolvedSourcePath(row)
  const sourcePath = rawSourcePath ? redactPrivatePaths(rawSourcePath) : null
  const result = {
    ...reader.describeSession(row),
    topic_id: reader.rootOf(sessionId),
    // 原生 CLI 会话库里每条消息只存 ≤ 240 字摘要，原文在 source_path 指的本机文件里
    content_level: fullContent ? 'full' : 'summary',
    source_path: sourcePath,
    total_events: totalEvents,
    message_count: kept.length,
    truncated,
    tail,
    max_chars: maxChars,
    messages: kept,
  }
  const text = [
    `会话：${result.title}${flags(result)}`,
    `session_id=${sessionId} · topic_id=${result.topic_id} · ${row.source_app}${row.project_id ? ` · 项目 ${row.project_id}` : ''} · 共 ${totalEvents} 条事件，摘出 ${kept.length} 条${truncated ? `（已截断，保留${tail ? '最新' : '最早'}的部分）` : ''}`,
    ...(fullContent ? [] : [`注意：这个来源库里每条消息只存 240 字以内的摘要${sourcePath ? `，原文在 ${sourcePath}` : ''}。`]),
    '',
    ...kept.map(m => `[${m.role} ${formatLocal(m.ts_ms)}] ${m.text}`),
  ].join('\n')
  return { content: [{ type: 'text', text }], structuredContent: result }
}

function getHandoff({ db }, args) {
  const result = buildSessionHandoff(db, args.session_id, args)
  if (!result) return errorResult('未找到该会话，请核对 session_id。')
  return { content: [{ type: 'text', text: result.prompt }], structuredContent: result }
}

function getSubscriptionQuota({ db }, { provider }, { now }) {
  if (provider !== undefined && !SUBSCRIPTION_QUOTA_IDS.includes(provider)) return errorResult('Invalid subscription provider')
  const pluginKvGet = createQuotaKvReader(db)
  const host = pluginKvGet(HOST_IDENTITY_KV_PLUGIN_ID, HOST_IDENTITY_KV_KEY)
  const result = projectSubscriptionQuota({
    db, hostId: typeof host === 'string' ? host : null, nowMs: now(), provider,
    entries: readQuotaEntries(pluginKvGet),
    pricingService: createPricingService({ hostDb: { pluginKvGet }, network: false }),
  })
  return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
}

function sanitizeMcpOutput(payload) {
  const redacted = redactEgressJson(payload).value
  const fold = node => {
    if (typeof node === 'string') return redactPrivatePaths(node)
    if (Array.isArray(node)) return node.map(fold)
    if (node && typeof node === 'object') {
      const out = {}
      for (const [k, v] of Object.entries(node)) out[k] = fold(v)
      return out
    }
    return node
  }
  return fold(redacted)
}

function errorResult(text, extra = undefined) {
  return sanitizeMcpOutput({ isError: true, content: [{ type: 'text', text }], ...(extra ? { structuredContent: extra } : {}) })
}

async function fleetActivity(file, ts, selected) {
  const [dbFile, wal, shm] = await Promise.all([file, file + '-wal', file + '-shm'].map(f => fs.promises.stat(f, { throwIfNoEntry: false })))
  if (!dbFile) return { sessions: [], tasks: [] }
  const db = openReadOnlyDb(file, !wal && !shm)
  try {
    return readFleetActivity(db, ts, selected)
  } finally {
    db.close()
  }
}

let fleetCache
function recallFleet(file, env, now) {
  const home = resolveYunnaHome({ env })
  if (fleetCache?.file !== file || fleetCache.home !== home) {
    fleetCache = {
      file, home,
      status: createFleet({ yunnaHome: home, hostId: env.YUNNA_HOST_ID, now, activity: (ts,selected) => fleetActivity(file, ts, selected) }),
    }
  }
  return fleetCache.status
}

async function getFleetStatus(getFleet, args) {
  if (args.postflight != null && !['colab', 'flow'].includes(args.postflight)) throw new RangeError('invalid postflight')
  const { archive_candidates = [], archive_prompt, ...status } = await getFleet({ refresh: args.refresh === true, postflight: args.postflight ?? null })
  // Finished jobs are for the project flow. What an agent has to know is who is busy and until when
  const now = nodes => nodes?.map(node => node.jobs ? { ...node, jobs: node.jobs.filter(job => job.state === 'running') } : node)
  return { ...status, devices: now(status.devices), pools: now(status.pools), services: now(status.services), archive_candidates: archive_candidates.map(({ project_id, file_count, bytes }) => ({ project_id, file_count, bytes })) }
}

async function getRecommendation(getFleet, args, env) {
  computeNeeds(args)
  const snapshot = await getFleet(args.project_id ? { project_id:args.project_id } : undefined)
  const advice = recommendCompute(snapshot, args)
  return { observed_ms: snapshot.observed_ms, ...advice, dispatch_plan: dispatchPlan(snapshot, advice, args, { port: Number(env.YUNNA_PORT) || 18900 }) }
}

async function fleetResult(tool, getFleet, args, env) {
  try {
    const result = sanitizeMcpOutput(await tool.run(getFleet, args, env))
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
  } catch (err) {
    return errorResult(err instanceof RangeError ? err.message : '算力探测暂不可用')
  }
}

export const RECALL_TOOLS = buildRecallToolSpecs({
  listRecentTopics,
  searchHistory,
  getTopicTimeline,
  getSessionTranscript,
  getHandoff,
  getSubscriptionQuota,
  getFleetStatus,
  recommendCompute: getRecommendation,
})

/**
 * 执行一个召回工具 → MCP tools/call 的 result（{ content, structuredContent?, isError? }）。
 * 每次调用现开一条只读连接、用完就关：不占着读事务挡后台检查点，库后来才建出来也不用重启本进程。
 */
export function callRecallTool(name, args = {}, { dbPath = null, env = process.env, now = Date.now, probeFleet = undefined } = {}) {
  const tool = RECALL_TOOLS.find(t => t.name === name)
  if (!tool) return errorResult(`未知工具：${name}`)
  const file = resolveRecallDbPath({ dbPath, env })
  if (tool.run === getFleetStatus || tool.run === getRecommendation) {
    return fleetResult(tool, probeFleet ?? recallFleet(file, env, now), args ?? {}, env)
  }
  const safeFile = redactPrivatePaths(file)
  const unavailable = reason => errorResult(
    `${reason}: ${safeFile}\nStart Yunna once (or run \`yunna --import <archive>\`), or set YUNNA_HOST_DB.`,
    { available: false, db_path: safeFile },
  )
  if (!fs.existsSync(file)) return unavailable('还没有 host.db')
  let db
  try {
    db = openReadOnlyDb(file)
  } catch (error) {
    return unavailable(`host.db 打不开（${error.message}）`)
  }
  let inTx = false
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
    db.exec('BEGIN DEFERRED')
    inTx = true
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name))
    if (!tables.has('trace_events') || !tables.has('sessions_view')) return unavailable('host.db 是空库，还没有事件表')
    const explicitHome = typeof env?.YUNNA_HOME === 'string' && env.YUNNA_HOME.trim()
      ? env.YUNNA_HOME.trim()
      : (typeof env?.DESK_HOME === 'string' && env.DESK_HOME.trim() ? env.DESK_HOME.trim() : null)
    const archivesDir = resolveLedgerArchivesDir({ yunnaHome: explicitHome ?? path.dirname(file), env })
    const reader = tool.run === getHandoff || tool.run === getSubscriptionQuota ? { db } : createReader(db, tables, archivesDir)
    const out = tool.run(reader, args && typeof args === 'object' ? args : {}, { now })
    return sanitizeMcpOutput(out)
  } catch (error) {
    return errorResult(`${name} 执行失败：${error.message}`)
  } finally {
    if (inTx) {
      try { db.exec('ROLLBACK') } catch (rollbackErr) { void rollbackErr }
    }
    db.close()
  }
}
