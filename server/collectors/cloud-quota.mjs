// The only local cache is Yunna's quota ledger. Never start, stop or submit a job.
import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { boundCommand, cloudBinding, publicBinding } from '../lib/cloud-binding.mjs'
import { writeFileAtomicAsync } from '../lib/fs-atomic.mjs'
import { boundedProbe, FLOW_PROBE_TIMEOUT_MS, PROBE_TIMEOUT_MS, runCommand } from './fleet-probe.mjs'

const DAY_MS = 86_400_000
const LOCK_RETRY_MS = 15
const LOCK_TIMEOUT_MS = 5000
const LOCK_STALE_MS = 10_000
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
  if (now - checked >= DAY_MS) return false
  if (provider === 'flow' && checked < cycleStart(now, row.billing_cycle_reset_day)) return false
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

async function query(provider, binding, run, signal) {
  const call = verb => {
    const [bin, argv] = boundCommand(provider, binding, verb)
    return run(bin, argv, signal)
  }
  if (provider === 'flow') return parseFlow(await call('credits'))
  const [usage, sessions] = await Promise.all([call('usage'), call('sessions')])
  return parseColab(usage, sessions)
}

const ledgerPath = home => path.join(home, 'cloud-quota-ledger.json')

function observedFields(provider, row, checkedBinding) {
  const base = {
    last_checked_at: row.last_checked_at,
    invalidated: row.invalidated,
    checked_binding: checkedBinding,
  }
  if (provider === 'colab') return {
    ...base,
    balance_ccu: row.balance_ccu,
    active_sessions: row.active_sessions,
    burn_rate_ccu_per_hour: row.burn_rate_ccu_per_hour,
  }
  return {
    ...base,
    balance_credits: row.balance_credits,
    last_spent_at: row.last_spent_at,
  }
}

async function withLedgerLock(home, fn) {
  await mkdir(home, { recursive: true, mode: 0o700 })
  const lockPath = `${ledgerPath(home)}.lock`
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let handle = null
  while (!handle) {
    try {
      handle = await open(lockPath, 'wx', 0o600)
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      const info = await stat(lockPath).catch(statErr => {
        if (statErr?.code === 'ENOENT') return null
        throw statErr
      })
      if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
        await unlink(lockPath).catch(unlinkErr => {
          if (unlinkErr?.code !== 'ENOENT') throw unlinkErr
        })
        continue
      }
      if (Date.now() >= deadline) throw Object.assign(new Error('ledger_lock_timeout'), { code: 'ELOCKTIMEOUT' })
      await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS))
    }
  }
  try {
    return await fn()
  } finally {
    await handle.close().catch(closeErr => {
      if (closeErr?.code !== 'EBADF') throw closeErr
    })
    await unlink(lockPath).catch(unlinkErr => {
      if (unlinkErr?.code !== 'ENOENT') throw unlinkErr
    })
  }
}

export async function loadQuotaLedger(home) {
  try {
    const data = JSON.parse(await readFile(ledgerPath(home), 'utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid_ledger')
    return data
  } catch (err) {
    if (err.code === 'ENOENT') return {}
    throw err
  }
}

export async function readCloudQuota({
  yunnaHome, now, refresh = false, postflight = null, run = runCommand, timeout = PROBE_TIMEOUT_MS,
  only = null, fixed = null, enabled = ['colab', 'flow'],
}) {
  let ledger = {}
  let cache_error = null
  try {
    ledger = await loadQuotaLedger(yunnaHome)
  } catch (err) {
    cache_error = 'ledger_unreadable'
  }
  const providers = only ? [only] : enabled
  const bindings = providers.map(id => fixed ?? cloudBinding(id, ledger))
  const rows = providers.map((id, i) => {
    const record = ledger[id] ?? {}
    const row = ledgerRow(id, record)
    // A recorded balance belongs to the binding that actually produced it.
    if ((record.checked_binding ?? 'unbound') !== bindings[i].key) {
      row.invalidated = true
      row.last_checked_at = null
      if ('balance_ccu' in row) {
        row.balance_ccu = row.active_sessions = row.burn_rate_ccu_per_hour = null
      } else {
        row.balance_credits = row.last_spent_at = null
      }
    }
    return row
  })
  const results = await Promise.allSettled(providers.map((id, i) => {
    if (cache_error && !fixed) return Promise.reject(new Error('ledger_unreadable'))
    if (!refresh && postflight !== id && canSkip(id, rows[i], now)) return null
    const limit = id === 'flow' && timeout === PROBE_TIMEOUT_MS ? FLOW_PROBE_TIMEOUT_MS : timeout
    return boundedProbe(signal => query(id, bindings[i], run, signal), limit)
  }))
  const updates = new Map()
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
    if (bindings[i].key && (checked || (!online && ledger[id] && !ledger[id].invalidated))) {
      updates.set(id, {
        observed: observedFields(id, row, bindings[i].key),
        checked,
        newCredits: checked && 'balance_credits' in result.value ? result.value.balance_credits : null,
      })
    }
    return {
      ...row, id, label: id === 'colab' ? 'Colab' : 'Flow', online, binding: publicBinding(bindings[i]),
      source: checked ? 'cli' : online ? 'ledger' : 'unverified',
      reason: online ? null : bindings[i].mode === 'invalid' ? 'invalid_binding'
        : result.reason?.message === 'probe_timeout' ? 'probe_timeout' : 'quota_unverified',
      skip_preflight: online && canSkip(id, row, now), postflight_required: true,
      postflight_confirmed: postflight === id && checked && isIdle(id, row),
    }
  })
  if (updates.size && !cache_error) {
    try {
      await withLedgerLock(yunnaHome, async () => {
        // Re-read inside lock so concurrent processes and config edits (e.g. safe_watermark) are never lost.
        const latest = await loadQuotaLedger(yunnaHome)
        let changed = false
        for (const [id, entry] of updates) {
          const { observed, checked, newCredits } = entry
          if (!observed.checked_binding || cloudBinding(id, latest).key !== observed.checked_binding) {
            cache_error = 'binding_changed'
            continue
          }
          const latestRec = latest[id] ?? {}
          const mergedObserved = { ...observed }
          if (checked && newCredits != null && valid(latestRec.balance_credits) && newCredits < latestRec.balance_credits) {
            mergedObserved.last_spent_at = new Date(now).toISOString()
          }
          const latestConfig = ledgerRow(id, latestRec)
          const pool = pools.find(p => p.id === id)
          if (pool) {
            pool.safe_watermark = latestConfig.safe_watermark
            pool.cold_start_s = latestConfig.cold_start_s
            if ('billing_cycle_reset_day' in pool && 'billing_cycle_reset_day' in latestConfig) {
              pool.billing_cycle_reset_day = latestConfig.billing_cycle_reset_day
            }
            if ('last_spent_at' in pool && 'last_spent_at' in mergedObserved && mergedObserved.last_spent_at) {
              pool.last_spent_at = mergedObserved.last_spent_at
            }
            pool.skip_preflight = pool.online && canSkip(id, pool, now)
          }
          if (Date.parse(latestRec.last_checked_at) > now && latestRec.last_checked_at !== ledger[id]?.last_checked_at) continue
          latest[id] = { ...latestConfig, ...latestRec, ...mergedObserved }
          changed = true
        }
        if (changed) await writeFileAtomicAsync(ledgerPath(yunnaHome), JSON.stringify(latest, null, 2) + '\n')
      })
    } catch (err) {
      cache_error = 'ledger_write_failed'
    }
  }
  return { pools, cache_error }
}
