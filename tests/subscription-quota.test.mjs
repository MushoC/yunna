import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { parseResetDescription, probeSubscriptionQuota } from '../server/collectors/subscription-quota-probe.mjs'
import { API_PATHS, SUBSCRIPTION_QUOTA_PROVIDERS, assertRouteResponse } from '../server/contracts/api-contract.mjs'
import { openHostDb } from '../server/core-db/host-db.mjs'
import { startYunnaStack } from '../server/index.mjs'
import { WEEK_MS, isWeeklyWindow, weeklyWindowStart } from '../server/lib/quota-window.mjs'
import { createQuotaKvReader, projectSubscriptionQuota, readQuotaEntries } from '../server/projections/subscription-quota.mjs'
import { createSubscriptionQuota } from '../server/subscription-quota.mjs'

const now = Date.UTC(2026, 11, 23, 12)
const iso = ms => new Date(ms).toISOString()
const spec = id => SUBSCRIPTION_QUOTA_PROVIDERS.find(p => p.id === id)
const win = (end = now + 86_400_000, used_percent = 42) => ({
  key: 'week', label: 'Weekly', used_percent, window_minutes: 10080, resets_at: iso(end),
})
const reading = () => ({ status: 'ok', windows: [win()] })
const event = (source_app, fields = {}) => ({
  source_app, source_kind: 'cli', kind: 'llm.call', billing_source: 'subscription',
  ts_ms: now, tokens_in: 1, cost_usd: 1, ...fields,
})
const byId = (snapshot, id) => snapshot.providers.find(p => p.provider === id)
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-quota-'))

async function stack(t, probe, { clock = () => now, seed = undefined, hostId = 'book' } = {}) {
  const home = tmp()
  if (seed) {
    const db = openHostDb({ dbPath: path.join(home, 'host.db'), hostId: 'book' })
    try { seed(db) } finally { db.close() }
  }
  const app = await startYunnaStack({
    homeDir: home, yunnaHome: home, hostId, watch: false, port: 0,
    probes: { now: clock, networkPricing: false, allowSystemHostProbe: false, probeSubscriptionQuota: probe },
  })
  t.after(async () => {
    if (app.hostDb.db.isOpen) await app.close()
    fs.rmSync(home, { recursive: true, force: true })
  })
  return app
}

function engine(t, fetcher, clock = () => now) {
  const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'book' })
  const controls = []
  const quota = createSubscriptionQuota({ hostDb, fetcher, clock, publishControl: frame => controls.push(frame) })
  t.after(async () => { await quota.close(); hostDb.close() })
  return { hostDb, quota, controls }
}

test('weekly windows use the correct subscription, ignore expired readings and preserve reset precision', () => {
  assert.ok(isWeeklyWindow({ label: 'WEEKLY' }, spec('codex')))
  assert.ok(isWeeklyWindow({ window_minutes: 10080 }, spec('kimi')))
  assert.ok(!isWeeklyWindow(win(), spec('antigravity')))
  const gemini = { ...win(now + 1), label: 'Gemini weekly' }
  assert.ok(isWeeklyWindow(gemini, spec('antigravity')))
  assert.equal(weeklyWindowStart([win(now, 99), gemini], spec('antigravity'), now), now + 1 - WEEK_MS)
  assert.equal(weeklyWindowStart([win(now, 99), win(now + 9, 30), win(now + 12, 52)], spec('claude'), now), now + 12 - WEEK_MS)
  assert.equal(weeklyWindowStart([win(now)], spec('claude'), now), null)
  assert.equal(parseResetDescription('Resets Dec 23 at 8am (America/Los_Angeles) · day 3 of 7', now), '2026-12-23T16:00:00.000Z')
  assert.equal(parseResetDescription('Jan 2 at 7:15am (UTC)', now), '2027-01-02T07:15:00.000Z')
  assert.equal(parseResetDescription('Mar 8 2026 at 2:30am (America/Los_Angeles)', now), null)
  assert.equal(parseResetDescription('3pm (Invalid/Zone)', now), null)
})

test('weekly totals deduplicate globally, prefer the source app, and price only grouped uncosted calls', t => {
  const host = openHostDb({ dbPath: ':memory:', hostId: 'book' })
  t.after(() => host.close())
  const start = now - WEEK_MS + 86_400_000
  const attrs = { message_id: 'same-message', request_id: 'same-request' }
  const uncosted = { cost_usd: null, model: 'fixture', provider: 'anthropic' }
  host.appendEventsBatch([
    event('claude_code', { ts_ms: start - 1, attrs }),
    event('claude_cli', { ts_ms: start, attrs, cost_usd: 100 }),
    event('claude_code', { ...uncosted, ts_ms: start, tokens_in: 5 }),
    event('claude_cli', { ...uncosted, cost_usd: 0, tokens_in: 3 }),
    event('claude_cli', { ...uncosted, cost_usd: -1, tokens_in: 2, tokens_cache_wr: 3 }),
    event('claude_cli', { ...uncosted, origin_host: 'peer', cost_usd: 4, tokens_in: 1000 }),
    event('claude_cli', { ...uncosted, model: 'missing' }),
    event('claude_code', { billing_source: 'proxied_dedup' }),
    event('claude_code', { billing_source: 'api_key' }),
    event('claude_code', { ts_ms: now + 1 }),
    event('custom', { provider: 'openai', cost_usd: 2 }),
    event('antigravity', { provider: 'anthropic', ts_ms: now - 1, cost_usd: 3, raw_ref: { agy_db: 'one#same' } }),
    event('antigravity', { provider: 'anthropic', cost_usd: 99, raw_ref: { agy_db: 'copy#same' } }),
    event('kimi_cli', { ts_ms: now - WEEK_MS - 1 }),
    event('kimi_cli', { ts_ms: now - WEEK_MS, ...uncosted, model: 'missing' }),
  ])
  const groups = []
  const pricingService = { priceUsage(model, usage) {
    assert.equal(arguments.length, 2)
    if (model !== 'fixture') return { usd: null }
    groups.push([usage.tokens_in, usage.tokens_cache_wr])
    return { usd: usage.tokens_in + (usage.tokens_cache_wr ?? 0) }
  } }
  host.db.exec('PRAGMA query_only = ON')
  const snapshot = projectSubscriptionQuota({
    db: host.db, hostId: host.hostId, pricingService, nowMs: now,
    entries: {
      claude: { provider: 'claude', ...reading(), fetched_at_ms: now },
      kimi: { provider: 'kimi', ...reading(), windows: [win(now - 10_000)], fetched_at_ms: now - 11_000 },
    },
  })
  assert.deepEqual(groups, [[8, null], [2, 3]])
  const c = byId(snapshot, 'claude')
  assert.deepEqual([c.weekly_calls, c.weekly_est_usd, c.weekly_unpriced_calls, c.window_start_ms], [5, 17, 1, start])
  assert.equal(byId(snapshot, 'codex').weekly_est_usd, 2)
  assert.equal(byId(snapshot, 'antigravity').weekly_est_usd, 3)
  const k = byId(snapshot, 'kimi')
  assert.ok(k.expired && k.windows[0].expired)
  assert.deepEqual([k.weekly_calls, k.weekly_est_usd, k.weekly_unpriced_calls], [1, null, 1])
  assert.deepEqual([k.window_kind, k.window_start_ms], ['rolling_7d', now - WEEK_MS])
})

test('commit notifications only refresh new local subscription calls in the last ten minutes, with a per-provider cooldown', async t => {
  const calls = []
  let time = now
  const { hostDb, yunnaServer, pricingService, subscriptionQuota } = await stack(t, async ({ provider }) => {
    calls.push(provider)
    return reading()
  }, { clock: () => time, seed: db => db.appendEventsBatch([event('kimi_cli')]) })
  const price = t.mock.method(pricingService, 'priceUsage', () => ({ usd: 2 }))
  const commit = async rows => {
    hostDb.appendEventsBatch(rows)
    yunnaServer.onEventsCommitted()
    await turn()
  }
  await yunnaServer.syncEngine.applyIncomingDelta([event('codex_cli', { origin_host: 'peer', origin_seq: 1 })])
  await commit([
    event('claude_code', { ts_ms: now - 600_001 }),
    event('codex_cli', { billing_source: 'api_key' }), event('kimi_cli', { kind: 'turn.user' }),
  ])
  assert.deepEqual(calls, [])
  await commit([event('claude_code', { ts_ms: now - 600_000, cost_usd: 0, model: 'fixture' }), event('claude_cli')])
  assert.deepEqual(calls, ['claude'])
  assert.equal(price.mock.callCount(), 0, 'publishing quota.updated must not aggregate or price usage')
  assert.equal(byId(subscriptionQuota.getSnapshot(), 'claude').weekly_est_usd, 4)
  assert.equal(price.mock.callCount(), 1)
  time += 299_999
  await commit([event('claude_code')])
  time++
  yunnaServer.onEventsCommitted()
  assert.deepEqual(calls, ['claude'])
  await commit([event('antigravity', { provider: 'anthropic' }), event('other', { provider: 'moonshot' })])
  assert.deepEqual(calls, ['claude', 'antigravity', 'kimi'])
  await commit([event('claude_cli')])
  assert.equal(calls.at(-1), 'claude')
})

test('restored host identity matches quota activity, collector events and the default database origin', async t => {
  const calls = []
  const app = await stack(t, async ({ provider }) => {
    calls.push(provider)
    return reading()
  }, { hostId: null, seed: db => db.pluginKvSet('_system.host', 'host_id', 'prior-stable') })
  const { hostDb, hostId, yunnaServer, subscriptionQuota } = app
  assert.equal(subscriptionQuota.getSnapshot().host_id, hostId)
  hostDb.appendEventsBatch([event('codex_cli', { origin_host: hostId }), event('kimi_cli')])
  yunnaServer.onEventsCommitted()
  await turn()
  assert.deepEqual(calls.sort(), ['codex', 'kimi'])
  assert.equal(hostDb.db.prepare('SELECT COUNT(DISTINCT origin_host) AS n FROM trace_events').get().n, 1)
})

test('rolling GET caches grouped prices only until a timestamp crosses either boundary or the ledger changes', async t => {
  let time = now
  const { endpoint, hostDb, pricingService } = await stack(t, undefined, { clock: () => time })
  const call = ts_ms => event('codex_cli', { ts_ms, model: 'fixture', cost_usd: 0 })
  hostDb.appendEventsBatch([call(now - WEEK_MS + 2), call(now), call(now + 5)])
  const price = t.mock.method(pricingService, 'priceUsage', (_model, usage) => ({ usd: usage.tokens_in }))
  async function check(offset, calls, priced) {
    time = now + offset
    const response = await fetch(endpoint.url + API_PATHS.subscriptionQuota)
    const entry = byId(await response.json(), 'codex')
    assert.equal(entry.window_start_ms, time - WEEK_MS)
    assert.equal(entry.weekly_calls, calls)
    assert.equal(entry.weekly_est_usd, calls)
    assert.equal(price.mock.callCount(), priced)
  }
  await check(0, 2, 1)
  await check(2, 2, 1)
  await check(3, 1, 2)
  await check(5, 2, 3)
  hostDb.appendEventsBatch([call(now + 1)])
  await check(5, 3, 4)
})

test('HTTP open is nonblocking, concurrent refreshes share work and the route rejects bad providers', async t => {
  const gate = Promise.withResolvers()
  const providers = SUBSCRIPTION_QUOTA_PROVIDERS.map(p => p.id)
  let time = now
  const calls = []
  const { endpoint } = await stack(t, async ({ provider }) => {
    calls.push(provider)
    await gate.promise
    return reading()
  }, { clock: () => time })
  const get = async (trigger = false) => assertRouteResponse('quota.subscriptions', await (await fetch(
    endpoint.url + API_PATHS.subscriptionQuota + (trigger ? '?trigger_refresh=1' : ''), { signal: AbortSignal.timeout(3000) })).json())
  const post = body => fetch(endpoint.url + API_PATHS.subscriptionQuotaRefresh, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  try {
    for (const bad of [{ provider: 'bad' }, { provider: null }, { provider: 1 }, [], null]) {
      assert.equal((await post(bad)).status, 400)
    }
    assert.ok((await get()).providers.every(p => !p.refreshing))
    assert.deepEqual(calls, [])
    const open = await get(true)
    assert.ok(open.providers.every(p => p.refreshing && p.status === 'pending'))
    await get(true)
    assert.deepEqual(calls, providers)
  } finally {
    gate.resolve()
  }
  await turn()
  assert.ok((await get(true)).providers.every(p => p.windows[0].used_percent === 42 && !p.refreshing))
  time += 299_999
  await get(true)
  assert.deepEqual(calls, providers)
  time++
  await get(true)
  assert.deepEqual(calls, [...providers, ...providers])
  assert.equal((await post(undefined)).status, 200)
  assert.deepEqual(calls, [...providers, ...providers, ...providers])
})

test('disabled stacks never invoke a CLI, but still calculate synced usage', async t => {
  const { hostDb, yunnaServer, subscriptionQuota } = await stack(t, undefined)
  hostDb.appendEventsBatch([event('codex_cli')])
  yunnaServer.onEventsCommitted()
  const snapshot = await subscriptionQuota.refresh()
  assert.equal(snapshot.disabled, true)
  assert.ok(snapshot.providers.every(p => p.status === 'disabled' && p.error_code === 'disabled' && !p.refreshing))
  assert.equal(byId(snapshot, 'codex').weekly_calls, 1)
  assert.equal(hostDb.pluginKvGet('_system.quota', 'snapshot'), null)
})

test('startup isolates corrupt entries and tolerates invalid JSON and a missing cache table', async t => {
  const good = { provider: 'codex', ...reading(), stale: false, fetched_at_ms: now }
  const bad = { ...good, provider: 'claude', windows: [{ ...win(), used_percent: '42' }] }
  const warnings = t.mock.method(console, 'warn', () => {})
  const app = await stack(t, reading, { seed: db => db.pluginKvSet('_system.quota', 'snapshot',
    { schema_version: 1, providers: { codex: good, claude: bad } }) })
  const snapshot = app.subscriptionQuota.getSnapshot()
  assert.equal(byId(snapshot, 'codex').windows[0].used_percent, 42)
  assert.equal(byId(snapshot, 'claude').status, 'pending')
  assert.match(warnings.mock.calls[0].arguments[0], /claude/)
  const empty = await stack(t, reading, { seed: db => db.db.prepare('INSERT INTO plugin_kv VALUES(?, ?, ?, ?)').run(
    '_system.quota', 'snapshot', '{broken', now) })
  assert.ok(empty.subscriptionQuota.getSnapshot().providers.every(p => p.status === 'pending'))
  const host = openHostDb({ dbPath: ':memory:', hostId: 'book' })
  try {
    host.db.exec('DROP TABLE plugin_kv; PRAGMA query_only = ON')
    assert.deepEqual(readQuotaEntries(createQuotaKvReader(host.db)), {})
  } finally { host.close() }
})

test('single flight, redaction before truncation, and a failed attempt never rejuvenates the last successful reading', async t => {
  const key = ['sk', 'ABCDEFGHIJKLMNOPQRSTUVWX123456'].join('-')
  const home = ['', 'Users', 'private-user', 'workspace'].join('/')
  const colored = key.slice(0, 10) + '\u001b[0m' + key.slice(10)
  const raw = `dev@example.org ${home} ${colored} `.padEnd(228, 'y') + ' ' + key
  const gate = Promise.withResolvers()
  let time = now
  let calls = 0
  const { quota, hostDb, controls } = engine(t, async () => {
    if (++calls === 1) { await gate.promise; return { ...reading(), plan: raw } }
    throw new Error(raw)
  }, () => time)
  const refresh = () => quota.refresh({ provider: 'claude' })
  const pending = Promise.all([refresh(), refresh(), refresh()])
  assert.equal(calls, 1)
  assert.equal(byId(quota.getSnapshot(), 'claude').refreshing, true)
  gate.resolve()
  await pending
  assert.equal(controls.length, 1)
  assert.deepEqual(controls[0].data, { observed_at_ms: now, providers: ['claude'] })
  time += 400_000
  const p = byId(await refresh(), 'claude')
  assert.equal(p.stale, true)
  assert.equal(p.error_code, 'probe_failed')
  assert.equal(p.snapshot_age_ms, 400_000)
  assert.equal(p.windows[0].used_percent, 42)
  assert.equal(quota.markDirty('claude'), false)
  const { claude } = hostDb.pluginKvGet('_system.quota', 'snapshot').providers
  for (const field of [claude.plan, claude.detail]) {
    assert.ok(field.length <= 240)
    assert.match(field, /REDACTED_EMAIL.*~\/workspace.*REDACTED_SECRET/)
    assert.doesNotMatch(field, /private-user|ABCDEF|dev@example/)
  }
})

test('an explicit logout beats a numeric CLI window and network errors never claim logout', async t => {
  const { logs, replies, install, probe } = fakeCli(t)
  install('tools', 'CodexBarCLI')
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(probe('claude', {}, controller.signal), { name: 'AbortError' })
  assert.equal(logs.length, 0)
  replies.push(
    { data: { provider: 'claude', auth_status: 'logged_out', usage: { primary: { usedPercent: 0 } } } },
    { code: 1, chunks: ['Please sign in'] },
    { code: 1, stderr: 'Network error during /login', chunks: [] },
  )
  const signedOut = await probe('claude')
  assert.equal(signedOut.error_code, 'logged_out')
  assert.deepEqual(signedOut.windows, [])
  assert.equal((await probe('claude')).auth_status, 'logged_out')
  assert.equal((await probe('claude')).error_code, 'probe_failed')
})

test('CodexBar login diagnostics survive generic stderr or a generic JSON error', async t => {
  const { replies, install, probe } = fakeCli(t)
  install('tools', 'CodexBarCLI')
  replies.push(
    { code: 1, data: { provider: 'claude', error: { message: 'Claude Code is signed out.' } } },
    { code: 1, data: { provider: 'codex', error: 'No usage' }, stderr: 'Codex account authentication required to read rate limits' },
    { code: 1, chunks: ['Authentication required'], stderr: 'CLI failed' },
    { data: { provider: 'claude', usage: {} }, stderr: 'Claude Code is signed out.' },
  )
  for (const id of ['claude', 'codex', 'codex', 'claude']) assert.equal((await probe(id)).error_code, 'logged_out')
})

test('logout survives timeouts and probe failures until a valid reading arrives', async t => {
  const steps = [reading(), { error_code: 'logged_out' }, { error_code: 'timeout' }, { error_code: 'probe_failed' }, reading()]
  const { quota } = engine(t, () => steps.shift())
  const refresh = async () => byId(await quota.refresh({ provider: 'codex' }), 'codex')
  assert.equal((await refresh()).windows[0].used_percent, 42)
  for (let i = 0; i < 3; i++) {
    const p = await refresh()
    assert.deepEqual([p.error_code, p.auth_status, p.stale], ['logged_out', 'logged_out', true])
  }
  const ok = await refresh()
  assert.deepEqual([ok.error_code, ok.auth_status, ok.stale], [null, undefined, false])
})

test('one reset at the earliest future boundary + 5s, no periodic polling, shutdown cancels the next timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now })
  let calls = 0
  const { quota } = engine(t, async () => {
    calls++
    return { status: 'ok', windows: [win(now - 1), win(now + 20_000), win(now + 1000)] }
  }, Date.now)
  await quota.refresh({ provider: 'codex' })
  t.mock.timers.tick(5999)
  assert.equal(calls, 1)
  t.mock.timers.tick(1)
  await turn()
  assert.equal(calls, 2)
  await quota.close()
  t.mock.timers.tick(WEEK_MS)
  assert.equal(calls, 2)
})

test('a refresh that still reports the old window during reset grace cannot cancel the scheduled retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now })
  let calls = 0
  const { quota, controls } = engine(t, async () => {
    calls++
    return { status: 'ok', windows: [win(now + 1000)] }
  }, Date.now)
  await quota.refresh({ provider: 'codex' })
  t.mock.timers.tick(1000)
  assert.equal(byId(await quota.refresh({ provider: 'codex' }), 'codex').expired, true)
  t.mock.timers.tick(5000)
  await turn()
  assert.equal(calls, 3)
  assert.equal(controls.length, 3)
  t.mock.timers.tick(WEEK_MS)
  assert.equal(calls, 3)
})

test('stack close waits for the probe to exit before closing SQLite, with no late writes', async t => {
  const home = tmp()
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const finishing = Promise.withResolvers()
  let aborted = false
  const app = await startYunnaStack({
    yunnaHome: home, homeDir: home, hostId: 'book', watch: false, port: 0,
    probes: { networkPricing: false, allowSystemHostProbe: false, probeSubscriptionQuota: async ({ signal }) => {
      signal.addEventListener('abort', () => { aborted = true }, { once: true })
      await finishing.promise
      return reading()
    } },
  })
  const writes = t.mock.method(app.hostDb, 'pluginKvSet')
  app.subscriptionQuota.markDirty('kimi')
  const done = app.close()
  await turn()
  assert.ok(aborted && app.hostDb.db.isOpen)
  finishing.resolve()
  await done
  assert.equal(app.hostDb.db.isOpen, false)
  assert.equal(writes.mock.callCount(), 0)
})

function fakeCli(t) {
  const home = tmp()
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const logs = []
  const replies = []
  const env = { HOME: home, PATH: path.join(home, 'tools') }
  const install = (...names) => {
    const bin = path.join(home, ...names) + (process.platform === 'win32' ? '.exe' : '')
    fs.mkdirSync(path.dirname(bin), { recursive: true })
    fs.writeFileSync(bin, '', { mode: 0o700 })
    return bin
  }
  const launch = (bin, args, { env }) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
    const signals = []
    const reply = replies.shift()
    logs.push({ bin, args, env, signals })
    const exit = (code, signal) => {
      child.exitCode = code
      child.signalCode = signal
      child.stdout.end()
      child.stderr.end()
      setImmediate(() => child.emit('close', code, signal))
    }
    child.kill = signal => {
      signals.push(signal)
      if (!reply.ignoreTerm || signal !== 'SIGTERM') exit(null, signal)
      return true
    }
    setImmediate(() => {
      for (const chunk of reply.chunks ?? [JSON.stringify(reply.data)]) child.stdout.write(chunk)
      child.stderr.write(reply.stderr ?? '')
      if (!reply.hold) exit(reply.code ?? 0, null)
      reply.started?.(child)
    })
    return child
  }
  const probe = (provider, opts = {}, signal = undefined) =>
    probeSubscriptionQuota({ provider, yunnaHome: home, now: new Date(now), signal }, { env, launch, ...opts })
  return { env, logs, replies, install, probe }
}

test('CodexBar resolves overrides, managed and PATH binaries in order, isolates config and parses errors without raw payloads', async t => {
  const { env, logs, replies, install, probe } = fakeCli(t)
  assert.equal((await probe('codex')).error_code, 'not_installed')
  const lower = install('tools', 'codexbar')
  const upper = install('tools', 'CodexBarCLI')
  const managed = install('bin', 'codexbar', 'current', 'CodexBarCLI')
  env.YUNNA_CODEXBAR_BIN = install('custom')
  const usage = {
    loginMethod: 'Max', email: 'hidden@example.org',
    primary: { usedPercent: 8, windowMinutes: 300 },
    secondary: { usedPercent: 42, resetDescription: 'Resets Dec 23 at 8am (America/Los_Angeles)' },
    extraRateWindows: [{ id: 'extra', title: 'Other', window: { usedPercent: 22 } }],
  }
  replies.push({ data: [{ provider: 'claude', usage, rateWindowLabels: { secondary: 'Weekly' } }] },
    { data: { provider: 'codex', error: { message: 'Please log in' } }, code: 1 },
    { data: { provider: 'claude', usage: {} } }, { data: { provider: 'other', usage } })
  const result = await probe('claude')
  assert.equal(result.windows.length, 3)
  assert.equal(result.windows[1].resets_at, '2026-12-23T16:00:00.000Z')
  assert.equal(result.plan, 'Max')
  assert.doesNotMatch(JSON.stringify(result), /hidden@example/)
  assert.equal(logs[0].bin, env.YUNNA_CODEXBAR_BIN)
  assert.deepEqual(logs[0].args, ['usage', '--provider', 'claude', '--source', 'cli', '--format', 'json'])
  assert.equal(logs[0].env.CODEXBAR_CONFIG, path.join(env.HOME, 'codexbar', 'config.json'))
  env.YUNNA_CODEXBAR_BIN = path.join(env.HOME, 'missing')
  assert.equal((await probe('codex')).auth_status, 'logged_out')
  assert.equal(logs[1].bin, managed)
  fs.renameSync(managed, managed + '.old')
  assert.equal((await probe('claude')).error_code, 'no_windows')
  assert.equal(logs[2].bin, upper)
  fs.renameSync(upper, upper + '.old')
  assert.equal((await probe('claude')).error_code, 'probe_failed')
  assert.equal(logs[3].bin, lower)
})

test('agy verifies command support before direct usage, distinguishes Gemini and rejects offline fallback counts', async t => {
  const { logs, replies, install, probe } = fakeCli(t)
  const agy = install('tools', 'agy')
  const bar = install('tools', 'CodexBarCLI')
  const help = { chunks: ['Commands:\n  usage  Show usage\n'] }
  const buckets = [{ remaining_fraction: 0.7, window: 'weekly', reset_time: iso(now + 100) }]
  const groups = [{ name: 'Claude', buckets }, { name: 'Gemini Models', buckets }]
  replies.push(help, { data: { status: 'SUCCESS', command: { name: 'usage', data: { groups } } } },
    help, { code: 1, chunks: [''], stderr: 'Not logged in' },
    { chunks: ['Commands:\n  chat\n'] },
    { data: [{ provider: 'antigravity', source: 'offline', usage: { primary: { usedPercent: 0 } } }] })
  const result = await probe('antigravity')
  assert.deepEqual(logs.map(l => [l.bin, l.args]), [[agy, ['--help']], [agy, ['usage', '--json']]])
  assert.deepEqual(result.windows.map(w => isWeeklyWindow(w, spec('antigravity'))), [false, true])
  assert.equal(result.windows[1].used_percent, 30)
  assert.equal((await probe('antigravity')).auth_status, 'logged_out')
  assert.equal((await probe('antigravity')).error_code, 'probe_failed')
  assert.equal(logs.length, 6)
  assert.equal(logs.at(-1).bin, bar)
  assert.equal(logs.at(-1).env.ANTIGRAVITY_CLI_PATH, agy)
})

test('Kimi direct usage reads only a loopback banner, keeps the token private and reaps the temporary web process', async t => {
  const { logs, replies, install, probe } = fakeCli(t)
  install('tools', 'kimi')
  const bar = install('tools', 'codexbar')
  const banner = { hold: true, chunks: ['Local: \u001b[32mhttp://127.0.0.1:2345/#token=temp', 'orary\u001b[0m\n'] }
  replies.push(banner, banner, { chunks: ['Local: http://example.org:2345/#token=temporary\n'] },
    { data: [{ provider: 'kimi', usage: { primary: { usedPercent: 22, windowMinutes: 10080 } } }] })
  const requests = []
  const request = async (url, options) => {
    requests.push([url, options.redirect, options.headers.authorization])
    return Response.json(requests.length > 1 ? { code: 1, message: 'login required' } : {
      code: 0, data: { kind: 'ok', quota: { usages: { limit7d: { usedRatio: 0.24, resetAt: iso(now + 1) } } } },
    })
  }
  const result = await probe('kimi', { request })
  assert.equal(result.windows[0].used_percent, 24)
  assert.deepEqual(logs[0].args, ['web', '--no-open', '--host', '127.0.0.1', '--port', '0'])
  assert.deepEqual(logs[0].signals, ['SIGTERM'])
  assert.deepEqual(requests[0], ['http://127.0.0.1:2345/api/v1/oauth/usage', 'error', 'Bearer temporary'])
  assert.doesNotMatch(JSON.stringify(result), /temporary/)
  assert.equal((await probe('kimi', { request })).error_code, 'logged_out')
  assert.equal((await probe('kimi', { request })).windows[0].used_percent, 22)
  assert.equal(requests.length, 2)
  assert.equal(logs.at(-1).bin, bar)
  assert.ok(logs.at(-1).args.includes('auto'))
})

test('Kimi retains an over-limit month and expires it independently of the rolling reference and other windows', async t => {
  const { replies, install, probe } = fakeCli(t)
  install('tools', 'kimi')
  replies.push({ hold: true, chunks: ['Local: http://127.0.0.1:2345/#token=temporary\n'] })
  const usages = {
    limit5h: { usedRatio: 0, resetAt: iso(now + 60_000) },
    monthTotal: { usedRatio: 1.15, resetAt: iso(now) }, monthCode: { usedRatio: -1 },
  }
  const request = () => Response.json({ code: 0, data: { kind: 'ok', quota: { usages } } })
  const { quota } = engine(t, () => probe('kimi', { request }))
  const kimi = byId(await quota.refresh({ provider: 'kimi' }), 'kimi')
  assert.deepEqual(kimi.windows.map(w => [w.key, w.used_percent, w.expired]), [['limit5h', 0, false], ['monthTotal', 100, true]])
  assert.deepEqual([kimi.expired, kimi.window_kind, kimi.window_start_ms], [true, 'rolling_7d', now - WEEK_MS])
})

test('CLI inherits only defined proxy variables and a diagnostic cannot expose URL credentials', async t => {
  const { env, logs, replies, install, probe } = fakeCli(t)
  install('tools', 'codexbar')
  const proxy = 'https://fixture:my%40pass@localhost:8888'
  Object.assign(env, { HTTPS_PROXY: proxy, NO_PROXY: 'localhost', all_proxy: 'socks4a://fixture:other@localhost:8080', UNRELATED: 'private' })
  replies.push({ code: 1, chunks: [], stderr: `failed to connect through ${proxy} or ${env.all_proxy}` })
  const { quota, hostDb } = engine(t, () => probe('codex'))
  const p = byId(await quota.refresh({ provider: 'codex' }), 'codex')
  const child = logs[0].env
  assert.deepEqual([child.HTTPS_PROXY, child.NO_PROXY, child.all_proxy], [proxy, 'localhost', env.all_proxy])
  assert.ok(!('UNRELATED' in child) && !('HTTP_PROXY' in child))
  assert.match(p.detail, /REDACTED_SECRET/)
  assert.doesNotMatch(JSON.stringify(hostDb.pluginKvGet('_system.quota', 'snapshot')), /fixture|my%40pass/)
})

test('a hung direct CLI leaves time for CodexBar within the outer deadline', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { logs, replies, install, probe } = fakeCli(t)
  install('tools', 'codexbar')
  for (const [provider, cli] of [['kimi', 'kimi'], ['antigravity', 'agy']]) {
    install('tools', cli)
    const launched = Promise.withResolvers()
    const chunks = cli === 'kimi' ? ['Local: http://127.0.0.1:2345/#token=temporary\n'] : []
    replies.push({ hold: true, chunks, started: launched.resolve },
      { data: { provider, source: 'cli', usage: { primary: { usedPercent: 25 } } } })
    const request = t.mock.fn(() => new Promise(() => {}))
    const pending = probe(provider, { request })
    await launched.promise
    await turn()
    assert.equal(request.mock.callCount(), cli === 'kimi' ? 1 : 0)
    t.mock.timers.tick(20_000)
    assert.deepEqual(logs.at(-1).signals, ['SIGTERM'])
    const result = await pending
    assert.deepEqual([result.status, result.source], ['ok', 'CodexBar'])
  }
})

test('the hard stop releases both pipes even if the CLI never emits close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { replies, install, probe } = fakeCli(t)
  install('tools', 'codexbar')
  const started = Promise.withResolvers()
  replies.push({ hold: true, chunks: [], started: started.resolve })
  const pending = probe('codex', { timeoutMs: 100 })
  const child = await started.promise
  t.mock.method(child, 'kill', () => true)
  t.mock.timers.tick(100)
  t.mock.timers.tick(1000)
  assert.ok(child.stdout.destroyed && child.stderr.destroyed)
  assert.equal((await pending).error_code, 'timeout')
})

for (const mode of ['timeout', 'close']) {
  test(`${mode} reaps a detached grandchild holding stderr within the grace period`, { skip: process.platform === 'win32', timeout: 6000 }, async t => {
    const { install, probe } = fakeCli(t)
    install('tools', 'codexbar')
    const ready = Promise.withResolvers()
    const sleeper = "process.on('SIGTERM', () => {}); console.error(process.pid); setTimeout(() => {}, 4000)"
    const launch = (_bin, _args, options) => {
      const child = spawn(process.execPath, ['-e', `
        require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(sleeper)}],
          { detached: true, stdio: ['ignore', 'ignore', 'inherit'] })
      `], options)
      child.stderr.once('data', chunk => ready.resolve(Number(chunk)))
      return child
    }
    const timeoutMs = mode === 'timeout' ? 600 : 10_000
    const app = await stack(t, ({ provider, signal }) => probe(provider, { launch, timeoutMs }, signal))
    const start = performance.now()
    app.subscriptionQuota.markDirty('codex')
    const pid = await ready.promise
    assert.ok(Number.isInteger(pid) && pid > 1)
    if (mode === 'close') {
      const closing = performance.now()
      await app.close()
      assert.ok(performance.now() - closing < 1500)
    } else {
      const snapshot = await app.subscriptionQuota.refresh({ provider: 'codex' })
      assert.equal(byId(snapshot, 'codex').error_code, 'timeout')
      assert.ok(performance.now() - start < timeoutMs + 1500)
    }
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  })
}

test('timeout and engine abort send TERM, wait a second and wait for close after KILL', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { logs, replies, install, probe } = fakeCli(t)
  install('tools', 'codexbar')
  for (const mode of ['timeout', 'abort']) {
    const launched = Promise.withResolvers()
    replies.push({ chunks: [], hold: true, ignoreTerm: true, started: launched.resolve })
    const { quota, controls } = engine(t, ({ provider, signal }) => probe(provider, { timeoutMs: 200 }, signal))
    const run = quota.refresh({ provider: 'claude' })
    await launched.promise
    const closed = mode === 'abort' ? quota.close() : null
    if (!closed) t.mock.timers.tick(200)
    t.mock.timers.tick(999)
    const { signals } = logs.at(-1)
    assert.deepEqual(signals, ['SIGTERM'])
    t.mock.timers.tick(1)
    assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'])
    const p = byId(await run, 'claude')
    if (closed) {
      await closed
      assert.equal(controls.length, 0)
    } else {
      assert.equal(p.error_code, 'timeout')
    }
  }
})

test('proxy 407 and noisy fallback stderr never override a valid reading or fabricate logout', async t => {
  const { env, replies, install, probe } = fakeCli(t)
  install('tools', 'codexbar')
  Object.assign(env, { HTTPS_PROXY: 'http://user:pa#ss@example.com:8080' })
  replies.push(
    { code: 1, stderr: 'HTTP 407 Proxy Authentication Required via user:pa#ss@example.com:8080\n', data: {} },
    { code: 0, stderr: 'web strategy: not logged in, falling back to cli\n', data: { provider: 'codex', source: 'cli', usage: { primary: { usedPercent: 42 } } } },
  )
  const failed = await probe('codex')
  assert.equal(failed.error_code, 'probe_failed')
  assert.equal(failed.auth_status, undefined)
  assert.match(failed.detail, /REDACTED_SECRET/)
  assert.ok(!failed.detail.includes('pa#ss'))
  assert.ok(!failed.detail.includes('user:'))
  const valid = await probe('codex')
  assert.equal(valid.status, 'ok')
  assert.equal(valid.windows[0].used_percent, 42)
})

test('direct Kimi keeps a valid reading even if the sub-timeout fires during cleanup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { logs, replies, install, probe } = fakeCli(t)
  install('tools', 'kimi')
  const launched = Promise.withResolvers()
  replies.push({ hold: true, ignoreTerm: true, chunks: ['Local: http://127.0.0.1:2345/#token=temporary\n'], started: launched.resolve })
  const response = Promise.withResolvers()
  const pending = probe('kimi', { timeoutMs: 60_000, request: () => response.promise })
  await launched.promise
  response.resolve({
    status: 200, ok: true,
    json: async () => ({ code: 0, data: { kind: 'ok', quota: { usages: { monthTotal: { usedRatio: 0.25, resetAt: '2027-01-05T00:00:00Z' } } } } }),
  })
  for (let i = 0; i < 6 && !logs.at(-1).signals.includes('SIGTERM'); i += 1) await turn()
  assert.deepEqual(logs.at(-1).signals, ['SIGTERM'])
  t.mock.timers.tick(20_000)
  const result = await pending
  assert.equal(result.status, 'ok')
  assert.equal(result.windows[0].key, 'monthTotal')
})

test('direct grok usage --json maps Premium weekly pool and logged_out cleanly', async t => {
  const { replies, install, probe } = fakeCli(t)
  install('tools', 'grok')
  replies.push(
    { code: 0, data: { status: 'ok', plan: 'Premium', period: 'weekly', usedPercent: 12.5, resetsAt: '2027-01-09T04:26:57Z' } },
    { code: 1, stderr: 'Not logged in\n', data: {} },
  )
  const ok = await probe('grok')
  assert.equal(ok.status, 'ok')
  assert.equal(ok.source, 'grok')
  assert.equal(ok.plan, 'Premium')
  assert.equal(ok.windows.length, 1)
  assert.equal(ok.windows[0].key, 'weekly')
  assert.equal(ok.windows[0].used_percent, 12.5)
  assert.equal(ok.windows[0].resets_at, '2027-01-09T04:26:57.000Z')
  const out = await probe('grok')
  assert.equal(out.status, 'error')
  assert.equal(out.auth_status, 'logged_out')
})
