// Single multiplexed SSE hub with view subscriptions, bounded ring buffer, and backpressure protection.
//
// Responsibilities:
//   1. Serves GET /api/v1/stream?views=events,sessions,sync with Last-Event-ID replay.
//   2. updateSubscription(): in-process live view/workspace filter updates (no HTTP route in the API contract).
//   3. 25s keepalive heartbeat (zero timers when zero clients are connected).
//   4. Cursor discipline: control frames (connected / resync.required / subscriptions.updated) omit `id`.
//   5. Backpressure: clients whose backlog from earlier ticks exceeds maxClientBufferBytes are disconnected and recover via Last-Event-ID.

import crypto from 'node:crypto'
import { SSE_TRACE_EVENT_NAME } from './contracts/api-contract.mjs'
import { fail } from './lib/errors.mjs'
import { redactEgressJson } from './lib/egress-redact.mjs'

export const DEFAULT_SSE_HEARTBEAT_MS = 25_000 // 存活心跳周期（ms），避开代理空闲断链同时低唤醒
export const DEFAULT_SSE_RETRY_MS = 500 // 浏览器 EventSource 重连基线（200ms–2s 静默重连窗口）
export const DEFAULT_BUFFER_CAPACITY = 2048 // 内存环形补发缓冲上限，兼顾断线续流与有界堆内存
export const DEFAULT_MAX_CLIENT_BUFFER_BYTES = 256 * 1024 // 单客户端实时积压上限（bytes），超限断开防 OOM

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
  const sourceKind = String(event?.source_kind ?? '')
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
 * 返回 { handleStream, updateSubscription, publish, publishTraceEvents, stats, close }。
 */
export function createSseHub({
  heartbeatMs = DEFAULT_SSE_HEARTBEAT_MS,
  retryMs = DEFAULT_SSE_RETRY_MS,
  bufferCapacity = DEFAULT_BUFFER_CAPACITY,
  maxClientBufferBytes = DEFAULT_MAX_CLIENT_BUFFER_BYTES,
  now = () => Date.now(),
} = {}) {
  const clients = new Map()
  const capacity = Math.max(1, Math.trunc(bufferCapacity))
  const ring = new Array(capacity)
  let head = 0 // 最旧一帧的槽位
  let size = 0
  const streamId = crypto.randomUUID()
  let seq = 0
  let heartbeatTimer = null
  let publishedTotal = 0
  let droppedWrites = 0
  let droppedSlowClients = 0
  let resyncsSent = 0

  function oldestId() {
    return size > 0 ? ring[head].id : 0
  }

  function pushRecord(record) {
    if (size < capacity) {
      ring[(head + size) % capacity] = record
      size += 1
    } else {
      ring[head] = record
      head = (head + 1) % capacity
    }
  }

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

  // 慢客户端：断开并销毁连接释放写缓冲，客户端按 Last-Event-ID 重连补发（缺口超出缓冲时收到 resync.required）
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
    heartbeatTimer = setInterval(() => {
      const pingFrame = `: ping ${now()}\n\n`
      for (const entry of clients.values()) {
        safeWrite(entry, pingFrame)
      }
      if (clients.size === 0) stopHeartbeat()
    }, heartbeatMs)
    heartbeatTimer.unref?.()
  }

  /** 向符合视图与工作区过滤条件的订阅端推送一条结构化 SSE 事件，并写入有界补发缓冲。 */
  function publish({
    event = 'message',
    data = {},
    view = null,
    views = null,
    workspaceId = null,
    tsMs = now(),
  }) {
    const normalizedViews = views
      ? [...parseViewFilter(views)]
      : (view ? [...parseViewFilter([view])] : ['events'])

    seq += 1
    publishedTotal += 1
    const frame = formatSseFrame({ id: seq, event, data })
    const record = {
      id: seq,
      event,
      views: normalizedViews,
      workspace_id: workspaceId ?? null,
      ts_ms: Math.trunc(tsMs),
      data,
      frame,
    }

    pushRecord(record)

    // Map 迭代中删除当前项是安全的（safeWrite 断链时 removeClient）
    for (const entry of clients.values()) {
      if (clientMatchesFrame(entry, normalizedViews, record.workspace_id)) {
        safeWrite(entry, frame)
      }
    }
    return record
  }

  /** 将已落库的 trace_events 批量推送到 SSE（保留 is_replayed 标记避免客户端误告警）。 */
  function publishTraceEvents(events, { isReplayed = false } = {}) {
    if (!Array.isArray(events) || events.length === 0) return []
    const records = []
    for (const ev of events) {
      const targetViews = viewsForTraceEvent(ev)
      const numericId = Number.isFinite(Number(ev.id)) ? Number(ev.id) : (Number.isFinite(Number(ev.seq)) ? Number(ev.seq) : seq + 1)
      const payload = isReplayed
        ? { ...ev, id: numericId, is_replayed: true }
        : { ...ev, id: numericId }
      records.push(publish({
        event: SSE_TRACE_EVENT_NAME,
        data: payload,
        views: targetViews,
        workspaceId: ev.project_id ?? null,
        tsMs: ev.ts_ms ?? now(),
      }))
    }
    return records
  }

  /** 处理 GET /api/v1/stream：建立 SSE 长连接，按 Last-Event-ID 增量补发缺失帧。 */
  function handleStream(req, res, url, { extraHeaders = {} } = {}) {
    const rawViews = url.searchParams.get('views') ?? url.searchParams.get('topics')
    const views = parseViewFilter(rawViews)
    const workspaceId = (url.searchParams.get('workspace_id') || url.searchParams.get('wid') || '').trim() || null
    const clientId = `sse_${crypto.randomBytes(8).toString('hex')}`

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

    const rawLastId = req.headers['last-event-id'] ?? url.searchParams.get('last_event_id') ?? url.searchParams.get('since_id')
    const parsedLastId = rawLastId !== undefined && rawLastId !== null && String(rawLastId).trim() !== ''
      ? Math.trunc(Number(rawLastId))
      : null
    const lastId = parsedLastId !== null && Number.isFinite(parsedLastId) && parsedLastId >= 0 ? parsedLastId : null
    const oldest = oldestId()

    // 控制帧不带 id 行：告知重连间隔、client_id（动态更新订阅用）与缓冲窗口，不推进客户端游标
    safeWrite(entry, `retry: ${retryMs}\n`)
    safeWrite(entry, formatSseFrame({
      event: 'connected',
      data: {
        stream_id: streamId,
        client_id: clientId,
        views: [...views],
        workspace_id: workspaceId,
        last_id: seq,
        oldest_id: oldest,
        latest_id: seq,
        retry_ms: retryMs,
      },
    }))

    if (lastId !== null) {
      // 缺口超出环形缓冲，或服务端重启后客户端游标超前：显式要求客户端快照重同步
      if ((oldest > 0 && lastId < oldest - 1) || lastId > seq) {
        resyncsSent += 1
        safeWrite(entry, formatSseFrame({
          event: 'resync.required',
          data: { last_id: lastId, oldest_id: oldest, latest_id: seq },
        }))
      }
      // 补发 lastId 之后仍在缓冲内的帧（每帧带真实 id）；补发量计入背压豁免
      for (let i = 0; i < size && !entry.closed; i += 1) {
        const item = ring[(head + i) % capacity]
        if (item.id > lastId && clientMatchesFrame(entry, item.views, item.workspace_id)) {
          entry.replayEndBytes = entry.writtenBytes + Buffer.byteLength(item.frame)
          if (!safeWrite(entry, item.frame)) break
        }
      }
    }

    return clientId
  }

  /** 动态更新已连接 SSE 客户端的订阅视图或工作区过滤条件。 */
  function updateSubscription(clientId, { views = undefined, add = undefined, remove = undefined, workspaceId = undefined } = {}) {
    if (!clientId || typeof clientId !== 'string') {
      fail('DESK_SSE_CLIENT_REQUIRED', '更新 SSE 订阅缺少 client_id')
    }
    const entry = clients.get(clientId)
    if (!entry) {
      fail('DESK_SSE_CLIENT_NOT_FOUND', `找不到活跃 SSE 客户端：${clientId}`, { client_id: clientId })
    }

    if (views !== undefined) {
      entry.views = parseViewFilter(views)
    }
    if (add !== undefined) {
      const toAdd = parseViewFilter(add)
      if (toAdd.has('*')) {
        entry.views = new Set(['*'])
      } else {
        entry.views.delete('*')
        for (const v of toAdd) entry.views.add(v)
      }
    }
    if (remove !== undefined) {
      const toRemove = parseViewFilter(remove)
      for (const v of toRemove) entry.views.delete(v)
    }
    if (workspaceId !== undefined) {
      entry.workspaceId = workspaceId ? String(workspaceId).trim() || null : null
    }

    const snapshot = {
      ok: true,
      client_id: clientId,
      views: [...entry.views],
      workspace_id: entry.workspaceId,
    }
    safeWrite(entry, formatSseFrame({ event: 'subscriptions.updated', data: snapshot }))
    return snapshot
  }

  /** 返回推送中心运行统计（纯内存读取）。 */
  function stats() {
    return {
      active_clients: clients.size,
      buffered_events: size,
      buffer_capacity: capacity,
      oldest_id: oldestId(),
      last_id: seq,
      heartbeat_active: Boolean(heartbeatTimer),
      heartbeat_ms: heartbeatMs,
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
    updateSubscription,
    publish,
    publishTraceEvents,
    stats,
    close,
  }
}
