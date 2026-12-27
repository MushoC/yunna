// Read-only reader for local Antigravity CLI/Desktop SQLite conversation logs.
//
// Storage layout (~/.gemini/antigravity-cli or ~/.gemini/antigravity):
//   - conversation_summaries.db: metadata table (title, preview, step_count, workspace_uris,
//     last_modified_time, parent_conversation_id).
//   - conversations/<uuid>.db: per-conversation SQLite with protobuf steps (step_type 14 = user message, 15 = assistant reply)
// Read-only opening discipline:
//   - Active non-empty -wal -> open standard read-only so in-flight turns remain visible.
//   - Missing or empty -wal -> open with immutable=1 so no -shm/-wal files are created.
//   - Any unrecognized schema or protobuf failure fails fast instead of returning empty data.

import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fail } from '../lib/errors.mjs'

export const AGY_SUMMARIES_DB = 'conversation_summaries.db'
const AGY_NO_USAGE_STEPS = new Set([14, 132]) // 用户步与工具步从不带用量（实测 3.1 万步），卡住也不必等
const AGY_REREAD_TAIL = 20 // 改写上一条消息会原位替换末尾几步、总步数不变，所以末尾这几步每次都重读
const AGY_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SUMMARY_COLUMNS = ['conversation_id', 'title', 'preview', 'step_count', 'last_modified_time', 'workspace_uris', 'parent_conversation_id', 'last_user_input_time']

const unknown = (file, why) => fail('DESK_SESSION_FORMAT_UNKNOWN', `agy 对话读不出来（${file}）：${why}`, { source: 'agy', file })

const walActive = file => { try { return fs.statSync(`${file}-wal`).size > 0 } catch { return false } }

function openReadOnly(file) {
  if (!fs.existsSync(file)) return null
  if (walActive(file)) {
    try { return { db: new DatabaseSync(file, { readOnly: true }), file } } catch (error) {
      unknown(file, `-wal 非空但只读打开失败（${error.code ?? error.message}），不退回 immutable 以免读到撕裂的主库`)
    }
  }
  try {
    return { db: new DatabaseSync(`file:${encodeURI(file)}?immutable=1`, { readOnly: true }), file }
  } catch (error) {
    unknown(file, `打不开（${error.code ?? error.message}）`)
  }
}

function query(handle, sql, ...params) {
  try {
    return handle.db.prepare(sql).all(...params)
  } catch (error) {
    unknown(handle.file, `查询失败（${error.message}）`)
  }
}

// agy 写的是「2026-12-03 00:56:50.757567+00:00」：SQLite 风格，Date.parse 不认空格和微秒
export function agyTimeIso(value) {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.exec(String(value ?? '').trim())
  if (!match) return null
  const ms = Date.parse(`${match[1]}T${match[2]}${match[3] ? match[3].slice(0, 4) : ''}${match[4] ?? 'Z'}`)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

// workspace_uris: JSON array of file:// URIs -> take first local path.
function workspaceDir(raw) {
  try {
    const first = JSON.parse(raw ?? '[]')?.[0]
    return typeof first === 'string' && first.startsWith('file://') ? decodeURIComponent(new URL(first).pathname) : null
  } catch { return null }
}

/** 列出 agy 的对话 → [{ id, title, agent_name, preview, project_dir, step_count, last_at, last_user_at, parent_id, file }]；数据目录没有摘要库 → []。
 *  agent_name 是可选列（子 Agent / Swarm Worker 的名字，如 arch-auditor）：旧版摘要库没有这列时一律返回 ''。 */
export function listAgyConversations(root) {
  if (!root) return []
  const handle = openReadOnly(path.join(root, AGY_SUMMARIES_DB))
  if (!handle) return []
  try {
    const columns = new Set(query(handle, 'PRAGMA table_info(conversation_summaries)').map(row => row.name))
    const missing = SUMMARY_COLUMNS.filter(name => !columns.has(name))
    if (missing.length) unknown(handle.file, `conversation_summaries 缺列 ${missing.join('、')}`)
    const selected = columns.has('agent_name') ? [...SUMMARY_COLUMNS, 'agent_name'] : SUMMARY_COLUMNS
    return query(handle, `SELECT ${selected.join(', ')} FROM conversation_summaries`)
      .filter(row => AGY_ID_RE.test(String(row.conversation_id)))
      .map(row => ({
        id: String(row.conversation_id).toLowerCase(),
        title: String(row.title ?? ''), agent_name: String(row.agent_name ?? '').trim(), preview: String(row.preview ?? ''),
        project_dir: workspaceDir(row.workspace_uris),
        step_count: Number(row.step_count) || 0,
        last_at: agyTimeIso(row.last_modified_time), last_user_at: agyTimeIso(row.last_user_input_time),
        parent_id: row.parent_conversation_id ? String(row.parent_conversation_id) : null,
        file: path.join(root, 'conversations', `${String(row.conversation_id)}.db`),
      }))
  } finally {
    handle.db.close()
  }
}

// ---- protobuf：只按字段号取长度前缀的字段，够认两种步的文字 ----

function readVarint(buf, at) {
  let value = 0
  let shift = 0
  for (let i = at; i < buf.length && shift < 64; i++) {
    value += (buf[i] & 0x7f) * 2 ** shift
    shift += 7
    if (buf[i] < 0x80) return { value, next: i + 1 }
  }
  return null
}

/** 一层 protobuf 消息里字段号为 field 的第一个长度前缀字段 → Buffer；没有 → undefined；不是合法的 protobuf → null。 */
export function protoField(buf, field) {
  let at = 0
  let found
  while (at < buf.length) {
    const key = readVarint(buf, at)
    if (!key || key.value < 8) return null
    at = key.next
    const wire = key.value % 8
    if (wire === 0) {
      const skip = readVarint(buf, at)
      if (!skip) return null
      at = skip.next
    } else if (wire === 1 || wire === 5) {
      at += wire === 1 ? 8 : 4
    } else if (wire === 2) {
      const len = readVarint(buf, at)
      if (!len || len.next + len.value > buf.length) return null
      if (found === undefined && Math.floor(key.value / 8) === field) found = buf.subarray(len.next, len.next + len.value)
      at = len.next + len.value
    } else return null
    if (at > buf.length) return null
  }
  return found
}

/** 一层 protobuf 消息里字段号为 field 的第一个整数字段 → number；没有 → undefined；不是合法的 protobuf → null。 */
export function protoVarint(buf, field) {
  let at = 0
  let found
  while (at < buf.length) {
    const key = readVarint(buf, at)
    if (!key || key.value < 8) return null
    at = key.next
    const wire = key.value % 8
    if (wire === 0) {
      const value = readVarint(buf, at)
      if (!value) return null
      if (found === undefined && Math.floor(key.value / 8) === field) found = value.value
      at = value.next
    } else if (wire === 1 || wire === 5) {
      at += wire === 1 ? 8 : 4
    } else if (wire === 2) {
      const len = readVarint(buf, at)
      if (!len || len.next + len.value > buf.length) return null
      at = len.next + len.value
    } else return null
    if (at > buf.length) return null
  }
  return found
}

// 沿字段路径往下取；任何一层不是合法 protobuf → null，路径上缺字段 → undefined
function protoPath(buf, fields) {
  let cur = buf
  for (const field of fields) {
    cur = protoField(cur, field)
    if (!cur) return cur
  }
  return cur
}

// Extract per-call model usage from steps.metadata & gen_metadata protobuf blobs.
//   steps.metadata field 1 = start timestamp (sec/nsec), field 8 = end timestamp,
//   field 9 = usage block (1 model enum, 2 uncached input, 3 total output incl. reasoning, 5 cache read, 7 call id).
//   gen_metadata.data maps model enum (field 1 -> 4 -> 1) to model name (field 3 -> 28).
// Returns [{ ts, duration_ms, key, model, usage }] or null when the conversation DB is absent.
//
// `progress` = { from, mark, names } makes repeated reads of one conversation incremental. A model step is written before its
// usage arrives, so `from` never passes the first step that may still get one (no usage, no end time), nor the last few steps.
// `mark` is the metadata of the last skipped step. If it changed, the conversation was rewound (and may have grown back): start over.
export function readAgyCallUsage(file, progress = { from: 0, mark: undefined, names: new Map() }) {
  const handle = openReadOnly(file)
  if (!handle) return null
  try {
    const markBefore = idx => query(handle, 'SELECT hex(metadata) AS mark FROM steps WHERE idx = ?', idx - 1)[0]?.mark
    if (progress.from > 0 && markBefore(progress.from) !== progress.mark) progress.from = 0
    let namesRead = false
    const modelOf = id => {
      if (!progress.names.has(id) && !namesRead) {
        namesRead = true
        for (const row of query(handle, 'SELECT data FROM gen_metadata')) {
          const data = row.data instanceof Uint8Array ? Buffer.from(row.data) : Buffer.alloc(0)
          const usage = protoPath(data, [1, 4])
          const name = protoPath(data, [3, 28])
          const key = usage ? protoVarint(usage, 1) : null
          if (Number.isInteger(key) && name) progress.names.set(key, name.toString('utf8'))
        }
      }
      return progress.names.get(id) ?? null
    }
    const calls = []
    let open = null
    let last = -1
    for (const row of query(handle, 'SELECT idx, step_type, metadata FROM steps WHERE idx >= ? ORDER BY idx', progress.from)) {
      last = row.idx
      const meta = row.metadata instanceof Uint8Array ? Buffer.from(row.metadata) : null
      const usage = meta ? protoField(meta, 9) : null
      if (!usage) {
        if (open === null && !AGY_NO_USAGE_STEPS.has(row.step_type) && !(meta && protoField(meta, 8))) open = row.idx
        continue
      }
      const started = protoField(meta, 1)
      const seconds = started ? protoVarint(started, 1) : null
      if (!Number.isInteger(seconds)) unknown(handle.file, `第 ${row.idx} 步有用量但没有时间`)
      const ts = seconds * 1000 + Math.floor((protoVarint(started, 2) ?? 0) / 1e6)
      const finished = protoField(meta, 8)
      const endSeconds = finished ? protoVarint(finished, 1) : null
      const endMs = Number.isInteger(endSeconds) ? endSeconds * 1000 + Math.floor((protoVarint(finished, 2) ?? 0) / 1e6) : null
      const count = field => protoVarint(usage, field) ?? 0
      const key = protoField(usage, 7)
      calls.push({
        ts,
        duration_ms: endMs !== null && endMs >= ts ? endMs - ts : null,
        key: key ? key.toString('utf8') : `step:${row.idx}`,
        model: modelOf(protoVarint(usage, 1)),
        // Gemini 没有缓存写入费：cache_create 记 null（记 0 会因为价目表里 Gemini 没配缓存写入价而整行估不了）
        usage: { input: count(2), output: count(3), cache_read: count(5), reasoning: count(9), cache_create: null },
      })
    }
    progress.from = Math.max(0, Math.min(open ?? last + 1, last + 1 - AGY_REREAD_TAIL))
    progress.mark = markBefore(progress.from)
    return calls
  } finally {
    handle.db.close()
  }
}
