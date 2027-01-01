// 跨设备增量 Delta 同步引擎（向量时钟握手 + gzip 批量推拉，只读事件聚合）
//
// 职责：
//   1. <500B 向量时钟握手（POST /api/v1/sync/handshake）：交换 { origin_host -> max_seq } 算出双方精确缺失区间；
//   2. 增量 Delta 推拉（POST /api/v1/sync/push、GET /api/v1/sync/pull）：支持异步 gzip 批包压缩与解压，
//      通过 hostDb.applyDeltaBatch() 执行单事务幂等 INSERT OR IGNORE，有新事件入库才触发 onEventsCommitted()；
//   3. 只同步事件与关联边；旧库里的会话租约不外传、不接收。
//
// 不变量：gzip 解压设有明确字节上限（MAX_DECOMPRESSED_BYTES），防止异常畸形压缩包撑爆堆内存。

import crypto from 'node:crypto'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { isGenericHostId } from './core-db/host-identity.mjs'
import { fail } from './lib/errors.mjs'
import { redactEgressJson } from './lib/egress-redact.mjs'

const gzipAsync = promisify(zlib.gzip)
const gunzipAsync = promisify(zlib.gunzip)

export const DEFAULT_PULL_LIMIT = 500 // 单次 Delta 拉取默认批大小
export const MAX_PULL_LIMIT = 2_000 // 单次 Delta 拉取上限，保持单包低延迟
export const DEFAULT_SYNC_TIMEOUT_MS = 30_000 // 跨机 HTTP 同步单次请求超时（防单飞锁永不释放）
const MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024 // gzip 解压安全封顶 16 MB
const SYNC_KV_PLUGIN_ID = '_system.sync'
const SYNC_KV_PROCESSED_WM_KEY = 'processed_watermarks'

function normalizeWatermarks(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [host, seq] of Object.entries(raw)) {
    const key = String(host ?? '').trim()
    if (!key) continue
    const n = Math.trunc(Number(seq))
    if (!Number.isFinite(n) || n < 0) {
      fail('DESK_SYNC_INVALID_CURSOR', `无效的向量时钟水位：${key}=${seq}`)
    }
    out[key] = n
  }
  return out
}

function didWatermarksAdvance(before = {}, after = {}) {
  for (const [host, seq] of Object.entries(after || {})) {
    if (Number(seq) > Number(before?.[host] ?? 0)) return true
  }
  return false
}

function mergeWatermarks(...maps) {
  const out = {}
  for (const m of maps) {
    if (!m || typeof m !== 'object') continue
    for (const [host, rawSeq] of Object.entries(m)) {
      const key = String(host ?? '').trim()
      const seq = Math.trunc(Number(rawSeq))
      if (!key || !Number.isFinite(seq) || seq <= 0) continue
      if (seq > (out[key] ?? 0)) out[key] = seq
    }
  }
  return out
}

function maxWatermarksFromEvents(events, { excludeHost = null } = {}) {
  const out = {}
  if (!Array.isArray(events)) return out
  for (const ev of events) {
    const host = typeof ev?.origin_host === 'string' ? ev.origin_host.trim() : ''
    const seq = Math.trunc(Number(ev?.origin_seq))
    if (!host || (excludeHost && host === excludeHost) || !Number.isFinite(seq) || seq <= 0) continue
    if (seq > (out[host] ?? 0)) out[host] = seq
  }
  return out
}

/** 比对本地与对端向量时钟，算出双方各自缺失的 (origin_host, [from_seq, to_seq]) 区间。纯函数。 */
export function computeVectorClockDiff(localCursors = {}, peerCursors = {}) {
  const local = normalizeWatermarks(localCursors)
  const peer = normalizeWatermarks(peerCursors)
  const allHosts = new Set([...Object.keys(local), ...Object.keys(peer)])

  const missingOnPeer = {}
  const missingOnLocal = {}

  for (const host of allHosts) {
    const localSeq = local[host] ?? 0
    const peerSeq = peer[host] ?? 0
    if (localSeq > peerSeq) {
      missingOnPeer[host] = { from_seq: peerSeq + 1, to_seq: localSeq }
    } else if (peerSeq > localSeq) {
      missingOnLocal[host] = { from_seq: localSeq + 1, to_seq: peerSeq }
    }
  }

  const inSync = Object.keys(missingOnPeer).length === 0 && Object.keys(missingOnLocal).length === 0
  return {
    local_cursors: local,
    peer_cursors: peer,
    missing_on_peer: missingOnPeer,
    missing_on_local: missingOnLocal,
    in_sync: inSync,
  }
}

// 传输前按未压缩的字节数切包。事件先于关联边，单条过大的记录交给 HTTP 层明确报错。
export function * deltaPushPages(payload) {
  const max = 8 * 1024 * 1024
  let page = { peer_host: payload.peer_host, events: [] }
  let bytes = 0
  for (const key of ['events', 'trace_links']) {
    for (const row of payload[key] ?? []) {
      const size = Buffer.byteLength(JSON.stringify(row)) + 1
      if (bytes && bytes + size > max) {
        yield page
        page = { peer_host: payload.peer_host, events: [] }
        bytes = 0
      }
      ;(page[key] ??= []).push(row)
      bytes += size
    }
  }
  if (bytes) yield page
}

/** 异步 gzip 压缩 JSON 对象为 Buffer。 */
export async function gzipJson(payload) {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8')
  return gzipAsync(raw)
}

/** 异步解压请求体（支持 gzip 或纯 JSON UTF-8），并解析为对象。 */
export async function decodeSyncBody(rawBuffer, contentEncoding = '') {
  const enc = String(contentEncoding ?? '').trim().toLowerCase()
  let buf = rawBuffer
  if (enc === 'gzip' || enc === 'x-gzip') {
    try {
      buf = await gunzipAsync(rawBuffer, { maxOutputLength: MAX_DECOMPRESSED_BYTES })
    } catch (error) {
      fail('DESK_SYNC_GZIP_INVALID', `gzip Delta 包解压失败：${error.message}`, { cause: error })
    }
  }
  const text = buf.toString('utf8').trim()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch (error) {
    fail('DESK_SYNC_INVALID_JSON', `同步请求体不是合法 JSON：${error.message}`, { cause: error })
  }
}

/** 创建跨设备 Delta 同步引擎。onEventsCommitted() 在合流进新事件后调用（推 SSE）。 */
export function createSyncDeltaEngine({
  hostDb = undefined,
  onEventsCommitted = null,
} = {}) {
  if (!hostDb || !hostDb.db) {
    fail('DESK_SYNC_HOSTDB_REQUIRED', 'createSyncDeltaEngine 需要有效的 hostDb 实例')
  }

  const localHost = hostDb.hostId

  const stmts = {
    pullByHostAfterSeq: hostDb.db.prepare(`
      SELECT * FROM trace_events
      WHERE origin_host = ? AND origin_seq > ?
      ORDER BY origin_seq ASC
      LIMIT ?
    `),
    allTraceLinks: hostDb.db.prepare(`
      SELECT * FROM trace_links
      ORDER BY created_ms ASC, link_id ASC
    `),
    linkDigestRows: hostDb.db.prepare(`
      SELECT link_id FROM trace_links
      ORDER BY link_id ASC
    `),
  }

  function computeLinkDigest() {
    const rows = stmts.linkDigestRows.all()
    if (rows.length === 0) return null
    const h = crypto.createHash('sha256')
    for (const r of rows) h.update(`${r.link_id}|`)
    return h.digest('hex').slice(0, 12)
  }

  function readProcessedWatermarks() {
    if (typeof hostDb.pluginKvGet !== 'function') return {}
    const raw = hostDb.pluginKvGet(SYNC_KV_PLUGIN_ID, SYNC_KV_PROCESSED_WM_KEY)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    return mergeWatermarks(raw)
  }

  /** 本机有效水位 = trace_events MAX(origin_seq) 与已去重处理的远端水位取较大值（本机自身只信真实 MAX）。 */
  function getEffectiveWatermarks() {
    const dbWm = hostDb.getOriginWatermarks()
    const processed = readProcessedWatermarks()
    const merged = { ...dbWm }
    for (const [host, seq] of Object.entries(processed)) {
      if (host === localHost) continue
      if (seq > (merged[host] ?? 0)) merged[host] = seq
    }
    return merged
  }

  function advanceProcessedWatermarks(events) {
    if (typeof hostDb.pluginKvSet !== 'function') return false
    const seen = maxWatermarksFromEvents(events, { excludeHost: localHost })
    if (Object.keys(seen).length === 0) return false
    const prev = readProcessedWatermarks()
    let changed = false
    const next = { ...prev }
    for (const [host, seq] of Object.entries(seen)) {
      if (seq > (next[host] ?? 0)) {
        next[host] = seq
        changed = true
      }
    }
    if (changed) {
      hostDb.pluginKvSet(SYNC_KV_PLUGIN_ID, SYNC_KV_PROCESSED_WM_KEY, next)
    }
    return changed
  }

  /** 构建紧凑的 <500B 握手载荷（host、非零向量时钟水位、关联边摘要）。 */
  function buildHandshakePayload() {
    return { host: localHost, cursors: getEffectiveWatermarks(), link_digest: computeLinkDigest() }
  }

  /** 处理对端向量时钟握手，返回双方缺失区间与当前本地水位。 */
  function handshake({ peerHost = null, host = null, cursors = {}, watermarks = null, link_digest = null } = {}) {
    const diff = computeVectorClockDiff(getEffectiveWatermarks(), watermarks ?? cursors)
    const localLinkDigest = computeLinkDigest()
    const linksInSync = localLinkDigest === (link_digest || null)
    return {
      ok: true,
      host: localHost,
      peer_host: peerHost ?? host ?? null,
      cursors: diff.local_cursors,
      missing_on_peer: diff.missing_on_peer,
      missing_on_local: diff.missing_on_local,
      link_digest: localLinkDigest,
      links_in_sync: linksInSync,
      in_sync: diff.in_sync && linksInSync,
    }
  }

  /**
   * 按对端向量时钟查询本地领先的增量 Delta 事件批次。
   * @param {{ cursors?: Record<string, number>, limit?: number, includeLinks?: boolean }} [opts]
   */
  function pullDelta({ cursors = {}, limit = DEFAULT_PULL_LIMIT, includeLinks = true } = {}) {
    const pageLimit = Math.min(MAX_PULL_LIMIT, Math.max(1, Math.trunc(Number(limit) || DEFAULT_PULL_LIMIT)))
    const localWatermarks = hostDb.getOriginWatermarks()
    const peerCursors = normalizeWatermarks(cursors)
    const targets = []
    for (const [hostKey, localMax] of Object.entries(localWatermarks)) {
      const peerSeq = peerCursors[hostKey] ?? 0
      if (localMax > peerSeq) targets.push([hostKey, peerSeq])
    }
    targets.sort((a, b) => a[0].localeCompare(b[0]))

    const collected = []
    let hasMore = false

    for (const [hostKey, floorSeq] of targets) {
      const remaining = pageLimit - collected.length
      if (remaining <= 0) {
        hasMore = true
        break
      }
      const rows = stmts.pullByHostAfterSeq.all(hostKey, floorSeq, remaining + 1)
      const hydrate = typeof hostDb.hydrateEventStrict === 'function'
        ? row => hostDb.hydrateEventStrict(row)
        : (typeof hostDb.hydrateEvent === 'function' ? row => hostDb.hydrateEvent(row) : row => ({ ...row }))
      if (rows.length > remaining) {
        hasMore = true
        for (let i = 0; i < remaining; i += 1) collected.push(hydrate(rows[i]))
        break
      }
      for (const row of rows) collected.push(hydrate(row))
    }

    collected.sort((a, b) => {
      if (a.lamport_ts !== b.lamport_ts) return a.lamport_ts - b.lamport_ts
      if (a.origin_host !== b.origin_host) return a.origin_host.localeCompare(b.origin_host)
      return a.origin_seq - b.origin_seq
    })

    // Both sync/pull and outbound push pages consume this copy, including gzip transport.
    return redactEgressJson({
      ok: true,
      host: localHost,
      events: collected,
      trace_links: includeLinks ? stmts.allTraceLinks.all().map(row => ({ ...row })) : [],
      count: collected.length,
      has_more: hasMore,
      watermarks: getEffectiveWatermarks(),
    }).value
  }

  /** 幂等合流远端 Delta 批包：事件与关联边（按 link_id 幂等写入）。 */
  async function applyIncomingDelta(remoteEvents, { peerHost = null, traceLinks = [] } = {}) {
    if (!Array.isArray(remoteEvents)) {
      fail('DESK_SYNC_INVALID_EVENTS', 'Delta push 载荷缺少 events 数组')
    }
    // 事件、关联边同一事务（内层各自走 SAVEPOINT）：任一段失败整批回滚，不留半包
    const { result, linkRes } = hostDb.withTransaction(() => {
      const deltaRes = hostDb.applyDeltaBatch(remoteEvents)
      const linkInsert = Array.isArray(traceLinks) && traceLinks.length > 0
        ? hostDb.insertTraceLinks(traceLinks)
        : { inserted: 0, ignored: 0 }
      advanceProcessedWatermarks(remoteEvents)
      return { result: deltaRes, linkRes: linkInsert }
    })

    if (result.inserted > 0) onEventsCommitted?.()

    return {
      ok: true,
      host: localHost,
      peer_host: peerHost,
      inserted: result.inserted,
      ignored: result.ignored,
      links_inserted: linkRes.inserted,
      links_ignored: linkRes.ignored,
      link_digest: computeLinkDigest(),
      watermarks: getEffectiveWatermarks(),
      is_replayed: true,
    }
  }

  /** 主动与另一台 Yunna 节点执行完整双向增量同步：握手 (<500B) → gzip 拉取 → gzip 推送。 */
  async function syncWithPeer(peerBaseUrl, {
    headers = {},
  } = {}) {
    const base = String(peerBaseUrl || '').replace(/\/$/, '')
    if (!base) fail('DESK_SYNC_PEER_REQUIRED', 'syncWithPeer 缺少 peerBaseUrl')

    // 1. 交换紧凑向量时钟（<500B）
    const handshakePayload = buildHandshakePayload()
    const handshakeBody = JSON.stringify(redactEgressJson(handshakePayload).value)
    const handshakeBytes = Buffer.byteLength(handshakeBody, 'utf8')
    const hsRes = await fetch(`${base}/api/v1/sync/handshake`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: handshakeBody,
      signal: AbortSignal.timeout(DEFAULT_SYNC_TIMEOUT_MS),
    })
    if (!hsRes.ok) {
      fail('DESK_SYNC_HANDSHAKE_FAILED', `对端握手失败：HTTP ${hsRes.status}`)
    }
    /** @type {Record<string, any>} */
    const hsData = /** @type {Record<string, any>} */ (await hsRes.json())
    const peerHost = hsData.host ?? null

    // 身份与通用名护栏：拒绝同名、未迁移通用名（如 Mac.lan）或对端本机水位超前导致的静默分叉
    if (peerHost && peerHost === localHost) {
      fail('DESK_SYNC_IDENTITY_COLLISION', `对端设备名与本机相同（${localHost}），拒绝同步以防撞主键`)
    }
    const localDbWm = hostDb.getOriginWatermarks()
    const peerCursorsFromHs = hsData.cursors && typeof hsData.cursors === 'object' ? hsData.cursors : {}
    const genericHosts = [
      ...(isGenericHostId(localHost) ? [localHost] : []),
      ...(peerHost && isGenericHostId(peerHost) ? [peerHost] : []),
      ...Object.keys(localDbWm).filter(isGenericHostId),
      ...Object.keys(peerCursorsFromHs).filter(isGenericHostId),
    ]
    if (genericHosts.length > 0) {
      const unique = [...new Set(genericHosts)].join(', ')
      fail('DESK_SYNC_GENERIC_HOST_UNMIGRATED', `检测到未迁移的通用设备名（${unique}），请先完成设备名迁移再同步`)
    }
    const peerClaimedLocalSeq = Number(peerCursorsFromHs[localHost] ?? 0)
    const localOwnMaxSeq = Number(localDbWm[localHost] ?? 0)
    if (peerClaimedLocalSeq > localOwnMaxSeq) {
      fail(
        'DESK_SYNC_IDENTITY_DIVERGED',
        `对端持有更高的本机水位（${localHost}: 对端 ${peerClaimedLocalSeq} > 本机 ${localOwnMaxSeq}），疑似空库重名或身份冲突，拒绝同步`,
      )
    }

    let pulledInserted = 0
    let pulledIgnored = 0
    let pulledLinksInserted = 0
    let pushedInserted = 0
    let pushedIgnored = 0
    let pushedLinksInserted = 0
    let pullPages = 0
    let pushPages = 0
    let pullIncomplete = false
    let pushIncomplete = false
    let latestPeerWatermarks = { ...peerCursorsFromHs }

    // 2. 循环拉取本机缺失区间（首包可带 trace_links），直至 has_more=false 或水位不前进熔断
    // 摘要由发起方自己比：旧版对端读不到握手里的摘要，永远回报「关联边不同步」，会让空闲轮次也全量拉推一遍
    const peerLinkDigest = hsData.link_digest ?? null
    const pullLinks = peerLinkDigest !== handshakePayload.link_digest
    const needPull = (hsData.missing_on_peer && Object.keys(hsData.missing_on_peer).length > 0)
      || pullLinks
    if (needPull) {
      let hasMore = true
      let pullCursorMap = getEffectiveWatermarks()
      while (hasMore) {
        const beforeWm = { ...pullCursorMap }
        const stateQuery = `&include_state=${pullPages === 0 && pullLinks ? 'links' : '0'}`
        const pullUrl = `${base}/api/v1/sync/pull?cursors=${encodeURIComponent(JSON.stringify(beforeWm))}&limit=${DEFAULT_PULL_LIMIT}${stateQuery}`
        const pullRes = await fetch(pullUrl, {
          method: 'GET',
          headers: {
            'accept-encoding': 'gzip',
            ...headers,
          },
          signal: AbortSignal.timeout(DEFAULT_SYNC_TIMEOUT_MS),
        })
        if (!pullRes.ok) {
          fail('DESK_SYNC_PULL_FAILED', `拉取远端 Delta 失败：HTTP ${pullRes.status}`)
        }
        const rawBuf = Buffer.from(await pullRes.arrayBuffer())
        // Node fetch 可能已自动解压 gzip；按魔数 0x1f 0x8b 精确判别是否仍为原始 gzip 字节流
        const isGzipMagic = rawBuf.length >= 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b
        const pullPayload = await decodeSyncBody(rawBuf, isGzipMagic ? 'gzip' : '')
        const incomingEvents = Array.isArray(pullPayload.events) ? pullPayload.events : []
        const applied = await applyIncomingDelta(incomingEvents, {
          peerHost,
          traceLinks: pullPayload.trace_links || [],
        })
        pulledInserted += applied.inserted
        pulledIgnored += applied.ignored
        pulledLinksInserted += applied.links_inserted
        pullPages += 1
        if (pullPayload.watermarks && typeof pullPayload.watermarks === 'object') {
          latestPeerWatermarks = mergeWatermarks(latestPeerWatermarks, pullPayload.watermarks)
        }
        // 即使整页因 event_id 重复被忽略，也按本页实际收到的最大 origin_seq 推进游标，避免死循环卡死
        pullCursorMap = mergeWatermarks(
          beforeWm,
          applied.watermarks,
          maxWatermarksFromEvents(incomingEvents, { excludeHost: localHost }),
        )
        hasMore = Boolean(pullPayload.has_more)
        if (hasMore && !didWatermarksAdvance(beforeWm, pullCursorMap)) {
          pullIncomplete = true
          break
        }
      }
    }

    // 3. 循环推送本机领先区间（基于拉取后最新对端水位，避免把刚拉回的事件推回对端）
    let peerCursors = { ...latestPeerWatermarks }
    const pushLinks = pullLinks && computeLinkDigest() !== peerLinkDigest
    const needPush = (hsData.missing_on_local && Object.keys(hsData.missing_on_local).length > 0)
      || pushLinks
    if (needPush) {
      let hasMore = true
      while (hasMore) {
        const beforePeerWm = { ...peerCursors }
        const delta = pullDelta({ cursors: beforePeerWm, includeLinks: pushPages === 0 && pushLinks })
        if (delta.events.length === 0 && delta.trace_links.length === 0) break
        for (const page of deltaPushPages({ peer_host: localHost, events: delta.events, trace_links: delta.trace_links })) {
          const pushRes = await fetch(`${base}/api/v1/sync/push`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-encoding': 'gzip',
              ...headers,
            },
            body: await gzipJson(page),
            signal: AbortSignal.timeout(DEFAULT_SYNC_TIMEOUT_MS),
          })
          if (!pushRes.ok) {
            fail('DESK_SYNC_PUSH_FAILED', `推送 Delta 到对端失败：HTTP ${pushRes.status}`)
          }
          /** @type {Record<string, any>} */
          const pushData = /** @type {Record<string, any>} */ (await pushRes.json())
          pushedInserted += pushData.inserted ?? 0
          pushedIgnored += pushData.ignored ?? 0
          pushedLinksInserted += pushData.links_inserted ?? 0
          peerCursors = mergeWatermarks(
            peerCursors,
            pushData.watermarks && typeof pushData.watermarks === 'object' ? pushData.watermarks : null,
            maxWatermarksFromEvents(page.events),
          )
          pushPages += 1
        }
        hasMore = Boolean(delta.has_more)
        if (hasMore && !didWatermarksAdvance(beforePeerWm, peerCursors)) {
          pushIncomplete = true
          break
        }
      }
    }

    const complete = !pullIncomplete && !pushIncomplete
    return {
      ok: complete,
      incomplete: !complete,
      peer_host: peerHost,
      handshake_bytes: handshakeBytes,
      pulled_inserted: pulledInserted,
      pulled_ignored: pulledIgnored,
      pulled_links_inserted: pulledLinksInserted,
      pushed_inserted: pushedInserted,
      pushed_ignored: pushedIgnored,
      pushed_links_inserted: pushedLinksInserted,
      pull_pages: pullPages,
      push_pages: pushPages,
      local_watermarks: getEffectiveWatermarks(),
      peer_watermarks: peerCursors,
    }
  }

  return {
    buildHandshakePayload,
    getEffectiveWatermarks,
    handshake,
    pullDelta,
    applyIncomingDelta,
    syncWithPeer,
  }
}
