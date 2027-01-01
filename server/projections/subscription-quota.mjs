import { stripVTControlCharacters } from 'node:util'
import { DISTINCT_USAGE_SQL, UNCOSTED_CALL } from '../cache-analytics.mjs'
import { SUBSCRIPTION_QUOTA_PROVIDERS, isQuotaReading } from '../contracts/subscription-quota.mjs'
import { redactEgressText, redactPrivatePaths } from '../lib/egress-redact.mjs'
import { WEEK_MS, isWeeklyWindow, weeklyWindowStart } from '../lib/quota-window.mjs'

export const QUOTA_PLUGIN_ID = '_system.quota'
export const QUOTA_SNAPSHOT_KEY = 'snapshot'
export const QUOTA_SCHEMA_VERSION = 1

// The same app-first attribution is used for activity and totals. A Claude model
// called inside Antigravity consumes Antigravity's subscription.
const literal = s => `'${s.replaceAll("'", "''")}'`
const match = (column, field) => SUBSCRIPTION_QUOTA_PROVIDERS.map(p =>
  `WHEN ${column} IN (${p[field].map(literal).join(',')}) THEN ${literal(p.id)}`).join('\n')
export const QUOTA_PROVIDER_SQL = `CASE ${match('source_app', 'sourceApps')} ${match('provider', 'vendors')} END`

export function createQuotaKvReader(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='plugin_kv'").get()) return () => null
  const read = db.prepare('SELECT val_json FROM plugin_kv WHERE plugin_id = ? AND ns_key = ?')
  return (plugin, key) => {
    const row = read.get(plugin, key)
    if (!row) return null
    try {
      return JSON.parse(row.val_json)
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err
      console.warn(`[yunna-quota] ignoring invalid JSON in ${plugin}/${key}`)
      return null
    }
  }
}

function cleanText(value) {
  if (typeof value !== 'string') return null
  const safe = redactPrivatePaths(redactEgressText(stripVTControlCharacters(value)).text).replace(/\s+/g, ' ').trim()
  return safe.length > 240 ? safe.slice(0, 239).toWellFormed() + '…' : safe || null
}

// Rebuild from an allowlist on both sides of storage. CLI payloads may include account identifiers.
export function cleanQuotaReading(entry) {
  return {
    provider: entry.provider, status: entry.status, stale: entry.stale,
    fetched_at_ms: entry.fetched_at_ms, attempted_at_ms: entry.attempted_at_ms ?? entry.fetched_at_ms,
    source: cleanText(entry.source), plan: cleanText(entry.plan), detail: cleanText(entry.detail),
    error_code: entry.error_code ?? null,
    ...(entry.auth_status === 'logged_out' ? { auth_status: 'logged_out' } : {}),
    windows: entry.windows.map(w => ({
      key: cleanText(w.key), label: cleanText(w.label), used_percent: w.used_percent,
      window_minutes: w.window_minutes ?? null, resets_at: w.resets_at ? new Date(w.resets_at).toISOString() : null,
    })),
  }
}

export function readQuotaEntries(pluginKvGet) {
  const saved = pluginKvGet(QUOTA_PLUGIN_ID, QUOTA_SNAPSHOT_KEY)
  const entries = {}
  if (saved == null) return entries
  if (saved.schema_version !== QUOTA_SCHEMA_VERSION || !saved.providers ||
      typeof saved.providers !== 'object' || Array.isArray(saved.providers)) {
    console.warn('[yunna-quota] ignoring invalid subscription snapshot')
    return entries
  }
  for (const { id } of SUBSCRIPTION_QUOTA_PROVIDERS) {
    const entry = saved.providers[id]
    if (entry === undefined) continue
    if (isQuotaReading(entry, id)) entries[id] = cleanQuotaReading(entry)
    else console.warn(`[yunna-quota] ignoring invalid ${id} reading`)
  }
  return entries
}

function weeklyTotals(db, pricingService, providers, nowMs) {
  const floors = providers.map(p => `WHEN ${literal(p.provider)} THEN ?`).join(' ')
  const starts = providers.map(p => p.window_start_ms)
  const rows = db.prepare(`
    WITH calls AS (
      SELECT ${QUOTA_PROVIDER_SQL} AS provider_key, provider AS vendor, model, ts_ms, cost_usd,
             tokens_in, tokens_out, tokens_cache_rd, tokens_cache_wr,
             tokens_cache_wr IS NOT NULL AS has_cache_wr, (${UNCOSTED_CALL}) AS reprice
      FROM trace_events te
      WHERE ts_ms BETWEEN ? AND ? AND billing_source = 'subscription' AND kind = 'llm.call'
        AND COALESCE(tokens_in, tokens_out, tokens_cache_rd, tokens_cache_wr, cost_usd) IS NOT NULL
        AND ${DISTINCT_USAGE_SQL}
    )
    SELECT provider_key, vendor, model, has_cache_wr, COUNT(*) AS calls,
           SUM(CASE WHEN cost_usd > 0 THEN cost_usd ELSE 0 END) AS known_usd,
           COUNT(*) FILTER (WHERE cost_usd IS NULL OR cost_usd <= 0) AS missing,
           COUNT(*) FILTER (WHERE reprice) AS uncosted,
           SUM(tokens_in) FILTER (WHERE reprice) AS tokens_in,
           SUM(tokens_out) FILTER (WHERE reprice) AS tokens_out,
           SUM(tokens_cache_rd) FILTER (WHERE reprice) AS tokens_cache_rd,
           SUM(tokens_cache_wr) FILTER (WHERE reprice) AS tokens_cache_wr
    FROM calls WHERE ts_ms >= CASE provider_key ${floors} END
    GROUP BY provider_key, vendor, model, has_cache_wr
  `).iterate(Math.min(...starts), nowMs, ...starts)
  const totals = new Map()
  for (const row of rows) {
    const total = totals.get(row.provider_key) ?? { calls: 0, usd: 0, unpriced: 0 }
    const usd = row.uncosted ? pricingService?.priceUsage(row.model, row).usd : null
    total.calls += row.calls
    total.usd += row.known_usd + (usd ?? 0)
    total.unpriced += row.missing - (usd == null ? 0 : row.uncosted)
    totals.set(row.provider_key, total)
  }
  return totals
}

function cachedTotals(db, pricingService, readings, nowMs, reuseSummary, version) {
  if (!reuseSummary) return weeklyTotals(db, pricingService, readings, nowMs)
  // The rolling floor moves every millisecond. The indexed first and last rows
  // change only when a call crosses a boundary, even within one cache minute.
  const { first, last } = db.prepare(`
    SELECT (SELECT MIN(ts_ms) FROM trace_events WHERE ts_ms >= ?) AS first,
           (SELECT MAX(ts_ms) FROM trace_events WHERE ts_ms <= ?) AS last
  `).get(nowMs - WEEK_MS, nowMs)
  if (first == null || last == null || first > last) return new Map()
  const windows = readings.map(p => ({
    provider: p.provider, window_start_ms: p.window_kind === 'rolling_7d' ? first : p.window_start_ms,
  }))
  const key = `quota:${version}:${last}:${windows.map(p => p.window_start_ms).join(',')}`
  return reuseSummary(key, () => weeklyTotals(db, pricingService, windows, last), 'quota')
}

export function projectSubscriptionQuota({
  db, hostId, entries, pricingService, nowMs, provider = undefined, disabled = false,
  reuseSummary = undefined, version = 0,
}) {
  const specs = SUBSCRIPTION_QUOTA_PROVIDERS.filter(p => provider === undefined || p.id === provider)
  const readings = specs.map(spec => {
    const entry = entries[spec.id] ?? {
      provider: spec.id, status: disabled ? 'disabled' : 'pending', stale: false, windows: [],
      source: null, plan: null, error_code: disabled ? 'disabled' : null, detail: null, fetched_at_ms: null,
    }
    const windows = entry.windows.map(w => ({ ...w, expired: Date.parse(w.resets_at) <= nowMs }))
    const weekly = windows.filter(w => isWeeklyWindow(w, spec))
    const start = weeklyWindowStart(weekly, spec, nowMs)
    return {
      ...entry, windows,
      expired: windows.length > 0 && (weekly.length ? weekly : windows).every(w => w.expired),
      snapshot_age_ms: entry.fetched_at_ms == null ? null : Math.max(0, nowMs - entry.fetched_at_ms),
      window_start_ms: start ?? nowMs - WEEK_MS,
      window_kind: start === null ? 'rolling_7d' : 'reset_aligned',
    }
  })
  const totals = cachedTotals(db, pricingService, readings, nowMs, reuseSummary, version)
  const providers = readings.map(p => {
    const { calls, usd, unpriced } = totals.get(p.provider) ?? { calls: 0, usd: 0, unpriced: 0 }
    return {
      ...p, weekly_calls: calls, weekly_unpriced_calls: unpriced,
      weekly_est_usd: calls > 0 && calls === unpriced ? null : Number(usd.toFixed(6)),
    }
  })
  const ages = providers.map(p => p.snapshot_age_ms).filter(Number.isFinite)
  return {
    observed_at_ms: nowMs, host_id: hostId, usage_scope: 'synced_hosts', disabled,
    snapshot_age_ms: ages.length ? Math.min(...ages) : null,
    expired: providers.some(p => p.expired), providers,
  }
}
