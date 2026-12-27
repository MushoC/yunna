// The only local cache is Yunna's quota ledger. Never start, stop or submit a job.
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { writeFileAtomicAsync } from '../lib/fs-atomic.mjs'
import { boundedProbe, runCommand } from './fleet-probe.mjs'

const DAY_MS = 86_400_000
const WATERMARKS = { colab: 50, flow: 300 }
const valid = n => Number.isFinite(n) && n >= 0
const clean = text => text.replace(/\x1b\[[\d;]*m/g, '').trim()

function extract(text, pattern) {
  const match = pattern.exec(text)
  return match ? Number(match[1].replaceAll(',', '')) : null
}

export function parseColab(usage, sessions) {
  const info = clean(usage)
  const list = clean(sessions)
  const balance_ccu = extract(info, /(?:current balance|balance_ccu|remaining compute units)\s*:\s*([\d,.]+)/i)
  const burn_rate_ccu_per_hour = extract(info, /(?:usage rate|burn rate|consumption rate)\s*:\s*([\d,.]+)/i)
  const reported = extract(info, /active assignments:\s*(\d+)/i)
  const found = list.split(/\r?\n/).filter(line => /^\[.+?\] .+?\|\s*Hardware:/i.test(line)).length
  const live = /no active sessions\b/i.test(list) ? 0 : found || extract(list, /active (?:sessions|assignments):\s*(\d+)/i)
  if (!valid(balance_ccu) || !valid(burn_rate_ccu_per_hour) || !valid(live)) throw new Error('invalid_colab_response')
  // Conflicting readings never prove the VM stopped.
  return { balance_ccu, burn_rate_ccu_per_hour, active_sessions: Math.max(live, reported ?? 0) }
}

export function parseFlow(raw) {
  const text = clean(raw)
  const credits = text.startsWith('{')
    ? JSON.parse(text).credits
    : extract(text, /^credits:\s*([\d,.]+)/im)
  if (!valid(credits)) throw new Error('invalid_flow_response')
  return { balance_credits: credits }
}

function cycleStart(now, day) {
  const current = new Date(now)
  const year = current.getFullYear()
  const month = current.getMonth()
  const reset = m => new Date(year, m, Math.min(day, new Date(year, m + 1, 0).getDate())).getTime()
  return reset(month) > now ? reset(month - 1) : reset(month)
}

function isIdle(provider, row) {
  return provider === 'flow' || (row.active_sessions === 0 && row.burn_rate_ccu_per_hour === 0)
}

function canSkip(provider, row, now) {
  const checked = Date.parse(row.last_checked_at)
  if (row.invalidated || !Number.isFinite(checked) || checked > now) return false
  if (provider === 'flow' && (checked < cycleStart(now, row.billing_cycle_reset_day) || now - checked >= DAY_MS)) return false
  return (row.balance_ccu ?? row.balance_credits) > row.safe_watermark && isIdle(provider, row)
}

function ledgerRow(provider, record) {
  const common = {
    safe_watermark: valid(record.safe_watermark) ? record.safe_watermark : WATERMARKS[provider],
    last_checked_at: typeof record.last_checked_at === 'string' ? record.last_checked_at : null,
    invalidated: Boolean(record.invalidated),
    cold_start_s: valid(record.cold_start_s) ? record.cold_start_s : (provider === 'colab' ? 90 : null),
  }
  if (provider === 'colab') return {
    ...common,
    balance_ccu: valid(record.balance_ccu) ? record.balance_ccu : null,
    active_sessions: valid(record.active_sessions) ? record.active_sessions : null,
    burn_rate_ccu_per_hour: valid(record.burn_rate_ccu_per_hour) ? record.burn_rate_ccu_per_hour : null,
  }
  const day = record.billing_cycle_reset_day
  return {
    ...common,
    billing_cycle_reset_day: Number.isInteger(day) && day >= 1 && day <= 31 ? day : 1,
    balance_credits: valid(record.balance_credits) ? record.balance_credits : null,
    last_spent_at: typeof record.last_spent_at === 'string' ? record.last_spent_at : null,
  }
}

async function query(provider, run, signal) {
  if (provider === 'flow') return parseFlow(await run('gflow', ['credits', 'user'], signal))
  const [usage, sessions] = await Promise.all([
    run('colab', ['usage'], signal),
    run('colab', ['sessions'], signal),
  ])
  return parseColab(usage, sessions)
}

export async function readCloudQuota({ yunnaHome, now, refresh = false, postflight = null, run = runCommand, timeout = 3000 }) {
  const file = path.join(yunnaHome, 'cloud-quota-ledger.json')
  let ledger = {}
  let cache_error = null
  try {
    const data = JSON.parse(await readFile(file, 'utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid_ledger')
    ledger = data
  } catch (err) {
    if (err.code !== 'ENOENT') cache_error = 'ledger_unreadable'
  }
  let changed = false
  const providers = ['colab', 'flow']
  const rows = providers.map(id => ledgerRow(id, ledger[id] ?? {}))
  const results = await Promise.allSettled(providers.map((id, i) => {
    if (!refresh && postflight !== id && canSkip(id, rows[i], now)) return null
    return boundedProbe(signal => query(id, run, signal), timeout)
  }))
  const pools = providers.map((id, i) => {
    const row = rows[i]
    const result = results[i]
    const online = result.status === 'fulfilled'
    const checked = online && result.value != null
    if (checked) {
      if ('balance_credits' in row && valid(row.balance_credits) && result.value.balance_credits < row.balance_credits) {
        row.last_spent_at = new Date(now).toISOString()
      }
      Object.assign(row, result.value, { last_checked_at: new Date(now).toISOString(), invalidated: false })
    } else if (!online) {
      row.invalidated = true
    }
    if (checked || (!online && ledger[id] && !ledger[id].invalidated)) {
      ledger[id] = { ...ledger[id], ...row }
      changed = true
    }
    return {
      ...row, id, label: id === 'colab' ? 'Colab' : 'Flow', online,
      source: checked ? 'cli' : online ? 'ledger' : 'unverified',
      reason: online ? null : result.reason?.message === 'probe_timeout' ? 'probe_timeout' : 'quota_unverified',
      skip_preflight: online && canSkip(id, row, now), postflight_required: true,
      postflight_confirmed: postflight === id && checked && isIdle(id, row),
    }
  })
  if (changed && !cache_error) {
    try {
      await writeFileAtomicAsync(file, JSON.stringify(ledger, null, 2) + '\n')
    } catch (err) {
      cache_error = 'ledger_write_failed'
    }
  }
  return { pools, cache_error }
}
