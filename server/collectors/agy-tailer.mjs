// Event-driven incremental collector for local Antigravity CLI/Desktop SQLite logs (no cold full scan).
//
// Responsibilities:
//   1. Watches ~/.gemini/antigravity-cli or ~/.gemini/antigravity (debounced 500ms) for
//      conversation_summaries.db(-wal) and conversations/<uuid>.db(-wal).
//   2. Syncs conversations newer than the cursor watermark plus directly watched DB hits,
//      yielding the event loop if a batch exceeds 10ms.
//   3. Writes deterministic event IDs (agy:<conversation_id>:<call_key>) idempotently in one transaction.
//
// Invariants:
//   - No -shm watches (read-only SQLite opens mutate -shm and would self-trigger).
//   - Single-flight sync: concurrent triggers coalesce into one trailing pass.

import fs from 'node:fs'
import path from 'node:path'
import { ulidDeterministic } from '../lib/ulid.mjs'
import { redactEgressText } from '../lib/egress-redact.mjs'
import { fail } from '../lib/errors.mjs'
import { AGY_SUMMARIES_DB, listAgyConversations, readAgyCallUsage } from './agy-conversations.mjs'
import { nativeTitleOf } from './normalizers-common.mjs'
import { normalizeAgyRecord } from './normalizers.mjs'
import { createDebouncedTailWatcher, DEFAULT_DEBOUNCE_MS, normalizeSourcePath } from './incremental-tailer.mjs'

export const DEFAULT_AGY_COLLECTOR_ID = 'v2-agy-tailer'
const YIELD_BUDGET_MS = 10
const PREVIEW_MAX_CHARS = 120
const SYSTEM_TAG_PREVIEW_RE = /^<(?:system[-_ ]?(?:prompt|instruction)|user_rules|developer_instructions)\b/i
const CURSOR_FILE_IDENTITY = 'agy-sqlite'
const DISPLAY_FIELDS = ['title', 'agent_name', 'preview', 'parent_id']
const SUMMARIES_FILE_RE = /^conversation_summaries\.db(-wal)?$/
const CONVERSATION_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db(-wal)?$/i

const yieldLoop = () => new Promise(resolve => setImmediate(resolve))

/** 数据目录下的变动路径 → { kind: 'summaries' } | { kind: 'conversation', id, dbFile }；-shm 与无关文件返回 null。纯函数。 */
export function classifyAgyPath(root, filePath) {
  const parts = path.relative(root, filePath).split(path.sep)
  if (parts.length === 1 && SUMMARIES_FILE_RE.test(parts[0])) return { kind: 'summaries' }
  if (parts.length !== 2 || parts[0] !== 'conversations') return null
  const match = CONVERSATION_FILE_RE.exec(parts[1])
  if (!match) return null
  return { kind: 'conversation', id: match[1].toLowerCase(), dbFile: path.join(root, 'conversations', `${match[1]}.db`) }
}

/** Normalize a conversation preview: redact secrets, collapse whitespace, truncate to <= 120 chars. Pure function. */
export function cleanAgyPreview(raw) {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed || SYSTEM_TAG_PREVIEW_RE.test(trimmed)) return null
  const text = redactEgressText(trimmed).text.replace(/\s+/g, ' ').trim()
  if (!text) return null
  return text.length > PREVIEW_MAX_CHARS ? text.slice(0, PREVIEW_MAX_CHARS).trimEnd() : text
}

/** 一段对话的展示字段：顶层对话用原生 title，子 Agent / Swarm Worker 退回 agent_name（都脱敏截断，绝不拿 preview 冒充标题）。 */
function displayOf(conv) {
  return {
    title: nativeTitleOf(conv.title) ?? nativeTitleOf(conv.agent_name) ?? null,
    preview: cleanAgyPreview(conv.preview),
    parentSessionId: conv.parent_id ? `agy:${String(conv.parent_id).toLowerCase()}` : null,
  }
}

function watermarkOf(cursor) {
  if (!cursor || cursor.row_watermark === null || cursor.row_watermark === undefined) return null
  const n = Number(cursor.row_watermark)
  if (!Number.isFinite(n)) fail('DESK_CURSOR_STATE_CORRUPT', `agy 游标水位不是数字：${cursor.source_path}`)
  return n
}

/**
 * 创建 Agy 增量采集器。返回 { sync, flush, close, watching }：
 * sync() 单飞跑一轮（返回 { conversations, eventsInserted, failed, displayPatched }）；watch=true 时挂目录监听自动触发；
 * onCommitted() 在有新事件入库并提交后调用（推 SSE）；
 */
export function createAgyTailer({
  hostDb = undefined,
  root = undefined,
  collectorId = DEFAULT_AGY_COLLECTOR_ID,
  originHost = null,
  pricing = null,
  resolveProjectId = null,
  emitAfterMs = null,
  watch = false,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  watchFactory = undefined,
  onCommitted = null,
  onError = null,
  now = () => Date.now(),
} = {}) {
  if (!hostDb || typeof hostDb.getCollectorCursor !== 'function') {
    fail('DESK_TAILER_INVALID', 'createAgyTailer 需要有效的 hostDb 实例')
  }
  if (!root) fail('DESK_TAILER_INVALID', 'createAgyTailer 需要 agy 数据目录 root')
  const resolvedRoot = path.resolve(String(root))
  const summariesPath = normalizeSourcePath(path.join(resolvedRoot, AGY_SUMMARIES_DB))
  const floorMs = Number.isFinite(emitAfterMs) ? emitAfterMs : -Infinity
  const pendingHits = new Map() // 对话号（小写）→ 对话库路径：本轮 fs.watch 直接命中的
  const progressById = new Map() // 对话号 → 已读到第几步：每轮只读新步；进程重启后整段重读一次，靠确定性 event_id 幂等
  let listed = { stamp: '', rows: [] } // 摘要库没变就沿用上次的对话列表（活跃时九成以上的触发只写对话库）
  let syncPromise = null
  let rerun = false
  let closed = false

  function reportError(error) {
    if (typeof onError === 'function') onError(error, resolvedRoot)
  }

  function summariesStamp() {
    return ['', '-wal'].map(suffix => {
      const st = fs.statSync(summariesPath + suffix, { throwIfNoEntry: false })
      return st ? `${st.size}:${st.mtimeMs}` : ''
    }).join('|')
  }

  async function ingestConversation(conv) {
    const progress = { ...(progressById.get(conv.id) ?? { from: 0, mark: undefined, names: new Map() }) }
    const calls = readAgyCallUsage(conv.file, progress)
    if (calls === null) return { inserted: 0 } // 摘要库里有、对话库已被删
    const display = displayOf(conv)
    const events = []
    const links = new Map()
    for (const call of calls) {
      // 只按初始 emitAfterMs 过滤冷历史，不按上次调用时间截断：乱序晚提交的并发调用靠确定性 event_id 幂等补齐，永不漏计
      if (call.ts < floorMs) continue
      const normalized = normalizeAgyRecord({
        conversation_id: conv.id,
        parent_conversation_id: conv.parent_id,
        idx: call.key,
        model: call.model,
        ts_ms: call.ts,
        duration_ms: call.duration_ms,
        usage: call.usage,
        billing_source: 'subscription',
        project_dir: conv.project_dir,
        title: display.title ?? undefined,
        summary: display.preview ?? `agy ${call.model ?? ''}`.trim(),
      }, { originHost, pricing, resolveProjectId })
      for (const ev of normalized.events) {
        events.push({ ...ev, event_id: ulidDeterministic(`agy:${conv.id}:${call.key}`, call.ts) })
      }
      for (const link of normalized.links) links.set(link.link_id, link)
    }
    const result = events.length > 0
      ? hostDb.withTransaction(() => {
          hostDb.insertTraceLinks([...links.values()])
          return hostDb.appendEventsBatch(events)
        })
      : { inserted: 0 }
    progressById.set(conv.id, progress) // 落库之后才前进：写失败的一批下轮原样重读
    if (result.inserted > 0) onCommitted?.()
    return result
  }

  async function syncOnce() {
    const hits = new Map(pendingHits)
    pendingHits.clear()
    const summaryWatermark = watermarkOf(hostDb.getCollectorCursor(collectorId, summariesPath)) ?? floorMs
    const stamp = summariesStamp()
    const relisted = stamp !== listed.stamp
    const conversations = relisted ? listAgyConversations(resolvedRoot) : listed.rows
    let maxSeen = summaryWatermark
    const targets = []
    for (const conv of conversations) {
      const lastMs = conv.last_at ? Date.parse(conv.last_at) : Number.NaN
      if (Number.isFinite(lastMs) && lastMs > maxSeen) maxSeen = lastMs
      const changed = Number.isFinite(lastMs) && lastMs > summaryWatermark
      if (changed || hits.has(conv.id)) targets.push(conv)
      hits.delete(conv.id)
    }
    // 命中了但摘要库还没收录的新对话：直接按库文件读
    for (const [id, dbFile] of hits) {
      targets.push({ id, title: '', project_dir: null, parent_id: null, file: dbFile })
    }

    let eventsInserted = 0
    let failed = 0
    let sliceStart = Date.now()
    for (const conv of targets) {
      if (closed) break
      try {
        eventsInserted += (await ingestConversation(conv)).inserted
      } catch (error) {
        // 单段对话格式认不出不拦其余对话，但记失败并不推高摘要水位，下轮仍会重试、热引导也不误写覆盖起点
        if (error?.code !== 'DESK_SESSION_FORMAT_UNKNOWN') throw error
        failed += 1
        reportError(error)
      }
      if (Date.now() - sliceStart >= YIELD_BUDGET_MS) {
        await yieldLoop()
        sliceStart = Date.now()
      }
    }
    // 存量补齐：旧游标 + 幂等 event_id 不会重插事件，已入库会话的展示字段（标题 / 首句 / 父会话）只在物化视图里补空缺
    // 要写的只有两种：刚入库的对话，和这次列出来与上次不一样的
    let displayPatched = 0
    const before = new Map(listed.rows.map(conv => [conv.id, conv]))
    const read = new Set(targets)
    const displays = (relisted ? conversations.filter(conv => read.has(conv) || DISPLAY_FIELDS.some(k => before.get(conv.id)?.[k] !== conv[k])) : targets)
      .map(conv => ({ id: conv.id, ...displayOf(conv) }))
      .filter(d => d.title || d.preview || d.parentSessionId)
    if (!closed && displays.length > 0) {
      hostDb.withTransaction(() => {
        for (const { id, title, preview, parentSessionId } of displays) {
          if (hostDb.patchSessionDisplay({ sessionId: `agy:${id}`, title, firstPreview: preview, parentSessionId })) displayPatched += 1
        }
      })
    }
    if (!closed) listed = { stamp, rows: conversations } // 写完才换：这一轮中途出错，下一轮还会重列、重比
    if (!closed && failed === 0 && Number.isFinite(maxSeen) && maxSeen > summaryWatermark) {
      hostDb.upsertCollectorCursor({
        collector_id: collectorId,
        source_path: summariesPath,
        file_identity: CURSOR_FILE_IDENTITY,
        row_watermark: String(maxSeen),
        parser_state_json: '{}',
        updated_ms: now(),
      })
    }
    return { conversations: targets.length, eventsInserted, failed, displayPatched }
  }

  /** 单飞跑一轮同步；进行中再调用会合并成紧接着的下一轮，返回同一个 Promise。 */
  function sync() {
    if (closed) return Promise.resolve({ conversations: 0, eventsInserted: 0, failed: 0, displayPatched: 0 })
    if (syncPromise) {
      rerun = true
      return syncPromise
    }
    syncPromise = (async () => {
      const total = { conversations: 0, eventsInserted: 0, failed: 0, displayPatched: 0 }
      do {
        // 先让出一拍：同一去抖批次里后续的 onFile 先把命中的对话号记进来，再一起读（清标记放在让出之后，同批触发不多跑一轮）
        await yieldLoop()
        rerun = false
        const round = await syncOnce()
        total.conversations += round.conversations
        total.eventsInserted += round.eventsInserted
        total.failed += round.failed
        total.displayPatched += round.displayPatched
      } while (rerun && !closed)
      return total
    })().finally(() => {
      syncPromise = null
    })
    return syncPromise
  }

  function triggerSync() {
    sync().catch(reportError)
  }

  const watcher = watch
    ? createDebouncedTailWatcher({
        // 非递归只听根目录与 conversations/：避开同根下 brain/、scratch/worktrees 等上万子目录的 FSEvents 噪声
        dirs: [resolvedRoot, path.join(resolvedRoot, 'conversations')].filter(dir => fs.existsSync(dir)),
        recursive: false,
        debounceMs,
        filter: file => classifyAgyPath(resolvedRoot, file) !== null,
        onFile: (file) => {
          const hit = classifyAgyPath(resolvedRoot, file)
          if (hit?.kind === 'conversation') pendingHits.set(hit.id, hit.dbFile)
          triggerSync()
        },
        // 脏路径溢出或监听报错：按摘要库水位整体补一轮（只补变过的对话，不是冷扫）
        onOverflow: triggerSync,
        onError,
        ...(watchFactory ? { watchFactory } : {}),
      })
    : null

  return {
    root: resolvedRoot,
    sync,
    /** 等监听里排着的去抖批次和进行中的同步都跑完（测试与停服前用）。 */
    async flush() {
      if (watcher) await watcher.flush()
      if (syncPromise) await syncPromise
    },
    get watching() {
      return watcher !== null && watcher.stats().watchedDirs.length > 0
    },
    close() {
      closed = true
      if (watcher) watcher.close()
      pendingHits.clear()
    },
  }
}
