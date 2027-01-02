import { ChildProcess, execFile, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { aborted, promisify } from 'node:util'
import { SUBSCRIPTION_QUOTA_PROVIDERS } from '../contracts/subscription-quota.mjs'
import { redactEgressText } from '../lib/egress-redact.mjs'
import { WEEK_MINUTES } from '../lib/quota-window.mjs'

function isoOrNull(value) {
  if (typeof value !== 'string') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

const MONTHS = Object.freeze({
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
})
const HALF_YEAR_MS = 180 * 24 * 60 * 60 * 1000

function readZonedParts(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    ...(timeZone ? { timeZone } : {}),
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms))
  const get = type => Number(parts.find(p => p.type === type)?.value)
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') }
}

function zonedWallClockCandidatesUtcMs(year, month, day, hour, minute, timeZone) {
  const probe = new Date(Date.UTC(year, month - 1, day))
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return []
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
  const matches = new Set()
  const trySolve = (seed) => {
    let guess = seed
    for (let i = 0; i < 3; i += 1) {
      const p = readZonedParts(guess, timeZone)
      const diff = targetAsUtc - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0)
      if (diff === 0) break
      guess += diff
    }
    const final = readZonedParts(guess, timeZone)
    if (final.year === year && final.month === month && final.day === day && final.hour === hour && final.minute === minute) {
      matches.add(guess)
    }
  }
  try {
    trySolve(targetAsUtc)
    const first = [...matches][0]
    if (first !== undefined) {
      // 夏令时秋回会有两个合法 UTC 时刻（通常差 60m，个别时区 30m），按两侧偏移探测枚举全部解
      for (const delta of [-3600_000, -1800_000, 1800_000, 3600_000]) {
        const cand = first + delta
        const p = readZonedParts(cand, timeZone)
        if (p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute) {
          matches.add(cand)
        }
      }
    } else {
      for (const delta of [-3600_000, 3600_000]) trySolve(targetAsUtc + delta)
    }
    return [...matches].sort((a, b) => a - b)
  } catch (err) {
    if (!(err instanceof RangeError)) throw err
    return []
  }
}

function pickCandidateMs(candidates, refMs) {
  if (candidates.length === 0) return null
  const upcoming = candidates.find(ms => ms >= refMs - 10 * 60_000)
  if (upcoming !== undefined) return upcoming
  return candidates.reduce((best, ms) => (Math.abs(ms - refMs) < Math.abs(best - refMs) ? ms : best))
}

// CodexBarCLI v0.84.0 遇到 Claude `/usage` 行尾附加信息（如 `Resets Dec 23 at 8am (America/Los_Angeles) · day 3 of 7`）
// 时解析失败、不输出 resetsAt，只保留 resetDescription。仅在 resetsAt 缺失时兜底解析明确的时间文本，解析不出回 null。
export function parseResetDescription(text, now = new Date()) {
  if (typeof text !== 'string') return null
  const refMs = now instanceof Date ? now.getTime() : Number(now)
  if (!Number.isFinite(refMs)) return null
  const segments = text.split(/[·•|]/)
  let body = segments[0].trim().replace(/^resets?\s+/i, '').trim()
  let timeZone
  const tzMatch = /\(([^()]+)\)\s*$/.exec(body)
  if (tzMatch) {
    timeZone = tzMatch[1].trim()
    body = body.slice(0, tzMatch.index).trim()
  } else if (segments.slice(1).some(seg => /^\s*\([^()]+\)\s*$/.test(seg))) {
    // 分隔符后出现独立括号时区（如 `Dec 23 at 8am · (UTC)`）时宁可拒收，不丢掉时区静默按本机算
    return null
  }
  const timeMatch = /(?:^|(?:,|\bat)\s+|\s+)(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*$/i.exec(body)
  if (!timeMatch) return null
  let hour = Number(timeMatch[1])
  const minute = timeMatch[2] ? Number(timeMatch[2]) : 0
  const meridiem = timeMatch[3]?.toLowerCase() ?? null
  if (minute > 59) return null
  if (meridiem) {
    if (hour < 1 || hour > 12) return null
    hour = (hour % 12) + (meridiem === 'pm' ? 12 : 0)
  } else if (!timeMatch[2] || hour > 23) {
    return null
  }
  const datePart = body.slice(0, timeMatch.index).replace(/[,\s]+$/, '').replace(/\s+at$/i, '').trim()
  let refParts
  try {
    refParts = readZonedParts(refMs, timeZone)
  } catch (err) {
    if (!(err instanceof RangeError)) throw err
    return null
  }
  if (!datePart) {
    const todayCandidates = zonedWallClockCandidatesUtcMs(refParts.year, refParts.month, refParts.day, hour, minute, timeZone)
    // 春跳当日不存在的本地时刻（如 2:30am）直接回 null，不误顺延到次日
    if (todayCandidates.length === 0) return null
    const todayUpcoming = todayCandidates.find(ms => ms >= refMs - 10 * 60_000)
    if (todayUpcoming !== undefined) return new Date(todayUpcoming).toISOString()
    const next = new Date(Date.UTC(refParts.year, refParts.month - 1, refParts.day + 1))
    const tomorrowCandidates = zonedWallClockCandidatesUtcMs(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), hour, minute, timeZone)
    return tomorrowCandidates.length === 0 ? null : new Date(tomorrowCandidates[0]).toISOString()
  }
  const dateMatch = /^([a-z]+)\s+(\d{1,2})(?:[,\s]+(\d{4}))?$/i.exec(datePart)
  if (!dateMatch) return null
  const month = MONTHS[dateMatch[1].toLowerCase()]
  const day = Number(dateMatch[2])
  if (!month || day < 1 || day > 31) return null
  if (dateMatch[3]) {
    const ms = pickCandidateMs(zonedWallClockCandidatesUtcMs(Number(dateMatch[3]), month, day, hour, minute, timeZone), refMs)
    return ms === null ? null : new Date(ms).toISOString()
  }
  let best = null
  for (const year of [refParts.year, refParts.year + 1, refParts.year - 1]) {
    const ms = pickCandidateMs(zonedWallClockCandidatesUtcMs(year, month, day, hour, minute, timeZone), refMs)
    if (ms === null) continue
    const dist = Math.abs(ms - refMs)
    if (dist <= HALF_YEAR_MS && (best === null || dist < Math.abs(best - refMs))) best = ms
  }
  return best === null ? null : new Date(best).toISOString()
}

// 只把 CLI 明示的未登录当作失效。离线、权限、超时和不认识的格式均保持未知。
function needsLogin(text) {
  if (/timeout|timed out|offline|network (?:error|unreachable|unavailable)|ENOTFOUND|ECONN|断网|网络异常|连接超时/i.test(String(text ?? ''))) return false
  if (/\b(?:407|429|5\d\d|proxy authentication required|too many requests|rate limit(?:ed)?|service unavailable|bad gateway|internal server error)\b|限流|服务暂不可用/i.test(String(text ?? ''))) return false
  return /\b(?:signed out|not (?:logged|signed) in|please (?:log|sign) in|(?:login|authentication) required|unauthenticated|credentials? (?:is |are )?(?:invalid|expired))\b|(?:^|\s)\/login\b|(?:未登录|请登录|登录已过期)/i.test(String(text ?? ''))
}

function sanitizeDetail(detail, proxySecrets = []) {
  if (!detail) return null
  let text = String(detail)
  for (const secret of proxySecrets) text = text.replaceAll(secret, '[REDACTED_SECRET]')
  return redactEgressText(text).text
}

function failure(error_code, detail = null, proxySecrets = []) {
  return {
    status: 'error', error_code, detail: sanitizeDetail(detail, proxySecrets), windows: [],
    ...(error_code === 'logged_out' ? { auth_status: 'logged_out' } : {}),
  }
}

function reading(windows, plan = null) {
  return windows.length ? { status: 'ok', windows, plan } : failure('no_windows')
}

function parsePayload(text) {
  try {
    return JSON.parse(text)
  } catch (err) {
    if (err instanceof SyntaxError) return null
    throw err
  }
}

function fromCodexBar(spec, output, now, proxySecrets = []) {
  const parsed = parsePayload(output.stdout)
  const item = Array.isArray(parsed) ? parsed.find(p => p?.provider === spec.id) : parsed
  if (item?.provider === spec.id && item.auth_status === 'logged_out') return failure('logged_out')
  if (item?.provider !== spec.id || item.error || !output.ok) {
    const detail = item?.provider === spec.id ? item.error?.message ?? item.error ?? output.stderr : output.stderr
    const loginText = needsLogin(detail) ? detail : needsLogin(output.stderr) ? output.stderr : (!parsed && needsLogin(output.stdout)) ? output.stdout : null
    if (loginText !== null) return failure('logged_out', loginText, proxySecrets)
    return failure('probe_failed', detail || 'Invalid CodexBar response', proxySecrets)
  }
  // Offline conversation counts can report a fictitious 0% for Antigravity.
  const agy = spec.cliName === 'agy'
  if (agy && item.source !== 'cli') return failure('probe_failed')
  const usage = item.usage ?? {}
  const ref = Date.parse(usage.updatedAt)
  const windows = []
  function add(key, label, w) {
    if (!Number.isFinite(w?.usedPercent)) return
    windows.push({
      key, label: typeof label === 'string' ? label : null,
      used_percent: Math.min(100, Math.max(0, w.usedPercent)),
      window_minutes: Number.isFinite(w.windowMinutes) && w.windowMinutes > 0 ? w.windowMinutes : null,
      resets_at: isoOrNull(w.resetsAt) ?? parseResetDescription(w.resetDescription, Number.isFinite(ref) ? ref : now),
    })
  }
  const extras = Array.isArray(usage.extraRateWindows) ? usage.extraRateWindows : []
  if (!agy || !extras.some(e => Number.isFinite(e?.window?.usedPercent))) {
    for (const key of ['primary', 'secondary', 'tertiary']) add(key, item.rateWindowLabels?.[key], usage[key])
  }
  for (const e of extras) add(typeof e?.id === 'string' ? e.id : `extra-${windows.length}`, e?.title, e?.window)
  const result = reading(windows, usage.loginMethod)
  return result.status === 'ok' ? result : needsLogin(output.stderr) ? failure('logged_out', output.stderr, proxySecrets) : result
}

async function agyUsage(run) {
  // Some older releases treat an unknown subcommand as a chat prompt.
  const help = await run(['--help'])
  if (!help.ok && needsLogin(help.stderr + '\n' + help.stdout)) return failure('logged_out')
  if (!help.ok || !/^\s*usage(?:\s|$)/m.test(help.stdout + '\n' + help.stderr)) return failure('probe_failed')
  const { ok, stdout, stderr } = await run(['usage', '--json'])
  const payload = parsePayload(stdout)
  if (payload?.auth_status === 'logged_out') return failure('logged_out')
  const groups = payload?.command?.data?.groups
  if (!ok || payload?.status !== 'SUCCESS' || payload.command?.name !== 'usage' || !Array.isArray(groups)) {
    return failure(needsLogin(stderr + '\n' + stdout) ? 'logged_out' : 'probe_failed')
  }
  const windows = []
  for (const group of groups) {
    const name = typeof group?.name === 'string' ? group.name.trim() : ''
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const remaining = bucket?.remaining_fraction
      if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue
      const weekly = bucket.window === 'weekly'
      windows.push({
        key: `agy-${windows.length}`,
        label: weekly && /^gemini(?: models)?$/i.test(name) ? 'Gemini weekly' : [name, bucket.window].filter(Boolean).join(' '),
        used_percent: Number(((1 - remaining) * 100).toFixed(8)),
        window_minutes: weekly ? WEEK_MINUTES : bucket.window === '5h' ? 300 : null,
        resets_at: isoOrNull(bucket.reset_time),
      })
    }
  }
  return reading(windows)
}

async function grokUsage(run) {
  const { ok, stdout, stderr } = await run(['usage', '--json'])
  const payload = parsePayload(stdout)
  if (!ok || payload?.status !== 'ok') {
    return failure(needsLogin(`${stderr}\n${stdout}`) ? 'logged_out' : 'probe_failed')
  }
  const used = Number(payload.usedPercent)
  if (!Number.isFinite(used) || used < 0 || used > 100) return failure('no_windows')
  const period = typeof payload.period === 'string' && payload.period.trim() ? payload.period.trim().toLowerCase() : 'weekly'
  return reading([{
    key: period,
    label: period === 'weekly' ? 'Weekly' : period,
    used_percent: Math.min(100, Math.max(0, used)),
    window_minutes: period === 'weekly' ? WEEK_MINUTES : null,
    resets_at: isoOrNull(payload.resetsAt),
  }], typeof payload.plan === 'string' ? payload.plan : null)
}

const KIMI_WINDOWS = [
  ['limit5h', null, 300], ['limit7d', null, WEEK_MINUTES],
  ['monthTotal', 'Monthly total', null], ['monthCode', 'Monthly code', null],
]

// Wait for a complete token, including a delimiter, across split ANSI banner chunks.
// Neither the banner nor the short-lived credential is a diagnostic.
async function kimiUsage(stream, signal, request) {
  let banner = ''
  for await (const chunk of stream) {
    banner += chunk
    if (banner.length > 8192) break
    const line = /Local:\s+(http:\/\/127\.0\.0\.1:[1-9]\d{0,4})\/#token=([A-Za-z0-9._~-]+)\s/.exec(banner.replace(/\u001b\[[0-9;]*m/g, ''))
    if (!line) continue
    const response = await request(line[1] + '/api/v1/oauth/usage', {
      headers: { authorization: 'Bearer ' + line[2] }, redirect: 'error', signal,
    })
    if (response.status === 401) return failure('logged_out')
    if (!response.ok) return failure('probe_failed')
    const body = await response.json()
    if (body?.auth_status === 'logged_out' || body?.data?.auth_status === 'logged_out') return failure('logged_out')
    if (body?.code !== 0 || body.data?.kind !== 'ok') {
      return failure(needsLogin(body?.data?.message ?? body?.message) ? 'logged_out' : 'probe_failed')
    }
    const usages = body.data.quota?.usages
    const windows = []
    for (const [key, label, window_minutes] of KIMI_WINDOWS) {
      const entry = usages?.[key]
      const ratio = entry?.usedRatio
      if (!Number.isFinite(ratio) || ratio < 0) continue
      windows.push({ key, label, window_minutes, used_percent: Number((Math.min(1, ratio) * 100).toFixed(8)), resets_at: isoOrNull(entry.resetAt) })
    }
    return reading(windows)
  }
  return failure(needsLogin(banner) ? 'logged_out' : 'probe_failed')
}

async function findExecutable(candidates) {
  for (const bin of candidates) {
    if (!bin) continue
    try {
      await fs.access(bin, fs.constants.X_OK)
      if ((await fs.stat(bin)).isFile()) return path.resolve(bin)
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(err.code)) throw err
    }
  }
  return null
}

const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].flatMap(key => [key, key.toLowerCase()])
const PROXY_CRED_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].flatMap(key => [key, key.toLowerCase()])

function proxySecretsOf(env) {
  const secrets = []
  for (const key of PROXY_CRED_KEYS) {
    const raw = env[key]
    if (typeof raw !== 'string' || !raw.includes('@')) continue
    secrets.push(raw)
    const withoutScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    const at = withoutScheme.lastIndexOf('@')
    if (at > 0) secrets.push(withoutScheme.slice(0, at))
  }
  return [...new Set(secrets)].sort((a, b) => b.length - a.length)
}

function commandEnv(env) {
  const home = env.HOME || env.USERPROFILE || os.homedir()
  const dirs = [env.PATH, path.join(home, '.local', 'bin'), path.join(home, '.kimi-code', 'bin'),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
  return {
    PATH: dirs.filter(Boolean).join(path.delimiter), HOME: home, USER: env.USER || path.basename(home),
    SHELL: env.SHELL || '/bin/sh', TERM: 'xterm-256color', LANG: 'en_US.UTF-8',
    ...Object.fromEntries(PROXY_KEYS.filter(key => env[key] !== undefined).map(key => [key, env[key]])),
    ...(process.platform === 'win32' ? { SystemRoot: env.SystemRoot, USERPROFILE: home, LOCALAPPDATA: env.LOCALAPPDATA } : {}),
  }
}

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024
const liveChildren = new Map()
const ownProcessGroup = process.platform !== 'win32'

const runFile = promisify(execFile)
async function processTable() {
  try {
    const { stdout } = await runFile('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,lstart='], {
      env: { LC_ALL: 'C' }, timeout: 150, killSignal: 'SIGKILL',
    })
    const table = new Map()
    for (const [, pid, ppid, pgid, start] of stdout.matchAll(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/gm)) {
      table.set(+pid, { pid: +pid, ppid: +ppid, pgid: +pgid, start: start.trim() })
    }
    return table
  } catch (err) {
    console.warn('[yunna-quota] unable to inspect probe tree', err.code)
    return null
  }
}

function signalProcess(pid, signal) {
  try {
    return process.kill(pid, signal)
  } catch (err) {
    if (err.code !== 'ESRCH') console.warn('[yunna-quota] unable to signal probe process', err.code)
    return false
  }
}

// Capture ancestry before TERM reparents detached CLIs. The original group
// can also hold a pipe after its leader has already exited.
async function captureDescendants(pid) {
  const table = await processTable()
  if (table === null) return null
  const root = table.get(pid)
  if (root && (root.ppid !== process.pid || root.pgid !== pid)) return []
  const family = new Set([pid])
  for (const parent of family) {
    for (const p of table.values()) if (p.ppid === parent || p.pgid === pid) family.add(p.pid)
  }
  family.delete(pid)
  return Array.from(family, id => table.get(id))
}

async function reapDescendants(descendants, deadline) {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    const table = await processTable()
    if (table !== null) {
      descendants = descendants.filter(({ pid, pgid, start }) => {
        const current = table.get(pid)
        return current?.start === start && current.pgid === pgid
      })
    }
    if (!descendants.length) return
    const leaders = new Set(descendants.filter(p => p.pid === p.pgid).map(p => p.pid))
    for (const pid of leaders) signalProcess(-pid, signal)
    for (const p of descendants) if (!leaders.has(p.pgid)) signalProcess(p.pid, signal)
    const until = signal === 'SIGTERM' ? deadline : deadline + 300
    do {
      if (!descendants.some(p => signalProcess(p.pid, 0))) return
      await wait(15)
    } while (performance.now() < until)
  }
}

async function terminate(child, closed) {
  const isolated = ownProcessGroup && child instanceof ChildProcess && child.pid > 1
  const running = () => child.exitCode == null && child.signalCode == null
  const exited = new Promise(resolve => child.once('exit', resolve))
  const waitForExit = () => Promise.race([exited, wait(150, null, { ref: false })])
  const deadline = performance.now() + 1000
  let descendants = []
  const force = setTimeout(() => {
    child.stdout?.destroy()
    child.stderr?.destroy()
    if (isolated && (running() || descendants === null)) {
      if (!signalProcess(-child.pid, 'SIGKILL') && running()) child.kill('SIGKILL')
    } else if (running()) {
      child.kill('SIGKILL')
    }
    closed.resolve()
  }, 1000)
  try {
    descendants = isolated ? await captureDescendants(child.pid) : []
    if (running()) child.kill('SIGTERM')
    if (descendants?.length) {
      if (running()) await waitForExit()
      await reapDescendants(descendants, deadline)
    }
    await closed.promise
    if (isolated && running()) await waitForExit()
  } finally {
    clearTimeout(force)
  }
}

async function execute(bin, args, env, signal, launch, readStream = undefined) {
  signal.throwIfAborted()
  const child = launch(bin, args, { cwd: os.tmpdir(), env, stdio: ['ignore', 'pipe', 'pipe'], detached: ownProcessGroup })
  const closed = Promise.withResolvers()
  liveChildren.set(child, null)
  const stop = () => {
    if (liveChildren.get(child) === null) liveChildren.set(child, terminate(child, closed))
  }
  signal.addEventListener('abort', stop, { once: true })
  child.once('close', code => {
    if (liveChildren.get(child) === null) liveChildren.delete(child)
    closed.resolve(code)
  })
  let error = null
  child.on('error', err => { error = err })
  child.stderr.on('error', err => { error = err; stop() })
  let stderr = ''
  let stdout = ''
  child.stderr.setEncoding('utf8').on('data', chunk => {
    if (stderr.length <= MAX_OUTPUT_BYTES) stderr += chunk
    if (stderr.length > MAX_OUTPUT_BYTES) stop()
  })
  child.stdout.setEncoding('utf8')
  try {
    if (readStream) {
      const result = await Promise.race([readStream(child.stdout), aborted(signal, child)])
      signal.throwIfAborted()
      return !error && result.status !== 'ok' && needsLogin(stderr) ? failure('logged_out') : result
    }
    for await (const chunk of child.stdout) {
      stdout += chunk
      if (stdout.length > MAX_OUTPUT_BYTES) throw new Error('Quota output too large')
    }
    const code = await closed.promise
    signal.throwIfAborted()
    if (error) throw error
    if (stderr.length > MAX_OUTPUT_BYTES) throw new Error('Quota output too large')
    return { ok: code === 0, stdout, stderr }
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
    await liveChildren.get(child)
    liveChildren.delete(child)
  }
}

export async function probeSubscriptionQuota(
  { provider, yunnaHome, now = new Date(), signal = undefined },
  { env = process.env, launch = spawn, request = fetch, timeoutMs = 60_000 } = {},
) {
  const spec = SUBSCRIPTION_QUOTA_PROVIDERS.find(p => p.id === provider)
  if (!spec) throw new RangeError('Invalid subscription provider')
  const childEnv = commandEnv(env)
  const proxySecrets = proxySecretsOf(childEnv)
  const executable = name => process.platform === 'win32' ? name + '.exe' : name
  const onPath = (name, value) => value.split(path.delimiter).filter(Boolean).map(dir => path.join(dir, executable(name)))
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), timeoutMs)
  timer.unref()
  const cancel = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal
  try {
    cancel.throwIfAborted()
    let direct = null
    let cli = null
    if (spec.cliName === 'agy' || spec.cliName === 'kimi' || spec.cliName === 'grok') {
      const candidates = onPath(spec.cliName, childEnv.PATH)
      if (spec.cliName === 'agy' && process.platform === 'darwin') candidates.push('/Applications/Gemini.app/Contents/Helpers/agy')
      cli = await findExecutable(candidates)
      cancel.throwIfAborted()
      if (cli) {
        const deadline = new AbortController()
        const directTimer = setTimeout(() => deadline.abort(), Math.min(20_000, timeoutMs / 3))
        directTimer.unref()
        const directSignal = AbortSignal.any([cancel, deadline.signal])
        try {
          direct = spec.cliName === 'agy'
            ? await agyUsage(args => execute(cli, args, childEnv, directSignal, launch))
            : spec.cliName === 'grok'
              ? await grokUsage(args => execute(cli, args, childEnv, directSignal, launch))
              : await execute(cli, ['web', '--no-open', '--host', '127.0.0.1', '--port', '0'],
                { ...childEnv, KIMI_DISABLE_TELEMETRY: '1', KIMI_CLI_NO_AUTO_UPDATE: '1' },
                directSignal, launch, stream => kimiUsage(stream, directSignal, request))
        } catch (err) {
          if (cancel.aborted) throw err
          direct = failure(deadline.signal.aborted ? 'timeout' : 'probe_failed')
        } finally {
          clearTimeout(directTimer)
        }
        cancel.throwIfAborted()
        if (direct.status === 'ok' || direct.auth_status === 'logged_out') return { ...direct, source: spec.cliName }
      }
      if (spec.cliName === 'grok') return direct ? { ...direct, source: spec.cliName } : failure('not_installed')
    }
    const bin = await findExecutable([
      env.YUNNA_CODEXBAR_BIN, path.join(yunnaHome, 'bin', 'codexbar', 'current', executable('CodexBarCLI')),
      ...onPath('CodexBarCLI', env.PATH ?? ''), ...onPath('codexbar', env.PATH ?? ''),
    ])
    cancel.throwIfAborted()
    if (!bin) return direct ? { ...direct, source: spec.cliName } : failure('not_installed')
    const config = path.join(yunnaHome, 'codexbar', 'config.json')
    await fs.mkdir(path.dirname(config), { recursive: true, mode: 0o700 })
    const output = await execute(bin, ['usage', '--provider', spec.id, '--source', spec.source, '--format', 'json'], {
      ...childEnv, CODEXBAR_CONFIG: config, ...(cli && spec.cliName === 'agy' ? { ANTIGRAVITY_CLI_PATH: cli } : {}),
    }, cancel, launch)
    return { ...fromCodexBar(spec, output, now, proxySecrets), source: 'CodexBar' }
  } catch (err) {
    if (timeout.signal.aborted) return failure('timeout')
    if (signal?.aborted) throw err
    return failure(err.code === 'ENOENT' ? 'not_installed' : 'probe_failed', err.message, proxySecrets)
  } finally {
    clearTimeout(timer)
  }
}
