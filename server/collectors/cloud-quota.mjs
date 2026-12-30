// The only local cache is Yunna's quota ledger. Never start, stop or submit a job.
import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { boundCommand, cloudBinding, publicBinding } from '../lib/cloud-binding.mjs'
import { writeFileAtomicAsync } from '../lib/fs-atomic.mjs'
import { boundedProbe, FLOW_PROBE_TIMEOUT_MS, PROBE_TIMEOUT_MS, runCommand, runCommandOutput } from './fleet-probe.mjs'

const DAY_MS = 86_400_000
const LOCK_RETRY_MS = 15
const LOCK_TIMEOUT_MS = 5000
const LOCK_STALE_MS = 10_000
const WATERMARKS = { colab: 50, flow: 300 }
const KNOWN_HARDWARE = new Set([
  'T4', 'L4', 'G4', 'V100', 'P100', 'A100', 'H100', 'A10G',
  'V2-8', 'V3-8', 'V5E1', 'V6E1', 'V5E', 'V6E', 'TPU', 'CPU',
])
const STDERR_DIAG_RE = /\b(?:auth|unauth|unauthorized|login|credential|credentials|token|expired|denied|forbidden|error|failed|exception|traceback|invalid_grant)\b/i
const valid = n => Number.isFinite(n) && n >= 0
const clean = text => String(text ?? '').replace(/\x1b\[[\d;]*m/g, '').trim()

function splitOutput(raw) {
  if (typeof raw === 'string') return { stdout: clean(raw), stderr: '' }
  if (raw && typeof raw === 'object') return { stdout: clean(raw.stdout), stderr: clean(raw.stderr) }
  return { stdout: '', stderr: '' }
}

function parseStrictNumber(raw) {
  const token = String(raw ?? '').trim()
  if (!/^\d+(?:,\d{3})*(?:\.\d+)?$/.test(token)) return null
  const n = Number(token.replaceAll(',', ''))
  return valid(n) ? n : null
}

function parseStrictInt(raw) {
  const token = String(raw ?? '').trim()
  if (!/^\d+$/.test(token)) return null
  const n = Number(token)
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

function extractStrictValue(text, lineRe, unitRe, parseFn) {
  let found = null
  for (const line of text.split(/\r?\n/)) {
    const match = lineRe.exec(line.trim())
    if (!match) continue
    const body = match[1].trim().replace(unitRe, '').trim()
    const value = parseFn(body)
    if (value == null) throw new Error('invalid_colab_response')
    found = found == null ? value : Math.max(found, value)
  }
  return found
}

function normalizeHardware(rawHardware, rawVariant) {
  const hw = String(rawHardware ?? '').trim().toUpperCase()
  const variant = String(rawVariant ?? '').trim().toUpperCase()
  if (KNOWN_HARDWARE.has(hw)) return hw
  if (variant === 'TPU') return 'TPU'
  if (hw === 'NONE' && variant === 'DEFAULT') return 'CPU'
  return null
}

function sanitizeHardware(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  for (const item of list) {
    if (typeof item !== 'string') continue
    const key = item.trim().toUpperCase()
    if (KNOWN_HARDWARE.has(key)) seen.add(key)
  }
  return [...seen]
}

export function parseColabUsage(raw) {
  const { stdout } = splitOutput(raw)
  const balance_ccu = extractStrictValue(
    stdout,
    /^(?:current balance|balance_ccu|remaining compute units)\s*:\s*(.+)$/i,
    /\s*(?:compute units|ccu)$/i,
    parseStrictNumber,
  )
  const burn_rate_ccu_per_hour = extractStrictValue(
    stdout,
    /^(?:usage rate|burn rate|consumption rate)\s*:\s*(.+)$/i,
    /\s*(?:\/hr|ccu\/h|ccu\/hr)$/i,
    parseStrictNumber,
  )
  const active_assignments = extractStrictValue(
    stdout,
    /^active assignments\s*:\s*(.+)$/i,
    /^$/,
    parseStrictInt,
  )
  if (!valid(balance_ccu) || !valid(burn_rate_ccu_per_hour)) throw new Error('invalid_colab_response')
  return { balance_ccu, burn_rate_ccu_per_hour, active_assignments }
}

export function parseColabSessions(raw) {
  const { stdout, stderr } = splitOutput(raw)
  let found = 0
  let summary = null
  const hardware = new Set()
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const rowMatch = /^\[.+?\] .+?\|\s*Hardware:\s*([^|\r\n]+)(.*)$/i.exec(line)
    if (rowMatch) {
      found++
      const variantMatch = /\|\s*Variant:\s*([^|\r\n]+)/i.exec(rowMatch[2])
      const hw = normalizeHardware(rowMatch[1], variantMatch?.[1])
      if (hw) hardware.add(hw)
      continue
    }
    const sumMatch = /active (?:sessions|assignments)\s*:\s*(.+)$/i.exec(line)
    if (sumMatch) {
      const n = parseStrictInt(sumMatch[1])
      if (n == null) throw new Error('invalid_colab_response')
      summary = summary == null ? n : Math.max(summary, n)
    }
  }
  const positive = Math.max(found, summary ?? 0)
  if (positive > 0) {
    return { active_sessions: positive, active_hardware: [...hardware], suspicious_empty: false }
  }
  const noActive = /\bno active sessions\b/i.test(stdout)
  if (found === 0 && (summary === 0 || (summary == null && noActive))) {
    return { active_sessions: 0, active_hardware: [], suspicious_empty: STDERR_DIAG_RE.test(stderr) }
  }
  throw new Error('invalid_colab_response')
}

export function parseColab(usage, sessions) {
  const u = parseColabUsage(usage)
  const s = parseColabSessions(sessions)
  if (s.suspicious_empty) throw new Error('invalid_colab_response')
  // Conflicting readings never prove the VM stopped.
  return {
    balance_ccu: u.balance_ccu,
    burn_rate_ccu_per_hour: u.burn_rate_ccu_per_hour,
    active_sessions: Math.max(s.active_sessions, u.active_assignments ?? 0),
  }
}

export function parseFlow(raw) {
  const { stdout: text } = splitOutput(raw)
  const credits = text.startsWith('{')
    ? JSON.parse(text).credits
    : extractStrictValue(text, /^credits\s*:\s*(.+)$/i, /^$/, parseStrictNumber)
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

function isBusy(provider, row) {
  return provider === 'colab' && ((row.active_sessions ?? 0) > 0 || (row.burn_rate_ccu_per_hour ?? 0) > 0)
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
    active_hardware: sanitizeHardware(record.active_hardware),
  }
  const day = record.billing_cycle_reset_day
  return {
    ...common,
    billing_cycle_reset_day: Number.isInteger(day) && day >= 1 && day <= 31 ? day : 1,
    balance_credits: valid(record.balance_credits) ? record.balance_credits : null,
    last_spent_at: typeof record.last_spent_at === 'string' ? record.last_spent_at : null,
  }
}

const ledgerPath = home => path.join(home, 'cloud-quota-ledger.json')
const probeSessionsPath = home => path.join(home, 'colab-probe-sessions.json')
const seqOf = record => Number.isSafeInteger(record?.obs_seq) && record.obs_seq >= 0 ? record.obs_seq : 0

function observedFields(provider, row, checkedBinding, obsSeq) {
  const base = {
    last_checked_at: row.last_checked_at,
    invalidated: row.invalidated,
    checked_binding: checkedBinding,
    obs_seq: obsSeq,
  }
  if (provider === 'colab') return {
    ...base,
    balance_ccu: row.balance_ccu,
    active_sessions: row.active_sessions,
    burn_rate_ccu_per_hour: row.burn_rate_ccu_per_hour,
    active_hardware: sanitizeHardware(row.active_hardware),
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

function errorReason(err, binding) {
  if (binding.mode === 'invalid') return 'invalid_binding'
  if (err?.message === 'probe_timeout') return 'probe_timeout'
  return 'quota_unverified'
}

async function commitObservation({
  id, yunnaHome, now, bindingKey, expectedSeq, expectedCheckedAt,
  row, checked, newCredits = null,
}) {
  return withLedgerLock(yunnaHome, async () => {
    const latest = await loadQuotaLedger(yunnaHome)
    if (!bindingKey || cloudBinding(id, latest).key !== bindingKey) {
      return { status: 'binding_changed', latestRec: latest[id] ?? {} }
    }
    const latestRec = latest[id] ?? {}
    const latestSeq = seqOf(latestRec)
    const latestConfig = ledgerRow(id, latestRec)
    const olderWithoutSeq = latestSeq === expectedSeq
      && latestRec.last_checked_at !== expectedCheckedAt
      && Number.isFinite(Date.parse(latestRec.last_checked_at))
      && Date.parse(latestRec.last_checked_at) >= now
    if (latestSeq > expectedSeq || olderWithoutSeq) {
      return { status: 'stale', latestRec, latestConfig, latestSeq }
    }
    const nextSeq = latestSeq + 1
    const mergedObserved = observedFields(id, row, bindingKey, nextSeq)
    if ('last_spent_at' in mergedObserved && checked && newCredits != null && valid(latestRec.balance_credits) && newCredits < latestRec.balance_credits) {
      mergedObserved.last_spent_at = new Date(now).toISOString()
    }
    latest[id] = { ...latestConfig, ...latestRec, ...mergedObserved }
    await writeFileAtomicAsync(ledgerPath(yunnaHome), JSON.stringify(latest, null, 2) + '\n')
    return { status: 'committed', nextSeq, latestConfig, mergedObserved }
  })
}

function applyLatestConfig(id, pool, latestConfig, mergedObserved, now) {
  pool.safe_watermark = latestConfig.safe_watermark
  pool.cold_start_s = latestConfig.cold_start_s
  if ('billing_cycle_reset_day' in pool && 'billing_cycle_reset_day' in latestConfig) {
    pool.billing_cycle_reset_day = latestConfig.billing_cycle_reset_day
  }
  if ('last_spent_at' in pool && mergedObserved?.last_spent_at) {
    pool.last_spent_at = mergedObserved.last_spent_at
  }
  pool.skip_preflight = id === 'flow' && pool.online && canSkip(id, pool, now)
}

function applyStaleResolution({ id, pool, latestRec, latestConfig, strict, now }) {
  pool.postflight_confirmed = false
  if (strict) {
    pool.online = false
    pool.source = 'unverified'
    pool.reason = 'stale_observation'
    pool.skip_preflight = false
    if (id === 'colab' && isBusy('colab', latestConfig)) {
      pool.active_sessions = latestConfig.active_sessions
      pool.burn_rate_ccu_per_hour = latestConfig.burn_rate_ccu_per_hour
      pool.active_hardware = sanitizeHardware(latestConfig.active_hardware)
    }
    return 'stale_observation'
  }
  Object.assign(pool, latestConfig)
  if (id === 'colab') {
    const busy = isBusy('colab', latestConfig)
    const trusted = !latestConfig.invalidated && latestConfig.last_checked_at != null
    pool.online = trusted
    pool.source = trusted ? (busy ? 'cli' : 'ledger') : 'unverified'
    pool.reason = trusted ? null : 'quota_unverified'
    pool.skip_preflight = false
  } else {
    const trusted = !latestConfig.invalidated && latestConfig.last_checked_at != null && valid(latestRec.balance_credits)
    pool.online = trusted
    pool.source = trusted ? 'ledger' : 'unverified'
    pool.reason = trusted ? null : 'quota_unverified'
    pool.skip_preflight = trusted && canSkip('flow', pool, now)
  }
  return null
}

async function probeColab({
  binding, row, yunnaHome, now, refresh, isPostflight, execRun, timeout,
  expectedSeq, expectedCheckedAt, hadLedgerRecord, ledgerInvalidated, canWrite,
}) {
  const probeConfig = probeSessionsPath(yunnaHome)
  const callVerb = async (verb, budgetMs) => {
    const [bin, argv] = boundCommand('colab', binding, verb, [], verb === 'sessions' ? { probeConfig } : undefined)
    const raw = await boundedProbe(signal => execRun(bin, argv, signal), budgetMs)
    return verb === 'sessions' ? parseColabSessions(raw) : parseColabUsage(raw)
  }
  const lightEligible = !refresh && !isPostflight && canSkip('colab', row, now)
  const deadline = Date.now() + timeout

  if (lightEligible) {
    let sess
    try {
      sess = await callVerb('sessions', timeout)
    } catch (err) {
      return {
        kind: 'failed', reason: errorReason(err, binding),
        row: { ...row, active_sessions: null, burn_rate_ccu_per_hour: null, active_hardware: [], invalidated: true },
        expectedSeq, expectedCheckedAt,
        shouldWrite: canWrite && hadLedgerRecord && !ledgerInvalidated,
      }
    }

    if (sess.active_sessions === 0 && !sess.suspicious_empty) {
      return {
        kind: 'light_idle', reason: null,
        row: { ...row, active_sessions: 0, burn_rate_ccu_per_hour: 0, active_hardware: [] },
        expectedSeq, expectedCheckedAt,
        shouldWrite: canWrite && row.active_hardware.length > 0,
      }
    }

    // Suspicious empty output with stderr error diagnostics: verify with usage before trusting idle.
    if (sess.active_sessions === 0 && sess.suspicious_empty) {
      const rem = deadline - Date.now()
      if (rem <= 0) {
        return {
          kind: 'failed', reason: 'probe_timeout',
          row: { ...row, active_sessions: null, burn_rate_ccu_per_hour: null, active_hardware: [], invalidated: true },
          expectedSeq, expectedCheckedAt,
          shouldWrite: canWrite && hadLedgerRecord && !ledgerInvalidated,
        }
      }
      try {
        const u = await callVerb('usage', rem)
        if (u.active_assignments == null && u.burn_rate_ccu_per_hour === 0) {
          return {
            kind: 'failed', reason: 'quota_unverified',
            row: { ...row, active_sessions: null, burn_rate_ccu_per_hour: null, active_hardware: [], invalidated: true },
            expectedSeq, expectedCheckedAt,
            shouldWrite: canWrite && hadLedgerRecord && !ledgerInvalidated,
          }
        }
        const active = u.active_assignments ?? 0
        const nextRow = {
          ...row,
          balance_ccu: u.balance_ccu,
          burn_rate_ccu_per_hour: u.burn_rate_ccu_per_hour,
          active_sessions: active,
          active_hardware: [],
          last_checked_at: new Date(now).toISOString(),
          invalidated: false,
        }
        return { kind: 'full', reason: null, row: nextRow, expectedSeq, expectedCheckedAt, shouldWrite: canWrite }
      } catch (err) {
        return {
          kind: 'failed', reason: errorReason(err, binding),
          row: { ...row, active_sessions: null, burn_rate_ccu_per_hour: null, active_hardware: [], invalidated: true },
          expectedSeq, expectedCheckedAt,
          shouldWrite: canWrite && hadLedgerRecord && !ledgerInvalidated,
        }
      }
    }

    // Light probe found an active session: persist busy state immediately, then try usage with remaining budget.
    const phase1Row = {
      ...row,
      active_sessions: sess.active_sessions,
      burn_rate_ccu_per_hour: null,
      active_hardware: sanitizeHardware(sess.active_hardware),
      invalidated: true,
    }
    let phase1Commit = null
    if (canWrite) {
      try {
        phase1Commit = await commitObservation({
          id: 'colab', yunnaHome, now, bindingKey: binding.key,
          expectedSeq, expectedCheckedAt, row: phase1Row, checked: false,
        })
      } catch (err) {
        phase1Commit = { status: 'write_failed' }
      }
    }
    if (phase1Commit?.status === 'stale' || phase1Commit?.status === 'binding_changed') {
      return {
        kind: 'partial_busy', reason: null, row: phase1Row,
        expectedSeq, expectedCheckedAt, shouldWrite: false, preCommit: phase1Commit,
      }
    }

    const phase2ExpectedSeq = phase1Commit?.status === 'committed' ? phase1Commit.nextSeq : expectedSeq
    const phase2ExpectedCheckedAt = phase1Row.last_checked_at
    const rem = deadline - Date.now()
    if (rem <= 0) {
      return {
        kind: 'partial_busy', reason: 'probe_timeout', row: phase1Row,
        expectedSeq: phase2ExpectedSeq, expectedCheckedAt: phase2ExpectedCheckedAt,
        shouldWrite: false, preCommit: phase1Commit,
      }
    }
    try {
      const u = await callVerb('usage', rem)
      const fullRow = {
        ...row,
        balance_ccu: u.balance_ccu,
        burn_rate_ccu_per_hour: u.burn_rate_ccu_per_hour,
        active_sessions: Math.max(sess.active_sessions, u.active_assignments ?? 0),
        active_hardware: sanitizeHardware(sess.active_hardware),
        last_checked_at: new Date(now).toISOString(),
        invalidated: false,
      }
      return {
        kind: 'full', reason: null, row: fullRow,
        expectedSeq: phase2ExpectedSeq, expectedCheckedAt: phase2ExpectedCheckedAt,
        shouldWrite: canWrite,
      }
    } catch (err) {
      return {
        kind: 'partial_busy', reason: errorReason(err, binding), row: phase1Row,
        expectedSeq: phase2ExpectedSeq, expectedCheckedAt: phase2ExpectedCheckedAt,
        shouldWrite: false, preCommit: phase1Commit,
      }
    }
  }

  // Full parallel probe: usage and sessions run with independent timeouts and independent parsing.
  const [usageRes, sessRes] = await Promise.allSettled([
    callVerb('usage', timeout),
    callVerb('sessions', timeout),
  ])
  const uOk = usageRes.status === 'fulfilled'
  const sOk = sessRes.status === 'fulfilled'
  const u = uOk ? usageRes.value : null
  const s = sOk ? sessRes.value : null

  if (uOk && sOk) {
    const active = Math.max(s.active_sessions, u.active_assignments ?? 0)
    if (s.suspicious_empty && active === 0 && u.active_assignments == null && u.burn_rate_ccu_per_hour === 0) {
      return {
        kind: 'failed', reason: 'quota_unverified',
        row: { ...row, active_sessions: null, burn_rate_ccu_per_hour: null, active_hardware: [], invalidated: true },
        expectedSeq, expectedCheckedAt,
        shouldWrite: canWrite && hadLedgerRecord && !ledgerInvalidated,
      }
    }
    const nextRow = {
      ...row,
      balance_ccu: u.balance_ccu,
      burn_rate_ccu_per_hour: u.burn_rate_ccu_per_hour,
      active_sessions: active,
      active_hardware: active > 0 ? sanitizeHardware(s.active_hardware) : [],
      last_checked_at: new Date(now).toISOString(),
      invalidated: false,
    }
    return { kind: 'full', reason: null, row: nextRow, expectedSeq, expectedCheckedAt, shouldWrite: canWrite }
  }

  const sBusy = sOk && s.active_sessions > 0
  const uBusy = uOk && ((u.active_assignments ?? 0) > 0 || u.burn_rate_ccu_per_hour > 0)
  if (sBusy || uBusy) {
    const failErr = sessRes.status === 'rejected' ? sessRes.reason
      : usageRes.status === 'rejected' ? usageRes.reason : null
    const partialRow = {
      ...row,
      balance_ccu: uOk ? u.balance_ccu : row.balance_ccu,
      burn_rate_ccu_per_hour: uOk ? u.burn_rate_ccu_per_hour : null,
      active_sessions: sOk ? s.active_sessions : (u.active_assignments ?? null),
      active_hardware: sOk ? sanitizeHardware(s.active_hardware) : [],
      invalidated: true,
    }
    return {
      kind: 'partial_busy', reason: errorReason(failErr, binding),
      row: partialRow, expectedSeq, expectedCheckedAt, shouldWrite: canWrite,
    }
  }

  // Sessions failed with usage=0, or both failed: never synthesize zero/idle.
  const primaryErr = sessRes.status === 'rejected' ? sessRes.reason
    : usageRes.status === 'rejected' ? usageRes.reason : null
  const failedRow = {
    ...row,
    active_sessions: null,
    burn_rate_ccu_per_hour: null,
    active_hardware: [],
    invalidated: true,
  }
  return {
    kind: 'failed', reason: errorReason(primaryErr, binding),
    row: failedRow, expectedSeq, expectedCheckedAt,
    shouldWrite: canWrite && hadLedgerRecord && !ledgerInvalidated,
  }
}

async function probeFlow({
  binding, row, now, refresh, isPostflight, execRun, timeout,
  expectedSeq, expectedCheckedAt, hadLedgerRecord, ledgerInvalidated, canWrite,
}) {
  if (!refresh && !isPostflight && canSkip('flow', row, now)) {
    return { kind: 'ledger', reason: null, row, expectedSeq, expectedCheckedAt, shouldWrite: false }
  }
  const limit = timeout === PROBE_TIMEOUT_MS ? FLOW_PROBE_TIMEOUT_MS : timeout
  try {
    const [bin, argv] = boundCommand('flow', binding, 'credits')
    const parsed = parseFlow(await boundedProbe(signal => execRun(bin, argv, signal), limit))
    const nextRow = { ...row, ...parsed, last_checked_at: new Date(now).toISOString(), invalidated: false }
    if (valid(row.balance_credits) && parsed.balance_credits < row.balance_credits) {
      nextRow.last_spent_at = new Date(now).toISOString()
    }
    return {
      kind: 'full', reason: null, row: nextRow, expectedSeq, expectedCheckedAt,
      shouldWrite: canWrite, newCredits: parsed.balance_credits,
    }
  } catch (err) {
    return {
      kind: 'failed', reason: errorReason(err, binding),
      row: { ...row, invalidated: true },
      expectedSeq, expectedCheckedAt,
      shouldWrite: canWrite && hadLedgerRecord && !ledgerInvalidated,
    }
  }
}

export async function readCloudQuota({
  yunnaHome, now, refresh = false, postflight = null, run = runCommand, timeout = PROBE_TIMEOUT_MS,
  only = null, fixed = null, enabled = ['colab', 'flow'],
}) {
  const execRun = run === runCommand ? runCommandOutput : run
  let ledger = {}
  let cache_error = null
  try {
    ledger = await loadQuotaLedger(yunnaHome)
  } catch (err) {
    cache_error = 'ledger_unreadable'
  }
  const providers = only ? [only] : enabled
  const bindings = providers.map(id => fixed ?? cloudBinding(id, ledger))

  const settled = await Promise.all(providers.map(async (id, i) => {
    const binding = bindings[i]
    const record = ledger[id] ?? {}
    const row = ledgerRow(id, record)
    const expectedSeq = seqOf(record)
    const expectedCheckedAt = typeof record.last_checked_at === 'string' ? record.last_checked_at : null
    const hadLedgerRecord = Boolean(ledger[id])
    const ledgerInvalidated = Boolean(ledger[id]?.invalidated)
    // A recorded balance belongs to the binding that actually produced it.
    if ((record.checked_binding ?? 'unbound') !== binding.key) {
      row.invalidated = true
      row.last_checked_at = null
      if ('balance_ccu' in row) {
        row.balance_ccu = row.active_sessions = row.burn_rate_ccu_per_hour = null
        row.active_hardware = []
      } else {
        row.balance_credits = row.last_spent_at = null
      }
    }

    const canWrite = Boolean(binding.key) && !cache_error
    const isPostflight = postflight === id
    const strict = refresh || isPostflight

    let probe
    if (cache_error && !fixed) {
      probe = { kind: 'failed', reason: 'quota_unverified', row: { ...row, invalidated: true }, expectedSeq, expectedCheckedAt, shouldWrite: false }
    } else if (binding.mode === 'invalid') {
      probe = { kind: 'failed', reason: 'invalid_binding', row: { ...row, invalidated: true }, expectedSeq, expectedCheckedAt, shouldWrite: false }
    } else if (id === 'colab') {
      probe = await probeColab({
        binding, row, yunnaHome, now, refresh, isPostflight, execRun, timeout,
        expectedSeq, expectedCheckedAt, hadLedgerRecord, ledgerInvalidated, canWrite,
      })
    } else {
      probe = await probeFlow({
        binding, row, now, refresh, isPostflight, execRun, timeout,
        expectedSeq, expectedCheckedAt, hadLedgerRecord, ledgerInvalidated, canWrite,
      })
    }

    const online = probe.kind === 'full' || probe.kind === 'ledger' || probe.kind === 'light_idle'
    const source = probe.kind === 'full' ? 'cli' : (probe.kind === 'ledger' || probe.kind === 'light_idle') ? 'ledger' : 'unverified'
    const pool = {
      ...probe.row,
      id,
      label: id === 'colab' ? 'Colab' : 'Flow',
      online,
      binding: publicBinding(binding),
      source,
      reason: online ? null : (probe.reason ?? 'quota_unverified'),
      skip_preflight: id === 'flow' && online && canSkip(id, probe.row, now),
      postflight_required: true,
      postflight_confirmed: false,
    }

    let localError = null
    if (probe.preCommit) {
      if (probe.preCommit.status === 'binding_changed') {
        localError = 'binding_changed'
        pool.online = false
        pool.source = 'unverified'
        pool.reason = 'quota_unverified'
        pool.skip_preflight = false
      } else if (probe.preCommit.status === 'stale') {
        localError = applyStaleResolution({
          id, pool, latestRec: probe.preCommit.latestRec,
          latestConfig: probe.preCommit.latestConfig, strict, now,
        })
      } else if (probe.preCommit.status === 'write_failed') {
        localError = 'ledger_write_failed'
      } else if (probe.preCommit.status === 'committed') {
        applyLatestConfig(id, pool, probe.preCommit.latestConfig, probe.preCommit.mergedObserved, now)
      }
    }

    if (probe.shouldWrite) {
      try {
        const res = await commitObservation({
          id, yunnaHome, now, bindingKey: binding.key,
          expectedSeq: probe.expectedSeq, expectedCheckedAt: probe.expectedCheckedAt,
          row: probe.row, checked: probe.kind === 'full', newCredits: probe.newCredits ?? null,
        })
        if (res.status === 'binding_changed') {
          localError = 'binding_changed'
          pool.online = false
          pool.source = 'unverified'
          pool.reason = 'quota_unverified'
          pool.skip_preflight = false
          pool.postflight_confirmed = false
        } else if (res.status === 'stale') {
          localError = applyStaleResolution({
            id, pool, latestRec: res.latestRec, latestConfig: res.latestConfig, strict, now,
          })
        } else if (res.status === 'committed') {
          applyLatestConfig(id, pool, res.latestConfig, res.mergedObserved, now)
          pool.postflight_confirmed = Boolean(isPostflight && probe.kind === 'full' && isIdle(id, pool))
        }
      } catch (err) {
        localError = 'ledger_write_failed'
        pool.postflight_confirmed = false
      }
    } else if (probe.kind === 'light_idle' && canWrite) {
      // No disk write needed, but re-check ledger to ensure a concurrent writer did not mark Colab busy or rebind.
      try {
        const latest = await loadQuotaLedger(yunnaHome)
        if (cloudBinding(id, latest).key !== binding.key) {
          localError = 'binding_changed'
          pool.online = false
          pool.source = 'unverified'
          pool.reason = 'quota_unverified'
        } else {
          const latestRec = latest[id] ?? {}
          const latestConfig = ledgerRow(id, latestRec)
          applyLatestConfig(id, pool, latestConfig, null, now)
          if (seqOf(latestRec) > expectedSeq) {
            localError = applyStaleResolution({ id, pool, latestRec, latestConfig, strict, now })
          }
        }
      } catch (err) {
        localError = 'ledger_unreadable'
      }
    } else if (isPostflight && probe.kind === 'full' && !canWrite) {
      pool.postflight_confirmed = false
    }

    return { pool, localError }
  }))

  const pools = settled.map(entry => entry.pool)
  if (!cache_error) {
    cache_error = settled.find(entry => entry.localError)?.localError ?? null
  }
  return { pools, cache_error }
}
