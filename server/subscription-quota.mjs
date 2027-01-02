import { SSE_QUOTA_UPDATED_EVENT_NAME } from './contracts/api-contract.mjs'
import { QUOTA_ERROR_CODES, SUBSCRIPTION_QUOTA_IDS, isQuotaWindow } from './contracts/subscription-quota.mjs'
import {
  QUOTA_PLUGIN_ID, QUOTA_PROVIDER_SQL, QUOTA_SCHEMA_VERSION, QUOTA_SNAPSHOT_KEY,
  cleanQuotaReading, createQuotaKvReader, projectSubscriptionQuota, readQuotaEntries,
} from './projections/subscription-quota.mjs'

const COOLDOWN_MS = 5 * 60_000
const RESET_GRACE_MS = 5_000
const MAX_TIMER_MS = 2_147_483_647

function mergeReading(provider, previous, next, nowMs) {
  const signedOut = next?.auth_status === 'logged_out' || next?.error_code === 'logged_out'
  const success = !signedOut && next?.status === 'ok' && Array.isArray(next.windows) &&
    next.windows.length > 0 && next.windows.every(isQuotaWindow)
  const loggedOut = signedOut || (!success && previous?.auth_status === 'logged_out')
  const code = loggedOut ? 'logged_out' : QUOTA_ERROR_CODES.includes(next?.error_code) ? next.error_code
    : next?.status === 'ok' && next.windows?.length === 0 ? 'no_windows' : 'probe_failed'
  const keep = !success && previous?.status === 'ok'
  return cleanQuotaReading({
    provider, status: success || keep ? 'ok' : 'error', stale: keep,
    windows: keep ? previous.windows : success ? next.windows : [],
    plan: keep ? previous.plan : next?.plan, source: keep ? previous.source : next?.source,
    error_code: success ? null : code, detail: success ? null : next?.detail ?? next?.error,
    auth_status: loggedOut ? 'logged_out' : null,
    fetched_at_ms: keep ? previous.fetched_at_ms : nowMs, attempted_at_ms: nowMs,
  })
}

export function createSubscriptionQuota({ hostDb, pricingService, publishControl, fetcher, clock, yunnaHome }) {
  const { db, hostId } = hostDb
  const disabled = typeof fetcher !== 'function'
  const entries = readQuotaEntries(createQuotaKvReader(db))
  const states = new Map(SUBSCRIPTION_QUOTA_IDS.map(id => [id, { timer: null, resetAt: null, flight: null, resetPending: false }]))
  const controller = new AbortController()
  const newest = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM trace_events')
  let lastSeq = newest.get().seq
  const activity = db.prepare(`
    SELECT DISTINCT ${QUOTA_PROVIDER_SQL} AS id FROM trace_events
    WHERE seq > ? AND seq <= ? AND origin_host = ? AND kind = 'llm.call'
      AND billing_source = 'subscription' AND ts_ms >= ?
  `)
  let closed = false
  let version = 0

  function armReset(id) {
    if (closed || disabled) return
    const state = states.get(id)
    const now = clock()
    let next = Infinity
    for (const w of entries[id]?.windows ?? []) {
      const ms = Date.parse(w.resets_at)
      // The provider can still report its old window during the five-second grace period.
      if (state.timer && ms === state.resetAt && ms <= now) return
      if (ms > now && ms < next) next = ms
    }
    clearTimeout(state.timer)
    state.timer = null
    if (!Number.isFinite(next)) return
    state.resetAt = next
    const due = next + RESET_GRACE_MS
    function schedule(delay) {
      state.timer = setTimeout(() => {
        state.timer = null
        if (closed) return
        if (delay > MAX_TIMER_MS && clock() < due) return schedule(due - clock())
        if (state.flight) state.resetPending = true
        else background(id)
      }, Math.min(delay, MAX_TIMER_MS))
      state.timer.unref()
    }
    schedule(due - now)
  }

  async function collect(id) {
    let reading
    try {
      reading = await fetcher({ provider: id, now: new Date(clock()), signal: controller.signal, yunnaHome })
    } catch (err) {
      reading = { error_code: 'probe_failed', detail: err instanceof Error ? err.message : String(err) }
    }
    if (closed) return
    const nowMs = clock()
    entries[id] = mergeReading(id, entries[id], reading, nowMs)
    version++
    hostDb.pluginKvSet(QUOTA_PLUGIN_ID, QUOTA_SNAPSHOT_KEY, { schema_version: QUOTA_SCHEMA_VERSION, providers: entries }, nowMs)
    armReset(id)
  }

  function start(id) {
    const state = states.get(id)
    if (state.flight) return state.flight
    state.flight = collect(id).finally(() => {
      state.flight = null
      if (closed) return
      if (state.resetPending) {
        state.resetPending = false
        background(id)
      }
      publishControl({
        event: SSE_QUOTA_UPDATED_EVENT_NAME, views: ['events', 'api-panel', 'quota'],
        data: { observed_at_ms: clock(), providers: [id] },
      })
    })
    return state.flight
  }

  function background(id) {
    start(id).catch(err => console.warn(`[yunna-quota] ${id} refresh failed (${err?.code ?? 'unknown'})`))
  }

  function markDirty(id) {
    const state = states.get(id)
    if (closed || disabled || !state || state.flight) return false
    const last = entries[id]?.attempted_at_ms
    if (last != null) {
      const elapsed = clock() - last
      if (elapsed >= 0 && elapsed < COOLDOWN_MS) return false
    }
    background(id)
    return true
  }

  function onLocalEventsCommitted() {
    if (closed || disabled) return
    const seq = newest.get().seq
    if (seq <= lastSeq) return
    for (const { id } of activity.iterate(lastSeq, seq, hostId, clock() - 10 * 60_000)) markDirty(id)
    lastSeq = seq
  }

  function getSnapshot({ triggerStaleRefresh = false, reuseSummary = undefined } = {}) {
    if (triggerStaleRefresh) SUBSCRIPTION_QUOTA_IDS.forEach(markDirty)
    const snapshot = projectSubscriptionQuota({
      db, hostId, pricingService, entries, nowMs: clock(), disabled, reuseSummary, version,
    })
    return {
      ...snapshot,
      providers: snapshot.providers.map(p => ({ ...p, refreshing: Boolean(states.get(p.provider).flight) })),
    }
  }

  async function refresh({ provider = undefined } = {}) {
    const ids = provider === undefined ? SUBSCRIPTION_QUOTA_IDS : [provider]
    if (!closed && !disabled) await Promise.all(ids.map(start))
    return getSnapshot()
  }

  async function close() {
    closed = true
    for (const state of states.values()) clearTimeout(state.timer)
    controller.abort()
    await Promise.allSettled([...states.values()].map(state => state.flight))
  }

  SUBSCRIPTION_QUOTA_IDS.forEach(armReset)
  return { getSnapshot, refresh, markDirty, onLocalEventsCommitted, close }
}
