import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { clearConfigCache, configPath, getConfigWarning, readConfig } from '../server/config.mjs'
import { openHostDb } from '../server/core-db/host-db.mjs'
import { startYunnaStack } from '../server/index.mjs'

async function jsonFetch(url, opts = {}) {
  const res = await fetch(url, opts)
  const data = await res.json()
  return { status: res.status, data }
}

test('End-to-end Hub + Spoke Tailscale delta sync, OTLP ingestion, and topic linking', async () => {
  const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-hub-'))
  const spokeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-spoke-'))
  const fakeUserHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-fakehome-'))

  const fakeProbes = {
    networkPricing: false,
    allowSystemHostProbe: false,
    probeTailscale: async () => ({
      available: false,
      running: false,
      reason: 'probe_disabled_in_test',
      self: null,
      peers: [],
      suggested_hub_urls: [],
    }),
  }

  const hub = await startYunnaStack({
    yunnaHome: hubHome,
    homeDir: fakeUserHome,
    hostId: 'device-hub',
    port: 0,
    bindHost: '127.0.0.1',
    hubMode: true,
    watch: false,
    probes: fakeProbes,
  })
  const spoke = await startYunnaStack({
    yunnaHome: spokeHome,
    homeDir: fakeUserHome,
    hostId: 'device-laptop',
    port: 0,
    bindHost: '127.0.0.1',
    watch: false,
    probes: fakeProbes,
  })

  try {
    assert.ok(typeof hub.syncToken === 'string' && hub.syncToken.length >= 16, 'Hub must persist non-empty syncToken')
    // 1. Pair spoke with hub using hub's generated token
    const pairRes = await jsonFetch(`${spoke.endpoint.url}/api/v1/tailscale/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'spoke',
        hub_url: hub.endpoint.url,
        token: hub.syncToken,
      }),
    })
    assert.equal(pairRes.status, 200)
    assert.equal(pairRes.data.ok, true)

    // 2. Send OTLP trace to Spoke (OpenAI inclusive input tokens -> should normalize net input)
    const nowNs = String(Date.now() * 1_000_000)
    const otlpPayload = {
      resourceSpans: [{
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: 'my-ai-script' } },
          ],
        },
        scopeSpans: [{
          spans: [{
            traceId: '0123456789abcdef0123456789abcdef',
            spanId: '0123456789abcdef',
            name: 'chat gpt-5',
            startTimeUnixNano: nowNs,
            endTimeUnixNano: String(Number(nowNs) + 250_000_000),
            attributes: [
              { key: 'gen_ai.system', value: { stringValue: 'openai' } },
              { key: 'gen_ai.response.model', value: { stringValue: 'gpt-5' } },
              { key: 'gen_ai.usage.input_tokens', value: { intValue: '10000' } },
              { key: 'gen_ai.usage.cache_read.input_tokens', value: { intValue: '7500' } },
              { key: 'gen_ai.usage.output_tokens', value: { intValue: '500' } },
              { key: 'yunna.project_id', value: { stringValue: 'demo-app' } },
              { key: 'yunna.session_id', value: { stringValue: 'sess-laptop-1' } },
            ],
          }],
        }],
      }],
    }

    const otlpRes = await jsonFetch(`${spoke.endpoint.url}/v1/traces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(otlpPayload),
    })
    assert.equal(otlpRes.status, 200)
    assert.equal(otlpRes.data.ingested_events, 1)

    // 3. Trigger Spoke -> Hub delta sync
    const syncRes = await jsonFetch(`${spoke.endpoint.url}/api/v1/sync/now`, { method: 'POST' })
    assert.equal(syncRes.status, 200)
    assert.equal(syncRes.data.ok, true)
    assert.equal(syncRes.data.pushed_inserted, 1)

    // 4. Hub board & usage summary must now contain laptop's event with normalized 75% cache hit rate
    const hubUsage = await jsonFetch(`${hub.endpoint.url}/api/v1/usage/summary?days=7`)
    assert.equal(hubUsage.status, 200)
    assert.equal(hubUsage.data.totals.calls, 1)
    assert.equal(hubUsage.data.totals.tokens_in, 2500)
    assert.equal(hubUsage.data.totals.tokens_cache_rd, 7500)
    assert.ok(Math.abs(hubUsage.data.totals.cache_hit_rate - 0.75) < 1e-6)

    const hubBoard = await jsonFetch(`${hub.endpoint.url}/api/v1/board/summary`)
    assert.equal(hubBoard.status, 200)
    assert.ok(hubBoard.data.known_hosts.includes('device-laptop'))
    assert.equal(hubBoard.data.topics.length, 1)

    // 4b. Trace links travel once: matching digests make an idle round a single handshake
    const syncNow = async () => (await jsonFetch(`${spoke.endpoint.url}/api/v1/sync/now`, { method: 'POST' })).data
    const link = n => ({ from_span_id: `a${n}`, to_span_id: `b${n}`, trace_id: 't', relation: 'forked_from' })
    spoke.hostDb.insertTraceLinks([link(1)])
    assert.equal((await syncNow()).pushed_links_inserted, 1)
    let idle = await syncNow()
    assert.deepEqual([idle.ok, idle.pull_pages, idle.push_pages], [true, 0, 0])
    hub.hostDb.insertTraceLinks([link(2)])
    const fetched = await syncNow()
    assert.deepEqual([fetched.pulled_links_inserted, fetched.push_pages], [1, 0], 'links just pulled are not pushed back')
    idle = await syncNow()
    assert.deepEqual([idle.pull_pages, idle.push_pages], [0, 0])

    // 5. Reject unauthorized sync handshake with wrong token (strict 401)
    const badAuth = await jsonFetch(`${hub.endpoint.url}/api/v1/sync/handshake`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer wrong-token',
      },
      body: JSON.stringify({ host_id: 'intruder', cursors: {} }),
    })
    assert.equal(badAuth.status, 401)

    // 6. Regression checks for timeline, FTS search limit, invalid cursors JSON, and injected homeDir isolation
    const timelineRes = await jsonFetch(`${hub.endpoint.url}/api/v1/sessions/timeline?session_ids=sess-laptop-1&context=1`)
    assert.equal(timelineRes.status, 200)
    assert.ok(Array.isArray(timelineRes.data.segments['sess-laptop-1']))
    assert.equal(timelineRes.data.segments['sess-laptop-1'].length, 1)
    assert.equal(timelineRes.data.flow['sess-laptop-1'].calls, 1)
    assert.equal(timelineRes.data.flow['sess-laptop-1'].context.length, 1)

    const searchRes = await jsonFetch(`${hub.endpoint.url}/api/v1/events/search?q=gpt-5&limit=1`)
    assert.equal(searchRes.status, 200)
    assert.ok(searchRes.data.events.length <= 1)

    const badCursorRes = await jsonFetch(`${hub.endpoint.url}/api/v1/sync/pull?cursors=%7Bbroken`, {
      headers: { Authorization: `Bearer ${hub.syncToken}` },
    })
    assert.equal(badCursorRes.status, 400)
    assert.equal(badCursorRes.data.code, 'YUNNA_SYNC_INVALID_CURSOR')

    const detectRes = await jsonFetch(`${hub.endpoint.url}/api/v1/collectors/detect`)
    assert.equal(detectRes.status, 200)
    assert.ok(detectRes.data.collectors.every(c => c.found === false), 'detectAll must use injected empty homeDir')
  } finally {
    await spoke.close()
    await hub.close()
    fs.rmSync(hubHome, { recursive: true, force: true })
    fs.rmSync(spokeHome, { recursive: true, force: true })
    fs.rmSync(fakeUserHome, { recursive: true, force: true })
  }
})

test('An idle spoke syncs every 4th tick; new events sync on the next tick and an open window on every tick', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-idle-'))
  fs.writeFileSync(configPath(home), JSON.stringify({ sync: { role: 'spoke', interval_ms: 5000, hub_url: 'http://127.0.0.1:1' } }))
  t.mock.timers.enable({ apis: ['setInterval'] })
  const spoke = await startYunnaStack({
    yunnaHome: home, homeDir: home, hostId: 'device-laptop', port: 0, watch: false,
    probes: { networkPricing: false, allowSystemHostProbe: false },
  })
  const { syncEngine, sseHub } = spoke.yunnaServer
  const sync = t.mock.method(syncEngine, 'syncWithPeer', async () => ({ ok: true }))
  const ticks = async n => {
    const before = sync.mock.callCount()
    for (let i = 0; i < n; i += 1) {
      t.mock.timers.tick(5000)
      await new Promise(resolve => setImmediate(resolve))
    }
    return sync.mock.callCount() - before
  }
  const work = () => spoke.hostDb.appendEventsBatch([{ source_kind: 'otlp', source_app: 'x', kind: 'turn.user', actor: 'user', ts_ms: 1 }])
  try {
    work()
    assert.equal(await ticks(9), 3, 'ticks 0, 4 and 8')
    await ticks(1)
    work()
    assert.equal(await ticks(1), 1, 'new local events sync on the next tick')
    assert.equal(await ticks(3), 0)
    let finish = () => {}
    sync.mock.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: true }) }))
    work()
    assert.equal(await ticks(1), 1)
    work()
    assert.equal(await ticks(2), 0, 'one round at a time')
    finish()
    assert.equal(await ticks(2), 1, 'events written during a round go out right after it')
    const view = new AbortController()
    await fetch(`${spoke.endpoint.url}/api/v1/stream`, { signal: view.signal })
    assert.equal(sseHub.stats().active_clients, 1)
    assert.equal(await ticks(6), 6, 'an open window keeps the normal cadence')
    view.abort()
  } finally {
    await spoke.close()
    clearConfigCache(home)
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('Board and usage summaries are reused within a minute until this or another process writes', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-memo-'))
  let clock = Date.UTC(2026, 5, 15, 12)
  const stack = await startYunnaStack({
    yunnaHome: home, homeDir: home, hostId: 'device-laptop', port: 0, watch: false,
    probes: { networkPricing: false, allowSystemHostProbe: false, now: () => clock },
  })
  const call = n => ({ source_kind: 'otlp', source_app: 'x', kind: 'llm.call', actor: 'assistant', ts_ms: clock, session_id: 's', tokens_in: n })
  const read = async () => {
    const board = await jsonFetch(`${stack.endpoint.url}/api/v1/board/summary?window_hours=24`)
    const usage = await jsonFetch(`${stack.endpoint.url}/api/v1/usage/summary?days=1`)
    return [board.data.generated_ms - usage.data.until_ms, board.data.totals.total_tokens, usage.data.totals.tokens_in, usage.data.until_ms]
  }
  const other = openHostDb({ dbPath: stack.hostDb.path, hostId: 'device-laptop' })
  try {
    stack.hostDb.appendEventsBatch([call(10)])
    const start = clock
    assert.deepEqual(await read(), [0, 10, 10, start])
    clock += 30_000
    assert.deepEqual(await read(), [0, 10, 10, start], 'nothing changed: the kept summary is served')
    stack.hostDb.appendEventsBatch([call(5)])
    assert.deepEqual(await read(), [0, 15, 15, clock])
    other.appendEventsBatch([call(7)])
    assert.deepEqual(await read(), [0, 22, 22, clock], 'a write from another process is seen')
    clock += 60_000
    assert.deepEqual(await read(), [0, 22, 22, clock], 'the window moves on after a minute')
  } finally {
    other.close()
    await stack.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('The daemon started by the desktop app closes its database and exits when the app goes away', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-tether-'))
  const probe = http.createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', () => resolve(null)))
  const address = probe.address()
  const port = typeof address === 'object' && address ? address.port : 0
  await new Promise(resolve => probe.close(resolve))
  const childEnv = { ...process.env, HOME: home, USERPROFILE: home }
  delete childEnv.PI_CODING_AGENT_DIR
  const daemon = spawn(process.execPath, ['bin/yunna.mjs', '--no-open', '--parent-stdin', '--home', home, '--port', String(port)], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: childEnv,
  })
  const exited = new Promise(resolve => daemon.once('exit', resolve))
  try {
    await new Promise(resolve => daemon.stdout.once('data', resolve))
    const view = await fetch(`http://127.0.0.1:${port}/api/v1/stream`)
    assert.equal(view.status, 200)
    daemon.stdin.end()
    assert.equal(await Promise.race([exited, sleep(10_000, 'still running', { ref: false })]), 0)
    assert.deepEqual(fs.readdirSync(home).filter(name => /-(wal|shm)$/.test(name)), [])
  } finally {
    daemon.kill('SIGKILL')
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('Corrupt config.json in Hub mode preserves sanitized config_warning on /health & /config', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-corrupt-hub-'))
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-corrupt-home-'))
  try {
    const file = configPath(dir)
    fs.writeFileSync(file, '{ broken json !!!', 'utf8')
    clearConfigCache(dir)

    const hub = await startYunnaStack({
      yunnaHome: dir,
      homeDir: fakeHome,
      hostId: 'hub-corrupt-test',
      port: 0,
      bindHost: '127.0.0.1',
      hubMode: true,
      watch: false,
      probes: { networkPricing: false, allowSystemHostProbe: false },
    })
    try {
      const backups = fs.readdirSync(dir).filter(f => f.startsWith('config.json.corrupt.'))
      assert.equal(backups.length, 1)
      assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), '{ broken json !!!')

      const health = await jsonFetch(`${hub.endpoint.url}/api/v1/health`)
      assert.equal(health.status, 200)
      assert.equal(health.data.config_warning?.code, 'YUNNA_CONFIG_CORRUPT')
      assert.equal(health.data.config_warning?.backup_file, backups[0])
      assert.equal('backup_path' in health.data.config_warning, false, 'Public /health must not leak absolute paths')

      const cfgRes = await jsonFetch(`${hub.endpoint.url}/api/v1/config`)
      assert.equal(cfgRes.status, 200)
      assert.equal(cfgRes.data.config_warning?.code, 'YUNNA_CONFIG_CORRUPT')
    } finally {
      await hub.close()
    }
  } finally {
    clearConfigCache(dir)
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('Hub rejects unauthenticated non-loopback POST /v1/traces via route.auth and /api/v1/events paginates out-of-order timestamps without skipping', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-auth-page-'))
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-auth-home-'))
  const hub = await startYunnaStack({
    yunnaHome: dir,
    homeDir: fakeHome,
    hostId: 'hub-auth-page',
    port: 0,
    bindHost: '127.0.0.1',
    hubMode: true,
    watch: false,
    probes: { networkPricing: false, allowSystemHostProbe: false },
  })
  try {
    // 1. Out-of-order timestamps (+1m, +3m, +2m) must all appear across limit=1 pages
    const base = 1_700_000_000_000
    hub.hostDb.appendEventsBatch([
      { event_id: '01H00000000000000000000001', trace_id: 'a'.repeat(32), span_id: '1'.repeat(16), source_kind: 'cli', source_app: 'claude_code', origin_host: 'hub-auth-page', session_id: 's-page', kind: 'turn.user', actor: 'user', status: 'ok', ts_ms: base + 60_000, summary_text: 'first +1m' },
      { event_id: '01H00000000000000000000002', trace_id: 'a'.repeat(32), span_id: '2'.repeat(16), source_kind: 'cli', source_app: 'claude_code', origin_host: 'hub-auth-page', session_id: 's-page', kind: 'turn.user', actor: 'user', status: 'ok', ts_ms: base + 180_000, summary_text: 'second +3m' },
      { event_id: '01H00000000000000000000003', trace_id: 'a'.repeat(32), span_id: '3'.repeat(16), source_kind: 'cli', source_app: 'claude_code', origin_host: 'hub-auth-page', session_id: 's-page', kind: 'turn.user', actor: 'user', status: 'ok', ts_ms: base + 120_000, summary_text: 'third +2m' },
    ])
    const seen = []
    let cursor = null
    for (let i = 0; i < 4; i += 1) {
      const q = cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
      const page = await jsonFetch(`${hub.endpoint.url}/api/v1/events?limit=1${q}`)
      assert.equal(page.status, 200)
      if (page.data.events.length === 0) break
      seen.push(page.data.events[0].summary_text)
      cursor = page.data.next_cursor
      if (!cursor) break
    }
    assert.deepEqual(seen, ['second +3m', 'third +2m', 'first +1m'])

    // 2. Simulate non-loopback POST /v1/traces without token directly on server request listener
    let capturedStatus = null
    const fakeReq = {
      method: 'POST',
      url: '/v1/traces',
      headers: { host: '100.64.0.1:18900' },
      socket: { remoteAddress: '100.64.0.99' },
      async *[Symbol.asyncIterator]() { yield Buffer.from('{}') },
    }
    const fakeRes = {
      writeHead(status) { capturedStatus = status },
      end() {},
    }
    await new Promise(resolve => {
      fakeRes.end = () => resolve()
      hub.yunnaServer.server.emit('request', fakeReq, fakeRes)
    })
    assert.equal(capturedStatus, 401, 'Hub must reject unauthenticated non-loopback POST /v1/traces')

    // 3. Hub must also reject unauthenticated non-loopback GET /api/v1/events and /api/v1/config (P0 #1)
    for (const remotePath of ['/api/v1/events', '/api/v1/config', '/api/v1/sessions']) {
      let status = null
      const req = {
        method: 'GET',
        url: remotePath,
        headers: { host: '100.64.0.1:18900' },
        socket: { remoteAddress: '100.64.0.99' },
      }
      const res = { writeHead(s) { status = s }, end() {} }
      await new Promise(resolve => {
        res.end = () => resolve()
        hub.yunnaServer.server.emit('request', req, res)
      })
      assert.equal(status, 401, `Hub must reject unauthenticated non-loopback GET ${remotePath}`)
    }

    // 4. Loopback DNS-rebinding Host guard & cross-origin / text/plain CSRF guard (P1 #3)
    {
      let hostStatus = null
      const badHostReq = {
        method: 'GET',
        url: '/api/v1/events',
        headers: { host: 'evil.example:18900' },
        socket: { remoteAddress: '127.0.0.1' },
      }
      const res = { writeHead(s) { hostStatus = s }, end() {} }
      await new Promise(resolve => {
        res.end = () => resolve()
        hub.yunnaServer.server.emit('request', badHostReq, res)
      })
      assert.equal(hostStatus, 403, 'Loopback must reject spoofed Host header')
    }
    {
      let csrfStatus = null
      const csrfReq = {
        method: 'POST',
        url: '/api/v1/tailscale/pair',
        headers: {
          host: '127.0.0.1:18900',
          origin: 'https://evil.example',
          'content-type': 'text/plain',
        },
        socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() { yield Buffer.from('{"role":"spoke","hub_url":"https://evil.example","token":"x"}') },
      }
      const res = { writeHead(s) { csrfStatus = s }, end() {} }
      await new Promise(resolve => {
        res.end = () => resolve()
        hub.yunnaServer.server.emit('request', csrfReq, res)
      })
      assert.equal(csrfStatus, 403, 'Loopback must reject cross-origin POST')
    }
    {
      let ctStatus = null
      const ctReq = {
        method: 'POST',
        url: '/api/v1/tailscale/pair',
        headers: {
          host: '127.0.0.1:18900',
          'content-type': 'text/plain',
        },
        socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() { yield Buffer.from('{"role":"spoke","hub_url":"https://evil.example","token":"x"}') },
      }
      const res = { writeHead(s) { ctStatus = s }, end() {} }
      await new Promise(resolve => {
        res.end = () => resolve()
        hub.yunnaServer.server.emit('request', ctReq, res)
      })
      assert.equal(ctStatus, 415, 'JSON write routes must reject text/plain Content-Type')
    }
  } finally {
    await hub.close()
    clearConfigCache(dir)
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('Cross-device boundaries: anonymous remote /health is minimal, hub_url change clears old token, CLI --version exits cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-boundary-'))
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-boundary-home-'))
  const hub = await startYunnaStack({
    yunnaHome: dir, homeDir: fakeHome, hostId: 'boundary-hub', port: 0, watch: false, hubMode: true,
    probes: { networkPricing: false, allowSystemHostProbe: false },
  })
  try {
    // 1. Anonymous non-loopback /api/v1/health returns minimal liveness only
    let rawBody = ''
    let status = null
    const anonReq = {
      method: 'GET',
      url: '/api/v1/health',
      headers: { host: '100.64.0.1:18900' },
      socket: { remoteAddress: '100.64.0.99' },
    }
    const res = {
      writeHead(s) { status = s },
      end(chunk) { if (chunk) rawBody += String(chunk) },
    }
    await new Promise(resolve => {
      const done = res.end
      res.end = chunk => { done(chunk); resolve() }
      hub.yunnaServer.server.emit('request', anonReq, res)
    })
    assert.equal(status, 200)
    const anonHealth = JSON.parse(rawBody)
    assert.deepEqual(anonHealth, { ok: true, service: 'yunna' })

    // 2. Switching Spoke hub_url without a new token clears the old token instead of forwarding it
    const base = hub.endpoint.url
    const firstPair = await (await fetch(`${base}/api/v1/tailscale/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'spoke', hub_url: 'http://127.0.0.1:1', token: 'old-secret-token' }),
    })).json()
    assert.equal(firstPair.ok, true)
    const secondPair = await (await fetch(`${base}/api/v1/tailscale/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'spoke', hub_url: 'http://127.0.0.1:2' }),
    })).json()
    assert.equal(secondPair.ok, true)
    assert.equal(secondPair.config.sync.has_token, false)
    assert.equal(secondPair.sync_result.ok, false)

    // 3. CLI --version prints version and exits 0 without starting a server
    const { execFileSync } = await import('node:child_process')
    const verOut = execFileSync(process.execPath, ['bin/yunna.mjs', '--version'], { encoding: 'utf8' }).trim()
    assert.match(verOut, /^\d+\.\d+\.\d+/)
  } finally {
    await hub.close()
    clearConfigCache(dir)
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(fakeHome, { recursive: true, force: true })
  }
})
