// 跨设备增量 Delta 同步引擎（向量时钟握手 + gzip 批量推拉，只读事件聚合）
//
// 职责：
//   1. <500B 向量时钟握手（POST /api/v1/sync/handshake）：交换 { origin_host -> max_seq } 算出双方精确缺失区间；
//   2. 增量 Delta 推拉（POST /api/v1/sync/push、GET /api/v1/sync/pull）：支持异步 gzip 批包压缩与解压，
//      通过 hostDb.applyDeltaBatch() 执行单事务幂等 INSERT OR IGNORE，并对真正新入库的事件触发
//      onEventsCommitted(events, { is_replayed: true })，彻底杜绝跨机回放误触发插件副作用；
//   3. 会话软租约（lease_epoch CAS 合并）仅为引擎内部接口：HTTP 契约不暴露租约路由，server.mjs 显式丢弃入站租约。
//
// 不变量：
//   - 远端 Delta 合流严格携带 is_replayed: true；重复事件经 INSERT OR IGNORE 忽略后不重复触发回调；
//   - gzip 解压设有明确字节上限（MAX_DECOMPRESSED_BYTES），防止异常畸形压缩包撑爆堆内存；
//   - 租约接管严格依赖单调 lease_epoch CAS，过期纪元一律拒绝写入并原样返回最新租约状态。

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
export const DEFAULT_LEASE_TTL_MS = 30_000 // 跨设备会话软租约默认 30s（10s 心跳续期）
export const DEFAULT_SYNC_TIMEOUT_MS = 30_000 // 跨机 HTTP 同步单次请求超时（防单飞锁永不释放）
const MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024 // gzip 解压安全封顶 16 MB
const DEFAULT_CONTINUITY_RECENT_EVENTS = 20 // 续传查询附带最近事件条数
const MAX_REPLAY_TRACE_SSE_BATCH = 20 // 单批回放超过此条数不再逐条发 trace_event SSE，避免 13 万条首次同步撑爆 2048 缓冲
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

// 读已落库的租约 JSON 字段：null / 空串按空处理；损坏则抛 DESK_SYNC_CORRUPT_JSON，不伪装成空草稿误导调用方或被下一次写覆盖
function parseStoredJson(raw, field, fallback = null) {
  if (raw === null || raw === undefined || raw === '') return fallback
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch (error) {
    fail('DESK_SYNC_CORRUPT_JSON', `会话租约字段 ${field} 不是合法 JSON：${error.message}`, { field })
  }
}

function serializeJsonText(raw, fallback) {
  if (raw === undefined || raw === null) return fallback
  if (typeof raw === 'string') return raw
  return JSON.stringify(raw)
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

function createFetchSignal(timeoutMs, callerSignal = null) {
  const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.trunc(Number(timeoutMs))
    : DEFAULT_SYNC_TIMEOUT_MS
  const timeoutSignal = AbortSignal.timeout(ms)
  if (callerSignal && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSignal, callerSignal])
  }
  return timeoutSignal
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

export function deltaStateKind(handshake) {
  if (handshake.leases_in_sync === false) return handshake.links_in_sync === false ? true : 'leases'
  return handshake.links_in_sync === false ? 'links' : false
}

// 传输前按未压缩的字节数切包。事件先于租约和引用，单条过大的记录交给 HTTP 层明确报错。
export function * deltaPushPages(payload) {
  const max = 8 * 1024 * 1024
  let page = { peer_host: payload.peer_host, events: [] }
  let bytes = 0
  for (const key of ['events', 'session_leases', 'trace_links']) {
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

/**
 * 创建跨设备 Delta 同步与会话接续引擎。
 * 依赖注入 hostDb、sseHub 与 onEventsCommitted（用于触发 PluginHost event.afterCommit + is_replayed: true）。
 */
export function createSyncDeltaEngine({
  hostDb = undefined,
  sseHub = null,
  onEventsCommitted = null,
  now = () => Date.now(),
} = {}) {
  if (!hostDb || !hostDb.db) {
    fail('DESK_SYNC_HOSTDB_REQUIRED', 'createSyncDeltaEngine 需要有效的 hostDb 实例')
  }

  const localHost = hostDb.hostId
  // 启动前的会话可能已交接。只有本次启动后创建、从未交给同步传输的会话可离线起聊。
  let offeredSeq = hostDb.getOriginWatermarks()[localHost] ?? 0
  const isUnpublished = row => row?.origin_host === localHost && row.origin_seq > offeredSeq

  // 预编译热路径查询：按 (origin_host, origin_seq) 增量拉取缺失事件、按 seq 回读新落库行、查会话详情
  const stmts = {
    pullByHostAfterSeq: hostDb.db.prepare(`
      SELECT * FROM trace_events
      WHERE origin_host = ? AND origin_seq > ?
      ORDER BY origin_seq ASC
      LIMIT ?
    `),
    getEventBySeq: hostDb.db.prepare('SELECT * FROM trace_events WHERE seq = ?'),
    getSessionView: hostDb.db.prepare('SELECT * FROM sessions_view WHERE session_id = ?'),
    recentSessionEvents: hostDb.db.prepare(`
      SELECT * FROM trace_events
      WHERE session_id = ?
      ORDER BY seq DESC
      LIMIT ?
    `),
    sessionEventsAfterSeq: hostDb.db.prepare(`
      SELECT * FROM trace_events
      WHERE session_id = ? AND seq > ?
      ORDER BY seq ASC
      LIMIT ?
    `),
    allSessionLeases: hostDb.db.prepare(`
      SELECT * FROM session_leases
      ORDER BY updated_ms ASC, session_id ASC
    `),
    leaseDigestRows: hostDb.db.prepare(`
      SELECT session_id, active_host, active_product, lease_epoch, lease_expires_ms, head_event_id, checkpoint_event_id,
             draft_json, wip_git_ref, wip_base_commit, read_cursors_json, external_ref_json, updated_ms
      FROM session_leases
      ORDER BY session_id ASC
    `),
    upsertMergedLease: hostDb.db.prepare(`
      INSERT INTO session_leases (
        session_id, active_host, active_product, lease_epoch, lease_expires_ms,
        head_event_id, checkpoint_event_id, draft_json, wip_git_ref, wip_base_commit,
        read_cursors_json, external_ref_json, updated_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        active_host         = excluded.active_host,
        active_product      = excluded.active_product,
        lease_epoch         = excluded.lease_epoch,
        lease_expires_ms    = excluded.lease_expires_ms,
        head_event_id       = excluded.head_event_id,
        checkpoint_event_id = excluded.checkpoint_event_id,
        draft_json          = excluded.draft_json,
        wip_git_ref         = excluded.wip_git_ref,
        wip_base_commit     = excluded.wip_base_commit,
        read_cursors_json   = excluded.read_cursors_json,
        external_ref_json   = excluded.external_ref_json,
        updated_ms          = excluded.updated_ms
      WHERE NOT (session_leases.active_product IS 'desk-chat-turn'
                 AND session_leases.lease_expires_ms > ? AND session_leases.active_host != excluded.active_host)
        AND (excluded.lease_epoch > session_leases.lease_epoch
         OR (excluded.lease_epoch = session_leases.lease_epoch AND excluded.updated_ms > session_leases.updated_ms)
         OR (excluded.lease_epoch = session_leases.lease_epoch AND excluded.updated_ms = session_leases.updated_ms
             AND (excluded.active_host, COALESCE(excluded.active_product, ''), excluded.active_product IS NULL,
                  excluded.lease_expires_ms, COALESCE(excluded.head_event_id, ''), excluded.head_event_id IS NULL,
                  COALESCE(excluded.checkpoint_event_id, ''), excluded.checkpoint_event_id IS NULL, excluded.draft_json,
                  COALESCE(excluded.wip_git_ref, ''), excluded.wip_git_ref IS NULL, COALESCE(excluded.wip_base_commit, ''),
                  excluded.wip_base_commit IS NULL, excluded.read_cursors_json, COALESCE(excluded.external_ref_json, ''),
                  excluded.external_ref_json IS NULL)
               > (session_leases.active_host, COALESCE(session_leases.active_product, ''), session_leases.active_product IS NULL,
                  session_leases.lease_expires_ms, COALESCE(session_leases.head_event_id, ''), session_leases.head_event_id IS NULL,
                  COALESCE(session_leases.checkpoint_event_id, ''), session_leases.checkpoint_event_id IS NULL, session_leases.draft_json,
                  COALESCE(session_leases.wip_git_ref, ''), session_leases.wip_git_ref IS NULL, COALESCE(session_leases.wip_base_commit, ''),
                  session_leases.wip_base_commit IS NULL, session_leases.read_cursors_json, COALESCE(session_leases.external_ref_json, ''),
                  session_leases.external_ref_json IS NULL)))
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

  // 摘要覆盖租约全部状态与内容字段：同版本（epoch + updated_ms）内容不同也必然不同，握手才会触发合流
  function computeLeaseDigest() {
    const rows = stmts.leaseDigestRows.all()
    if (rows.length === 0) return null
    const h = crypto.createHash('sha256')
    for (const r of rows) {
      h.update(JSON.stringify([
        r.session_id, r.active_host, r.active_product, r.lease_epoch, r.lease_expires_ms, r.head_event_id, r.checkpoint_event_id,
        r.draft_json, r.wip_git_ref, r.wip_base_commit, r.read_cursors_json, r.external_ref_json, r.updated_ms,
      ]))
      h.update('\n')
    }
    return h.digest('hex').slice(0, 12)
  }

  function computeLinkDigest() {
    const rows = stmts.linkDigestRows.all()
    if (rows.length === 0) return null
    const h = crypto.createHash('sha256')
    for (const r of rows) h.update(`${r.link_id}|`)
    return h.digest('hex').slice(0, 12)
  }

  function mergeIncomingSessionLeases(remoteLeases) {
    if (!Array.isArray(remoteLeases) || remoteLeases.length === 0) {
      return { merged: 0, ignored: 0 }
    }
    let merged = 0
    let ignored = 0
    const runMerge = () => {
      for (const lease of remoteLeases) {
        if (!lease || typeof lease !== 'object') {
          fail('DESK_SYNC_INVALID_LEASE', 'session_leases 条目必须是对象')
        }
        const sessionId = typeof lease.session_id === 'string' && lease.session_id.trim() ? lease.session_id.trim() : null
        const activeHost = typeof lease.active_host === 'string' && lease.active_host.trim() ? lease.active_host.trim() : null
        const leaseEpoch = Math.trunc(Number(lease.lease_epoch))
        const leaseExpiresMs = Math.trunc(Number(lease.lease_expires_ms))
        const updatedMs = Math.trunc(Number(lease.updated_ms))
        if (!sessionId || !activeHost || !Number.isFinite(leaseEpoch) || leaseEpoch < 1 || !Number.isFinite(leaseExpiresMs) || !Number.isFinite(updatedMs)) {
          fail('DESK_SYNC_INVALID_LEASE', 'session_leases 条目缺少必需字段或 lease_epoch 非法')
        }
        const res = stmts.upsertMergedLease.run(
          sessionId,
          activeHost,
          lease.active_product ?? null,
          leaseEpoch,
          leaseExpiresMs,
          lease.head_event_id ?? null,
          lease.checkpoint_event_id ?? null,
          serializeJsonText(lease.draft_json ?? lease.draft, '{}'),
          lease.wip_git_ref ?? null,
          lease.wip_base_commit ?? null,
          serializeJsonText(lease.read_cursors_json ?? lease.read_cursors, '{}'),
          serializeJsonText(lease.external_ref_json ?? lease.external_ref, null),
          updatedMs, now(),
        )
        if (res.changes === 1) merged += 1
        else ignored += 1
      }
    }
    hostDb.withTransaction(runMerge)
    return { merged, ignored }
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

  /** 构建紧凑的 <500B 握手载荷（仅包含 host、非零向量时钟水位及租约/关联边摘要）。 */
  function buildHandshakePayload() {
    const leaseDigest = computeLeaseDigest()
    const linkDigest = computeLinkDigest()
    return {
      host: localHost,
      cursors: getEffectiveWatermarks(),
      ...(leaseDigest ? { lease_digest: leaseDigest } : {}),
      ...(linkDigest ? { link_digest: linkDigest } : {}),
    }
  }

  /** 处理对端向量时钟握手，返回双方缺失区间与当前本地水位。 */
  function handshake({
    peerHost = null,
    host = null,
    cursors = {},
    watermarks = null,
    leaseDigest = null,
    linkDigest = null,
  } = {}) {
    const peer = peerHost ?? host ?? null
    const localCursors = getEffectiveWatermarks()
    const peerCursors = normalizeWatermarks(watermarks ?? cursors)
    const diff = computeVectorClockDiff(localCursors, peerCursors)
    const localLeaseDigest = computeLeaseDigest()
    const localLinkDigest = computeLinkDigest()
    const peerLease = typeof leaseDigest === 'string' && leaseDigest ? leaseDigest : null
    const peerLink = typeof linkDigest === 'string' && linkDigest ? linkDigest : null
    const leasesInSync = localLeaseDigest === peerLease
    const linksInSync = localLinkDigest === peerLink
    return {
      ok: true,
      host: localHost,
      peer_host: peer,
      cursors: diff.local_cursors,
      missing_on_peer: diff.missing_on_peer,
      missing_on_local: diff.missing_on_local,
      lease_digest: localLeaseDigest,
      link_digest: localLinkDigest,
      leases_in_sync: leasesInSync,
      links_in_sync: linksInSync,
      in_sync: diff.in_sync && leasesInSync && linksInSync,
    }
  }

  /**
   * 按对端向量时钟查询本地领先的增量 Delta 事件批次（支持按单 origin_host 或整张水位表拉取）。
   * @param {{ cursors?: Record<string, number>, originHost?: string | null, afterSeq?: number | null, limit?: number, includeState?: boolean | 'links' | 'leases' }} [opts]
   */
  function pullDelta({
    cursors = {},
    originHost = null,
    afterSeq = null,
    limit = DEFAULT_PULL_LIMIT,
    includeState = true,
  } = {}) {
    const pageLimit = Math.min(MAX_PULL_LIMIT, Math.max(1, Math.trunc(Number(limit) || DEFAULT_PULL_LIMIT)))
    const localWatermarks = hostDb.getOriginWatermarks()
    const peerCursors = normalizeWatermarks(cursors)
    const targets = []

    if (originHost) {
      const floor = Math.max(0, Math.trunc(Number(afterSeq) || 0))
      const localMax = localWatermarks[originHost] ?? 0
      if (localMax > floor) targets.push([originHost, floor])
    } else {
      for (const [hostKey, localMax] of Object.entries(localWatermarks)) {
        const peerSeq = peerCursors[hostKey] ?? 0
        if (localMax > peerSeq) targets.push([hostKey, peerSeq])
      }
      targets.sort((a, b) => a[0].localeCompare(b[0]))
    }

    const collected = []
    let hasMore = false

    for (const [hostKey, floorSeq] of targets) {
      const remaining = pageLimit - collected.length
      if (remaining <= 0) {
        hasMore = true
        break
      }
      const rows = stmts.pullByHostAfterSeq.all(hostKey, floorSeq, remaining + 1)
      if (rows.length > remaining) {
        hasMore = true
        for (let i = 0; i < remaining; i += 1) collected.push({ ...rows[i] })
        break
      }
      for (const row of rows) collected.push({ ...row })
    }

    collected.sort((a, b) => {
      if (a.lamport_ts !== b.lamport_ts) return a.lamport_ts - b.lamport_ts
      if (a.origin_host !== b.origin_host) return a.origin_host.localeCompare(b.origin_host)
      return a.origin_seq - b.origin_seq
    })

    offeredSeq = Math.max(offeredSeq, maxWatermarksFromEvents(collected)[localHost] ?? 0)
    const sessionLeases = includeState && includeState !== 'links' ? stmts.allSessionLeases.all().map(row => ({ ...row })) : []
    const traceLinks = includeState && includeState !== 'leases' ? stmts.allTraceLinks.all().map(row => ({ ...row })) : []

    // Both sync/pull and outbound push pages consume this copy, including gzip transport.
    return redactEgressJson({
      ok: true,
      host: localHost,
      events: collected,
      session_leases: sessionLeases,
      trace_links: traceLinks,
      count: collected.length,
      has_more: hasMore,
      watermarks: getEffectiveWatermarks(),
    }).value
  }

  /** 幂等合流远端 Delta 批包：事件、租约（按 lease_epoch 合并）与关联边（按 link_id 幂等写入）。 */
  async function applyIncomingDelta(remoteEvents, {
    peerHost = null,
    sessionLeases = [],
    traceLinks = [],
  } = {}) {
    if (!Array.isArray(remoteEvents)) {
      fail('DESK_SYNC_INVALID_EVENTS', 'Delta push 载荷缺少 events 数组')
    }
    // 事件、租约、关联边同一事务（内层各自走 SAVEPOINT）：任一段失败整批回滚，不留半包
    const { result, leaseRes, linkRes } = hostDb.withTransaction(() => {
      const deltaRes = hostDb.applyDeltaBatch(remoteEvents)
      const leaseMerge = mergeIncomingSessionLeases(sessionLeases)
      const linkInsert = Array.isArray(traceLinks) && traceLinks.length > 0
        ? hostDb.insertTraceLinks(traceLinks)
        : { inserted: 0, ignored: 0 }
      advanceProcessedWatermarks(remoteEvents)
      return { result: deltaRes, leaseRes: leaseMerge, linkRes: linkInsert }
    })

    const effectiveWatermarks = getEffectiveWatermarks()

    const committedEvents = []
    for (const seq of result.insertedSeqs) {
      const row = stmts.getEventBySeq.get(seq)
      if (row) committedEvents.push({ ...row })
    }

    if (committedEvents.length > 0 || leaseRes.merged > 0 || linkRes.inserted > 0) {
      if (sseHub) {
        // 小批实时增量逐条推送；大批量初次同步/追赶只发轻量汇总信号，避免撑爆 2048 补发缓冲
        if (committedEvents.length > 0 && committedEvents.length <= MAX_REPLAY_TRACE_SSE_BATCH) {
          sseHub.publishTraceEvents(committedEvents, { isReplayed: true })
        }
        if (committedEvents.length > 0 || leaseRes.merged > 0) {
          sseHub.publish({
            event: 'sessions.updated',
            views: ['sessions', 'events', 'chat'],
            data: {
              source: 'sync-delta',
              peer_host: peerHost,
              inserted: result.inserted,
              leases_merged: leaseRes.merged,
            },
          })
        }
        sseHub.publish({
          event: 'sync.delta.applied',
          view: 'sync',
          data: {
            peer_host: peerHost,
            inserted: result.inserted,
            ignored: result.ignored,
            leases_merged: leaseRes.merged,
            links_inserted: linkRes.inserted,
            watermarks: effectiveWatermarks,
            is_replayed: true,
          },
        })
      }
      if (committedEvents.length > 0 && typeof onEventsCommitted === 'function') {
        await onEventsCommitted(committedEvents, { is_replayed: true, peer_host: peerHost })
      }
    }

    return {
      ok: true,
      host: localHost,
      peer_host: peerHost,
      inserted: result.inserted,
      ignored: result.ignored,
      inserted_seqs: result.insertedSeqs,
      leases_merged: leaseRes.merged,
      leases_ignored: leaseRes.ignored,
      links_inserted: linkRes.inserted,
      links_ignored: linkRes.ignored,
      lease_digest: computeLeaseDigest(),
      link_digest: computeLinkDigest(),
      watermarks: effectiveWatermarks,
      is_replayed: true,
    }
  }

  /** 主动与另一台 Yunna 节点执行完整双向增量同步：握手 (<500B) → gzip 拉取 → gzip 推送。 */
  async function syncWithPeer(peerBaseUrl, {
    headers = {},
    compress = true,
    limit = DEFAULT_PULL_LIMIT,
    timeoutMs = DEFAULT_SYNC_TIMEOUT_MS,
    signal = null,
    fetchImpl = fetch,
  } = {}) {
    const base = String(peerBaseUrl || '').replace(/\/$/, '')
    if (!base) fail('DESK_SYNC_PEER_REQUIRED', 'syncWithPeer 缺少 peerBaseUrl')

    // 1. 交换紧凑向量时钟（<500B）
    const handshakePayload = buildHandshakePayload()
    const handshakeBody = JSON.stringify(redactEgressJson(handshakePayload).value)
    const handshakeBytes = Buffer.byteLength(handshakeBody, 'utf8')
    const hsRes = await fetchImpl(`${base}/api/v1/sync/handshake`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: handshakeBody,
      signal: createFetchSignal(timeoutMs, signal),
    })
    if (!hsRes.ok) {
      fail('DESK_SYNC_HANDSHAKE_FAILED', `对端握手失败：HTTP ${hsRes.status}`)
    }
    /** @type {Record<string, any>} */
    const hsData = /** @type {Record<string, any>} */ (await hsRes.json())
    const peerHost = hsData.host ?? null

    // P0-1 身份与通用名护栏：拒绝同名、未迁移通用名（如 Mac.lan）或对端本机水位超前导致的静默分叉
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
    let pulledLeasesMerged = 0
    let pulledLinksInserted = 0
    let pushedInserted = 0
    let pushedIgnored = 0
    let pushedLeasesMerged = 0
    let pushedLinksInserted = 0
    let pullPages = 0
    let pushPages = 0
    let pullIncomplete = false
    let pushIncomplete = false
    let latestPeerWatermarks = { ...peerCursorsFromHs }

    // 2. 循环拉取本机缺失区间（含首包 session_leases 与 trace_links），直至 has_more=false 或水位不前进熔断
    // 只变租约时避免每一轮都重传全部关联边，旧节点忽略选择器时仍可按原协议合流。
    const stateKind = deltaStateKind(hsData)
    const needPull = (hsData.missing_on_peer && Object.keys(hsData.missing_on_peer).length > 0)
      || stateKind
    if (needPull) {
      let hasMore = true
      let pullCursorMap = getEffectiveWatermarks()
      while (hasMore) {
        const beforeWm = { ...pullCursorMap }
        const stateQuery = pullPages > 0 || !stateKind ? '&include_state=0'
          : stateKind === true ? '' : `&include_state=${stateKind}`
        const pullUrl = `${base}/api/v1/sync/pull?cursors=${encodeURIComponent(JSON.stringify(beforeWm))}&limit=${limit}${stateQuery}`
        const pullRes = await fetchImpl(pullUrl, {
          method: 'GET',
          headers: {
            ...(compress ? { 'accept-encoding': 'gzip' } : {}),
            ...headers,
          },
          signal: createFetchSignal(timeoutMs, signal),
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
          sessionLeases: pullPayload.session_leases || [],
          traceLinks: pullPayload.trace_links || [],
        })
        pulledInserted += applied.inserted
        pulledIgnored += applied.ignored
        pulledLeasesMerged += applied.leases_merged
        pulledLinksInserted += applied.links_inserted
        pullPages += 1
        if (pullPayload.watermarks && typeof pullPayload.watermarks === 'object') {
          latestPeerWatermarks = mergeWatermarks(latestPeerWatermarks, pullPayload.watermarks)
        }
        // P0-2：即使整页因 event_id 重复被忽略，也按本页实际收到的最大 origin_seq 推进游标，避免死循环卡死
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
    const needPush = (hsData.missing_on_local && Object.keys(hsData.missing_on_local).length > 0)
      || stateKind
    if (needPush) {
      let hasMore = true
      while (hasMore) {
        const beforePeerWm = { ...peerCursors }
        const includeState = pushPages === 0 ? (stateKind || false) : false
        const delta = pullDelta({ cursors: beforePeerWm, limit, includeState })
        const hasState = includeState && (delta.session_leases.length > 0 || delta.trace_links.length > 0)
        if (delta.events.length === 0 && !hasState) break
        const pushPayload = {
          peer_host: localHost,
          events: delta.events,
          ...(includeState ? { session_leases: delta.session_leases, trace_links: delta.trace_links } : {}),
        }
        for (const page of deltaPushPages(pushPayload)) {
          const body = compress ? await gzipJson(page) : JSON.stringify(page)
          const pushRes = await fetchImpl(`${base}/api/v1/sync/push`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(compress ? { 'content-encoding': 'gzip' } : {}),
              ...headers,
            },
            body,
            signal: createFetchSignal(timeoutMs, signal),
          })
          if (!pushRes.ok) {
            fail('DESK_SYNC_PUSH_FAILED', `推送 Delta 到对端失败：HTTP ${pushRes.status}`)
          }
          /** @type {Record<string, any>} */
          const pushData = /** @type {Record<string, any>} */ (await pushRes.json())
          pushedInserted += pushData.inserted ?? 0
          pushedIgnored += pushData.ignored ?? 0
          pushedLeasesMerged += pushData.leases_merged ?? 0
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
      pulled_leases_merged: pulledLeasesMerged,
      pulled_links_inserted: pulledLinksInserted,
      pushed_inserted: pushedInserted,
      pushed_ignored: pushedIgnored,
      pushed_leases_merged: pushedLeasesMerged,
      pushed_links_inserted: pushedLinksInserted,
      pull_pages: pullPages,
      push_pages: pushPages,
      local_watermarks: getEffectiveWatermarks(),
      peer_watermarks: peerCursors,
    }
  }

  return {
    buildHandshakePayload,
    isUnpublished,
    getEffectiveWatermarks,
    handshake,
    pullDelta,
    applyIncomingDelta,
    syncWithPeer,
  }
}
