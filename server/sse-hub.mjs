// Single multiplexed SSE hub with view subscriptions and backpressure protection. The database is the replay log.
//
// Responsibilities:
//   1. Serves GET /api/v1/stream?views=events,sessions,sync with Last-Event-ID replay (frame id = trace_events.seq).
//   2. 25s keepalive heartbeat (zero timers when zero clients are connected).
//   3. Cursor discipline: control frames (connected / resync.required / quota.updated) omit `id`.
//   4. Backpressure: clients whose backlog from earlier ticks exceeds maxClientBufferBytes are disconnected and recover via Last-Event-ID.

import crypto from 'node:crypto'
import {
  SSE_CONNECTED_EVENT_NAME,
  SSE_HEARTBEAT_EVENT_NAME,
  SSE_RESYNC_EVENT_NAME,
  SSE_TRACE_EVENT_NAME,
} from './contracts/api-contract.mjs'
import { redactEgressJson } from './lib/egress-redact.mjs'

export const DEFAULT_SSE_HEARTBEAT_MS = 25_000 // 存活心跳周期（ms），避开代理空闲断链同时低唤醒
export const DEFAULT_SSE_RETRY_MS = 500 // 浏览器 EventSource 重连基线（200ms–2s 静默重连窗口）
export const DEFAULT_MAX_CLIENT_BUFFER_BYTES = 256 * 1024 // 单客户端实时积压上限（bytes），超限断开防 OOM
export const SSE_REPLAY_LIMIT = 200 // eventsAfter 一次最多给最新的这么多条：界面总共只留 200 条

const DEFAULT_VIEWS = Object.freeze(['*'])

// 兼容前端 topic 写法到核心视图名的归一映射
const TOPIC_TO_VIEW = Object.freeze({
  '*': '*',
  all: '*',
  'api-panel': 'api-panel',
  api_panel: 'api-panel',
  events: 'events',
  'events.tail': 'events',
  runs: 'runs',
  'harness.runs': 'runs',
  harness: 'runs',
  plugins: 'plugins',
  'plugin.updated': 'plugins',
  sandbox: 'sandbox',
  'sandbox.policy': 'sandbox',
  sessions: 'sessions',
  'sessions.continuity': 'sessions',
  chat: 'chat',
  'chat.stream': 'chat',
  sync: 'sync',
  workspaces: 'workspaces',
})

/** 将逗号分隔字符串或数组归一为标准视图集合（空输入退回通配符 *）。纯函数。 */
export function parseViewFilter(rawViews) {
  if (rawViews == null) return new Set(DEFAULT_VIEWS)
  const list = Array.isArray(rawViews)
    ? rawViews
    : String(rawViews).split(',')
  const views = new Set()
  for (const item of list) {
    const trimmed = String(item ?? '').trim().toLowerCase()
    if (!trimmed) continue
    const mapped = TOPIC_TO_VIEW[trimmed] ?? trimmed
    if (mapped === '*') return new Set(['*'])
    views.add(mapped)
  }
  return views.size > 0 ? views : new Set(DEFAULT_VIEWS)
}

/** 推导一条 trace_events 应投递到哪些 SSE 视图。纯函数。 */
export function viewsForTraceEvent(event) {
  const views = new Set(['events'])
  const kind = String(event?.kind ?? '')
  if (kind.startsWith('llm.') || kind === 'budget.denied') {
    views.add('api-panel')
  }
  if (kind.startsWith('run.') || kind.startsWith('tool.') || kind.startsWith('harness.')) {
    views.add('runs')
    views.add('api-panel')
  }
  if (kind.startsWith('plugin.')) {
    views.add('plugins')
    views.add('api-panel')
  }
  if (kind.startsWith('sandbox.')) {
    views.add('sandbox')
    views.add('api-panel')
  }
  if (kind.startsWith('session.') || kind.startsWith('handoff.')) {
    views.add('sessions')
  }
  if (kind.startsWith('chat.')) {
    views.add('chat')
    views.add('sessions')
  }
  if (kind.startsWith('sync.')) {
    views.add('sync')
  }
  return [...views]
}

// id 为 null 的是控制帧：不写 id 行，EventSource / 客户端解析器保留原游标
function formatSseFrame({ id = null, event, data }) {
  const safeEvent = String(event || 'message').replace(/[\r\n]/g, '')
  const idLine = id === null ? '' : `id: ${id}\n`
  return `${idLine}event: ${safeEvent}\ndata: ${JSON.stringify(redactEgressJson(data).value)}\n\n`
}

function clientMatchesFrame(client, frameViews, frameWorkspaceId) {
  if (client.workspaceId && frameWorkspaceId && client.workspaceId !== frameWorkspaceId) {
    return false
  }
  if (client.views.has('*')) return true
  for (const view of frameViews) {
    if (client.views.has(view)) return true
  }
  return false
}

/**
 * 创建单一按视图订阅 SSE 推送中心。
 * latestId() 与 eventsAfter(id) 读库：内存里不留事件副本，没有客户端时一次提交只花一条 MAX(seq)，重启后也能补发。
 * 返回 { handleStream, announce, publish, publishTraceEvents, stats, close }。
 */
export function createSseHub({
  heartbeatMs = DEFAULT_SSE_HEARTBEAT_MS,
  retryMs = DEFAULT_SSE_RETRY_MS,
  maxClientBufferBytes = DEFAULT_MAX_CLIENT_BUFFER_BYTES,
  latestId = () => 0,
  eventsAfter = _id => [],
  now = () => Date.now(),
} = {}) {
  const clients = new Map()
  const streamId = crypto.randomUUID()
  let seq = 0 // 已推到哪一条
  let heartbeatTimer = null
  let lastBeatMonoNs = process.hrtime.bigint()
  let heartbeatsSent = 0
  let publishedTotal = 0
  let droppedWrites = 0
  let droppedSlowClients = 0
  let resyncsSent = 0

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  function removeClient(clientId) {
    const entry = clients.get(clientId)
    if (!entry) return
    clients.delete(clientId)
    entry.detach()
    if (clients.size === 0) stopHeartbeat()
  }

  // 慢客户端：断开并销毁连接释放写缓冲，客户端按 Last-Event-ID 重连补发
  function dropSlowClient(entry) {
    droppedSlowClients += 1
    removeClient(entry.clientId)
    try {
      if (typeof entry.res.destroy === 'function') entry.res.destroy()
      else if (!entry.res.writableEnded) entry.res.end()
    } catch (err) {
      // removeClient 已摘监听并置 closed（只读 getter，不可再赋值）；这里只把非预期的关闭失败计入统计
      if (err?.code !== 'ERR_STREAM_DESTROYED' && err?.code !== 'EPIPE') droppedWrites += 1
    }
  }

  // 同一轮同步执行里的连续写入（一批 trace_event、重连补发）会被 http 层 cork 到下一个 tick 才 flush，
  // writableLength 因此包含本轮尚未 flush 的字节；按轮次记账，只把更早轮次写入且至今未 flush 的部分算作积压
  let burstSeq = 0
  let burstRolloverScheduled = false
  function currentBurst() {
    if (!burstRolloverScheduled) {
      burstRolloverScheduled = true
      process.nextTick(() => {
        burstRolloverScheduled = false
        burstSeq += 1
      })
    }
    return burstSeq
  }

  function safeWrite(entry, chunk) {
    if (entry.closed || entry.res.writableEnded || entry.res.destroyed) {
      removeClient(entry.clientId)
      return false
    }
    try {
      const burst = currentBurst()
      if (entry.burst !== burst) {
        entry.burst = burst
        entry.burstStartBytes = entry.writtenBytes
      }
      entry.res.write(chunk)
      entry.writtenBytes += Buffer.byteLength(chunk)
      // Live backlog = bytes from earlier bursts still unflushed, excluding initial replay bytes,
      // so same-tick batches and reconnect replays are never mistaken for a slow consumer.
      const staleQueued = (entry.res.writableLength ?? 0) - (entry.writtenBytes - entry.burstStartBytes)
      const backlog = Math.min(staleQueued, entry.burstStartBytes - entry.replayEndBytes)
      if (backlog > maxClientBufferBytes) {
        dropSlowClient(entry)
        return false
      }
      return true
    } catch {
      droppedWrites += 1
      removeClient(entry.clientId)
      return false
    }
  }

  function ensureHeartbeat() {
    if (heartbeatTimer || clients.size === 0) return
    lastBeatMonoNs = process.hrtime.bigint()
    heartbeatTimer = setInterval(() => {
      const nowMonoNs = process.hrtime.bigint()
      const monoElapsedMs = Number((nowMonoNs - lastBeatMonoNs) / 1_000_000n)
      lastBeatMonoNs = nowMonoNs
      const ts = now()
      heartbeatsSent += 1
      const controlPayload = `: ping ${ts}\n` + formatSseFrame({
        id: null,
        event: SSE_HEARTBEAT_EVENT_NAME,
        data: {
          stream_id: streamId,
          ts_ms: ts,
          latest_id: seq,
          mono_elapsed_ms: monoElapsedMs,
        },
      })
      for (const entry of clients.values()) {
        safeWrite(entry, controlPayload)
      }
      if (clients.size === 0) stopHeartbeat()
    }, heartbeatMs)
    heartbeatTimer.unref?.()
  }

  function broadcast(frame, views, workspaceId = null) {
    // Map 迭代中删除当前项是安全的（safeWrite 断链时 removeClient）
    for (const entry of clients.values()) {
      if (clientMatchesFrame(entry, views, workspaceId)) safeWrite(entry, frame)
    }
  }

  function publish({ id = seq + 1, event = 'message', data = {}, views = ['events'], workspaceId = null }) {
    seq = id
    publishedTotal += 1
    broadcast(formatSseFrame({ id, event, data }), views, workspaceId)
  }

  function publishControl({ event, data, views = ['events'] }) {
    broadcast(formatSseFrame({ id: null, event, data }), views)
  }

  function publishTraceEvents(events) {
    for (const ev of events) {
      publish({ id: ev.id, event: SSE_TRACE_EVENT_NAME, data: ev, views: viewsForTraceEvent(ev), workspaceId: ev.project_id })
    }
  }

  /** 告诉客户端 lastId 之后有它收不到的事件，该重新拉快照。 */
  function requireResync(entry, lastId) {
    resyncsSent += 1
    safeWrite(entry, formatSseFrame({ event: SSE_RESYNC_EVENT_NAME, data: { last_id: lastId, latest_id: seq } }))
  }

  /** 库里有新事件：推给连着的客户端；没人连着只挪游标。 */
  function announce() {
    const from = seq
    seq = latestId()
    if (clients.size === 0 || seq <= from) return
    const events = eventsAfter(from)
    if (events.length === SSE_REPLAY_LIMIT) for (const entry of clients.values()) requireResync(entry, from)
    publishTraceEvents(events)
  }

  /** 处理 GET /api/v1/stream：建立 SSE 长连接，按 Last-Event-ID 增量补发缺失帧。 */
  function handleStream(req, res, url, { extraHeaders = {} } = {}) {
    announce()
    const rawViews = url.searchParams.get('views') ?? url.searchParams.get('topics')
    const views = parseViewFilter(rawViews)
    const workspaceId = (url.searchParams.get('workspace_id') || url.searchParams.get('wid') || '').trim() || null
    const clientId = `sse_${crypto.randomBytes(8).toString('hex')}`
    const rawLastId = req.headers['last-event-id'] ?? url.searchParams.get('last_event_id') ?? url.searchParams.get('since_id')
    const parsedLastId = rawLastId !== undefined && rawLastId !== null && String(rawLastId).trim() !== ''
      ? Math.trunc(Number(rawLastId))
      : null
    const lastId = parsedLastId !== null && Number.isFinite(parsedLastId) && parsedLastId >= 0 ? parsedLastId : null
    const missed = lastId === null ? [] : eventsAfter(lastId) // 在响应头之前读库：出错还能回 500，而不是让进程退出

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-yunna-sse-client-id': clientId,
      ...extraHeaders,
    })

    let closed = false
    const onClose = () => {
      closed = true
      removeClient(clientId)
    }

    const entry = {
      clientId,
      req,
      res,
      views,
      workspaceId,
      connectedAtMs: now(),
      writtenBytes: 0,
      replayEndBytes: 0,
      burst: -1,
      burstStartBytes: 0,
      get closed() {
        return closed
      },
      detach() {
        closed = true
        req.off('close', onClose)
        res.off('close', onClose)
        res.off('error', onClose)
      },
    }

    req.once('close', onClose)
    res.once('close', onClose)
    res.once('error', onClose)
    clients.set(clientId, entry)
    ensureHeartbeat()

    // 控制帧不带 id 行：告知重连间隔与 client_id，不推进客户端游标
    safeWrite(entry, `retry: ${retryMs}\n`)
    safeWrite(entry, formatSseFrame({
      event: SSE_CONNECTED_EVENT_NAME,
      data: {
        stream_id: streamId,
        client_id: clientId,
        views: [...views],
        workspace_id: workspaceId,
        last_id: seq,
        latest_id: seq,
        retry_ms: retryMs,
      },
    }))

    // 客户端游标超前（换过库）或缺的比一次能补的多
    if (lastId !== null && (lastId > seq || missed.length === SSE_REPLAY_LIMIT)) requireResync(entry, lastId)
    // 补发 lastId 之后的事件（每帧带真实 id）；补发量计入背压豁免
    for (const ev of missed) {
      if (!clientMatchesFrame(entry, viewsForTraceEvent(ev), ev.project_id)) continue
      const frame = formatSseFrame({ id: ev.id, event: SSE_TRACE_EVENT_NAME, data: ev })
      entry.replayEndBytes = entry.writtenBytes + Buffer.byteLength(frame)
      if (!safeWrite(entry, frame)) break
    }

    return clientId
  }

  /** 返回推送中心运行统计（纯内存读取）。 */
  function stats() {
    return {
      active_clients: clients.size,
      last_id: seq,
      heartbeat_active: Boolean(heartbeatTimer),
      heartbeat_ms: heartbeatMs,
      heartbeats_sent: heartbeatsSent,
      published_total: publishedTotal,
      dropped_writes: droppedWrites,
      dropped_slow_clients: droppedSlowClients,
      resyncs_sent: resyncsSent,
      max_client_buffer_bytes: maxClientBufferBytes,
    }
  }

  /** 优雅停机：停心跳并断开全部 SSE 客户端，零句柄残留。 */
  function close() {
    stopHeartbeat()
    for (const entry of clients.values()) {
      removeClient(entry.clientId)
      try {
        if (!entry.res.writableEnded) entry.res.end()
      } catch (err) {
        // 单个响应 end() 失败不能中断停机循环，否则其余客户端不关、server.close() 挂起
        if (err?.code !== 'ERR_STREAM_DESTROYED' && err?.code !== 'EPIPE') droppedWrites += 1
      }
    }
    clients.clear()
  }

  return {
    handleStream,
    announce,
    publish,
    publishControl,
    publishTraceEvents,
    stats,
    close,
  }
}
