import { WEEK_MINUTES } from '../lib/quota-window.mjs'

export const CLAUDE_USAGE_APPS = Object.freeze(['claude_code', 'claude_cli'])

function provider(id, sourceApps, vendors, overrides = {}) {
  return Object.freeze({
    id, cliName: id, source: 'cli', sourceApps: Object.freeze(sourceApps), vendors: Object.freeze(vendors),
    displayWindow: 'weekly', weeklyLabel: 'weekly', weeklyMinutes: WEEK_MINUTES, ...overrides,
  })
}

export const SUBSCRIPTION_QUOTA_PROVIDERS = Object.freeze([
  provider('codex', ['codex_cli'], ['openai']),
  provider('claude', CLAUDE_USAGE_APPS, ['anthropic']),
  provider('kimi', ['kimi_cli'], ['moonshot'], { source: 'auto', displayWindow: 'monthly' }),
  provider('antigravity', ['antigravity'], ['google'], {
    cliName: 'agy', weeklyLabel: 'gemini weekly', weeklyMinutes: null,
  }),
  provider('grok', ['grok_cli', 'grok_build'], ['xai']),
])

export const SUBSCRIPTION_QUOTA_IDS = Object.freeze(SUBSCRIPTION_QUOTA_PROVIDERS.map(p => p.id))
export const QUOTA_ERROR_CODES = Object.freeze([
  'not_installed', 'logged_out', 'timeout', 'no_windows', 'probe_failed', 'disabled',
])

const optionalText = value => value == null || typeof value === 'string'
const timestamp = value => Number.isSafeInteger(value) && value >= 0
export function isQuotaWindow(w) {
  return Number.isFinite(w?.used_percent) && w.used_percent >= 0 && w.used_percent <= 100 &&
    optionalText(w.key) && optionalText(w.label) &&
    (w.window_minutes == null || (Number.isFinite(w.window_minutes) && w.window_minutes > 0)) &&
    (w.resets_at == null || (typeof w.resets_at === 'string' && Number.isFinite(Date.parse(w.resets_at))))
}

export function isQuotaReading(entry, provider) {
  return entry?.provider === provider && Array.isArray(entry.windows) && entry.windows.every(isQuotaWindow) &&
    optionalText(entry.plan) && optionalText(entry.source) && optionalText(entry.detail) &&
    (entry.auth_status == null || entry.auth_status === 'logged_out') &&
    (entry.error_code == null || QUOTA_ERROR_CODES.includes(entry.error_code)) &&
    typeof entry.stale === 'boolean' && (entry.attempted_at_ms == null || timestamp(entry.attempted_at_ms)) &&
    timestamp(entry.fetched_at_ms) && (entry.status === 'ok' ? entry.windows.length > 0
      : entry.status === 'error' && entry.windows.length === 0 && entry.error_code != null)
}
