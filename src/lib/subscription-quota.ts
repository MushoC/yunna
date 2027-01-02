import {
  pickDisplayWindow, type QuotaErrorCode, type QuotaProviderSpec, type SubscriptionQuotaEntry,
} from '../../server/contracts/api-contract.mjs'
import { formatUsd } from './format.ts'

type Unavailable = QuotaErrorCode | 'pending' | 'refreshing' | 'expired'

function unavailable(state: Unavailable) {
  return { state, percent: null, reset: null, tone: 'muted' } as const
}

function resetTime(iso: string) {
  const d = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function quotaView(spec: QuotaProviderSpec, entry: SubscriptionQuotaEntry | undefined, nowMs: number, failed = false) {
  if (entry === undefined) return unavailable(failed ? 'probe_failed' : 'pending')
  if (entry.error_code === 'logged_out') return unavailable('logged_out')
  if (entry.status === 'pending') return unavailable(failed ? 'probe_failed' : entry.refreshing ? 'refreshing' : 'pending')
  if (entry.status === 'disabled') return unavailable('disabled')
  if (entry.status === 'error') return unavailable(entry.error_code ?? 'probe_failed')
  const window = pickDisplayWindow(entry.windows, spec, nowMs)
  if (window === null) return unavailable(entry.expired ? 'expired' : 'no_windows')
  if (window.expired || Date.parse(window.resets_at ?? '') <= nowMs) return unavailable('expired')
  const percent = Number(window.used_percent.toFixed(1))
  const stale = entry.stale || failed
  return {
    state: stale ? 'stale' : 'used', percent, period: window.period, reset: window.resets_at ? resetTime(window.resets_at) : null,
    tone: stale ? 'muted' : percent >= 100 ? 'full' : percent >= 75 ? 'warning' : 'ok',
  } as const
}

export function quotaAmount(entry?: SubscriptionQuotaEntry) {
  if (entry?.weekly_est_usd == null || entry.weekly_calls === 0) return '—'
  const amount = formatUsd(entry.weekly_est_usd, { allowZero: true })
  if (amount.startsWith('<')) return amount
  return (entry.weekly_unpriced_calls > 0 ? '≥' : '≈') + amount
}
