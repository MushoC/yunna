import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { API_PATHS, assertRouteResponse, SSE_HEARTBEAT_EVENT_NAME } from '../server/contracts/api-contract.mjs'
import { openHostDb } from '../server/core-db/host-db.mjs'
import { startYunnaStack } from '../server/index.mjs'
import { randomSpanId, randomTraceId } from '../server/lib/trace-ids.mjs'
import { ulid } from '../server/lib/ulid.mjs'
import {
  buildPresenceSnapshot,
  buildTeleportCommand,
  computeFreshnessPhi,
  deriveSessionCausalLiveness,
  parsePsOutputForAgents,
  queryLivenessSignals,
} from '../server/projections/liveness.mjs'
import { createSseHub } from '../server/sse-hub.mjs'
import { subscribeLiveStream } from '../src/lib/stream-client.ts'

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('SSE hub emits cursor-preserving named heartbeat frames with monotonic elapsed timing', async () => {
  const chunks = []
  const hub = createSseHub({
    heartbeatMs: 25,
    latestId: () => 42,
  })
  const req = {
    headers: {},
    once() {},
    off() {},
  }
  const res = {
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    writeHead() {},
    write(chunk) {
      chunks.push(String(chunk))
      return true
    },
    end() { this.writableEnded = true },
    once() {},
    off() {},
  }

  try {
    hub.handleStream(req, res, new URL('http://127.0.0.1/api/v1/stream?views=all'))
    await delay(70)
    const raw = chunks.join('')
    assert.ok(raw.includes(`event: ${SSE_HEARTBEAT_EVENT_NAME}\n`), 'must emit named heartbeat control frame')
    assert.equal(/^id:/m.test(raw), false, 'heartbeat and connected control frames must never emit an id: line')
    const hbBlock = raw.split('\n\n').find(b => b.includes(`event: ${SSE_HEARTBEAT_EVENT_NAME}`))
    assert.ok(hbBlock)
    const dataLine = hbBlock.split('\n').find(l => l.startsWith('data: '))
    const parsed = JSON.parse(dataLine.slice(6))
    assert.equal(parsed.latest_id, 42)
    assert.equal(typeof parsed.stream_id, 'string')
    assert.ok(Number.isFinite(parsed.mono_elapsed_ms) && parsed.mono_elapsed_ms >= 0)
    assert.ok(hub.stats().heartbeats_sent >= 1)
  } finally {
    hub.close()
  }
})

test('5-state causal liveness, phi-accrual freshness, cache_bust detection, and shell-safe teleport_cmd', t => {
  const dir = makeTempDir('yunna-liveness-')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const hostDb = openHostDb({ dbPath: path.join(dir, 'host.db'), hostId: 'node-main' })
  t.after(() => hostDb.close())

  const nowMs = 1_750_000_000_000
  const psAlive = parsePsOutputForAgents('101 /usr/local/bin/claude claude --resume s1\n', nowMs)
  const psEmpty = parsePsOutputForAgents('200 /sbin/launchd\n', nowMs)

  // 1. Running (active turn within 90s, CLI alive)
  const running = deriveSessionCausalLiveness({
    sessionState: 'active',
    sourceApp: 'claude_cli',
    originHost: 'node-main',
    localHostId: 'node-main',
    lastEventMs: nowMs - 10_000,
    lastEvent: { kind: 'llm.call', status: 'ok', ts_ms: nowMs - 10_000 },
    processSnapshot: psAlive,
    nowMs,
  })
  assert.equal(running.causal_state, 'running')
  assert.ok(running.freshness_phi > 0 && running.freshness_phi < 0.5)

  // 2. Orphan interrupted (mid-turn user message 60s ago, local claude process exited!)
  const orphan = deriveSessionCausalLiveness({
    sessionState: 'active',
    sourceApp: 'claude_cli',
    originHost: 'node-main',
    localHostId: 'node-main',
    lastEventMs: nowMs - 60_000,
    lastEvent: { kind: 'turn.user', status: 'ok', ts_ms: nowMs - 60_000 },
    processSnapshot: psEmpty,
    nowMs,
  })
  assert.equal(orphan.causal_state, 'interrupted')

  // 3. Long compute (tool.call running for 2 minutes, CLI process alive)
  const longComp = deriveSessionCausalLiveness({
    sessionState: 'active',
    sourceApp: 'claude_cli',
    originHost: 'node-main',
    localHostId: 'node-main',
    lastEventMs: nowMs - 120_000,
    lastEvent: { kind: 'tool.call', status: 'ok', ts_ms: nowMs - 120_000 },
    processSnapshot: psAlive,
    nowMs,
  })
  assert.equal(longComp.causal_state, 'long_compute')

  // 4. Awaiting owner (assistant finished turn 3 minutes ago)
  const awaiting = deriveSessionCausalLiveness({
    sessionState: 'active',
    sourceApp: 'codex_cli',
    originHost: 'node-spoke',
    localHostId: 'node-main',
    lastEventMs: nowMs - 180_000,
    lastEvent: { kind: 'turn.assistant', status: 'ok', ts_ms: nowMs - 180_000 },
    processSnapshot: psEmpty,
    nowMs,
  })
  assert.equal(awaiting.causal_state, 'awaiting_owner')

  // 5. Phi monotonic growth
  assert.ok(computeFreshnessPhi(10_000, 45_000) < computeFreshnessPhi(120_000, 45_000))
  assert.equal(computeFreshnessPhi(99_999_999, 45_000), 10)

  // 6. Prompt cache_bust detection (>40pp sudden drop without chat.compact)
  hostDb.appendEventsBatch([
    {
      event_id: ulid(nowMs - 120_000),
      trace_id: randomTraceId(),
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'claude_cli',
      session_id: 'sess-bust',
      kind: 'llm.call',
      model: 'claude-sonnet-4-6',
      tokens_in: 2_000,
      tokens_cache_rd: 18_000,
      tokens_cache_wr: 0,
      tokens_out: 300,
      ts_ms: nowMs - 120_000,
      summary_text: 'Warm prefix call',
    },
    {
      event_id: ulid(nowMs - 30_000),
      trace_id: randomTraceId(),
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'claude_cli',
      session_id: 'sess-bust',
      kind: 'llm.call',
      model: 'claude-sonnet-4-6',
      tokens_in: 19_500,
      tokens_cache_rd: 500,
      tokens_cache_wr: 0,
      tokens_out: 300,
      ts_ms: nowMs - 30_000,
      summary_text: 'Busted prefix call',
    },
  ])
  const signals = queryLivenessSignals(hostDb, ['sess-bust'], nowMs)
  const bust = signals.cacheBusts.get('sess-bust')
  assert.ok(bust, 'must detect >40pp prompt cache drop')
  assert.ok(bust.drop_pp >= 80)

  // 7. Shell-safe teleport_cmd escaping, $HOME expansion, collector namespace stripping & OTLP suppression
  const syntheticFqdnSpoke = ['spoke-box', 'mesh1234', 'ts', 'net'].join('.')
  const syntheticFqdnMain = ['node-main', 'mesh999', 'ts', 'net'].join('.')
  const cmd = buildTeleportCommand({
    sessionId: 'claude:sess-123;$(rm -rf /)',
    sourceApp: 'claude_cli',
    originHost: syntheticFqdnSpoke,
    localHostId: 'node-main',
    projectId: 'yunna',
    cwd: null,
  })
  assert.equal(cmd.includes('$('), false, 'hostile characters in sessionId must be stripped')
  assert.equal(cmd.includes('claude:'), false, 'collector namespace prefix must be stripped')
  assert.equal(cmd.includes('mesh1234'), false, 'private Tailnet FQDN suffix must be stripped')
  assert.match(cmd, /^ssh -t spoke-box /)
  assert.ok(cmd.includes('"$HOME"/Projects/yunna'), 'home path must expand $HOME cleanly')
  assert.equal(buildTeleportCommand({
    sessionId: 'otlp-1',
    sourceApp: 'custom-backend-service',
    originHost: 'node-main',
    localHostId: 'node-main',
    projectId: 'yunna',
    cwd: null,
  }), '', 'unknown OTLP service names must never become shell commands')

  // Windows CSV tasklist image matching + NULL cache telemetry non-misfire
  const winPs = parsePsOutputForAgents('"codex.exe","1234","Console","1","20,000 K"\n', nowMs)
  assert.equal(winPs.families.has('codex'), true)
  hostDb.appendEventsBatch([
    {
      event_id: ulid(nowMs - 10_000),
      trace_id: randomTraceId(),
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'claude_cli',
      session_id: 'sess-no-cache-fields',
      kind: 'llm.call',
      model: 'claude-sonnet-4-6',
      tokens_in: 2_000,
      tokens_cache_rd: 18_000,
      ts_ms: nowMs - 20_000,
      summary_text: 'Warm call',
    },
    {
      event_id: ulid(nowMs - 5_000),
      trace_id: randomTraceId(),
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'claude_cli',
      session_id: 'sess-no-cache-fields',
      kind: 'llm.call',
      model: 'claude-sonnet-4-6',
      tokens_in: 20_000,
      tokens_cache_rd: null,
      tokens_cache_wr: null,
      ts_ms: nowMs - 5_000,
      summary_text: 'Telemetry omitted',
    },
  ])
  assert.equal(queryLivenessSignals(hostDb, ['sess-no-cache-fields'], nowMs).cacheBusts.has('sess-no-cache-fields'), false)

  // 8. Presence mood prioritization & Tailnet domain stripping
  const presence = buildPresenceSnapshot({
    hostId: syntheticFqdnMain,
    nowMs,
    sessions: [
      { causal_state: 'running', origin_host: syntheticFqdnMain, cache_bust: bust },
      { causal_state: 'awaiting_owner', origin_host: 'spoke-box', cache_bust: null },
    ],
  })
  assertRouteResponse('presence', presence)
  assert.equal(presence.host_id, 'node-main')
  assert.equal(presence.primary_compute_target, 'node-main')
  assert.equal(presence.mood, 'focused')
  assert.equal(presence.active_agents, 1)
  assert.equal(presence.awaiting_owner, 1)
  assert.equal(presence.cache_bust_sessions, 1)
})

test('realtimeSync relays Spoke writes to Hub and Hub writes back to Spoke without manual sync polling', async t => {
  const root = makeTempDir('yunna-rtsync-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const hubHome = path.join(root, 'hub')
  const spokeHome = path.join(root, 'spoke')
  const emptyHome = path.join(root, 'empty')
  fs.mkdirSync(emptyHome, { recursive: true })

  const probes = {
    networkPricing: false,
    allowSystemHostProbe: false,
    probeTailscale: async () => ({ available: false, running: false, self: null, peers: [] }),
    probeFleet: async () => ({ observed_ms: Date.now(), devices: [], services: [], projects: [] }),
  }

  const hub = await startYunnaStack({
    yunnaHome: hubHome,
    homeDir: emptyHome,
    hostId: 'rt-hub',
    port: 0,
    hubMode: true,
    watch: false,
    realtimeSync: true,
    probes,
  })
  const spoke = await startYunnaStack({
    yunnaHome: spokeHome,
    homeDir: emptyHome,
    hostId: 'rt-spoke',
    port: 0,
    watch: false,
    realtimeSync: true,
    probes,
  })
  t.after(async () => {
    await spoke.close()
    await hub.close()
  })

  // Pair spoke -> hub
  const pairRes = await fetch(`${spoke.endpoint.url}${API_PATHS.tailscalePair}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'spoke', hub_url: hub.endpoint.url, token: hub.syncToken }),
  })
  assert.equal(pairRes.status, 200)

  // Give spoke's reverse Hub SSE stream watcher a moment to connect
  await delay(80)

  // 1. Ingest OTLP trace on Spoke -> auto-pushes to Hub within ~250ms!
  const nowNs = String(Date.now() * 1_000_000)
  const otlpRes = await fetch(`${spoke.endpoint.url}${API_PATHS.otlpTraces}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      resourceSpans: [{
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'rt-test' } }] },
        scopeSpans: [{
          spans: [{
            traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            spanId: 'bbbbbbbbbbbbbbbb',
            name: 'spoke-live-span',
            startTimeUnixNano: nowNs,
            endTimeUnixNano: String(Number(nowNs) + 10_000_000),
            attributes: [
              { key: 'gen_ai.system', value: { stringValue: 'openai' } },
              { key: 'gen_ai.response.model', value: { stringValue: 'gpt-5' } },
              { key: 'yunna.session_id', value: { stringValue: 'sess-rt-spoke' } },
            ],
          }],
        }],
      }],
    }),
  })
  assert.equal(otlpRes.status, 200)

  const deadline1 = Date.now() + 2_500
  while (Date.now() < deadline1) {
    const row = hub.hostDb.db.prepare("SELECT session_id FROM sessions_view WHERE session_id = 'sess-rt-spoke'").get()
    if (row) break
    await delay(40)
  }
  assert.ok(
    hub.hostDb.db.prepare("SELECT session_id FROM sessions_view WHERE session_id = 'sess-rt-spoke'").get(),
    'Spoke write must auto-push to Hub without manual sync',
  )

  // 2. Write an event directly on Hub -> Hub SSE pushes trace_event -> Spoke reverse watcher pulls automatically!
  hub.hostDb.appendEventsBatch([
    {
      event_id: ulid(),
      trace_id: randomTraceId(),
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'codex_cli',
      session_id: 'sess-rt-hub',
      kind: 'turn.user',
      ts_ms: Date.now(),
      summary_text: 'Hub direct write relayed to spoke',
    },
  ])
  hub.yunnaServer.onEventsCommitted()

  const deadline2 = Date.now() + 2_500
  while (Date.now() < deadline2) {
    const row = spoke.hostDb.db.prepare("SELECT session_id FROM sessions_view WHERE session_id = 'sess-rt-hub'").get()
    if (row) break
    await delay(40)
  }
  assert.ok(
    spoke.hostDb.db.prepare("SELECT session_id FROM sessions_view WHERE session_id = 'sess-rt-hub'").get(),
    'Hub write must trigger Spoke pull via reverse SSE stream watcher',
  )
})

test('stream-client watchdog reconnects zombie SSE connections and triggers onResync on resync.required', () => {
  const sources = []
  class WatchdogEventSource {
    constructor(url) {
      this.url = url
      this.closed = false
      this.listeners = new Map()
      this.onopen = null
      this.onerror = null
      sources.push(this)
    }
    addEventListener(name, fn) { this.listeners.set(name, fn) }
    close() { this.closed = true }
    emit(name, data, lastEventId = '') { this.listeners.get(name)?.({ data, lastEventId }) }
  }
  const timers = new Map()
  let nextId = 1
  const fakeWin = {
    setTimeout(fn, ms) {
      const id = nextId++
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    addEventListener() {},
    removeEventListener() {},
  }
  const saved = { EventSource: globalThis.EventSource, window: globalThis.window }
  globalThis.EventSource = WatchdogEventSource
  globalThis.window = fakeWin
  try {
    const states = []
    let resyncCount = 0
    const unsub = subscribeLiveStream(() => {}, ok => states.push(ok), {
      watchdogMs: 10_000,
      onResync: () => { resyncCount += 1 },
    })
    assert.equal(sources.length, 1)
    sources[0].onopen()
    assert.deepEqual(states, [true])
    assert.equal(timers.size, 1, 'watchdog timer armed on open')

    // Server emits resync.required -> client invokes onResync
    sources[0].emit('resync.required', JSON.stringify({ last_id: 5, latest_id: 300 }))
    assert.equal(resyncCount, 1)

    // Simulate watchdog timeout firing (35s silence / half-open TCP)
    const [wdId, wdTimer] = [...timers.entries()][0]
    timers.delete(wdId)
    wdTimer.fn()
    assert.equal(sources[0].closed, true, 'zombie EventSource closed by watchdog')
    assert.deepEqual(states, [true, false])
    assert.equal(timers.size, 1, 'reconnect timer scheduled')

    // Fire reconnect timer -> opens fresh EventSource
    const [rcId, rcTimer] = [...timers.entries()][0]
    timers.delete(rcId)
    rcTimer.fn()
    assert.equal(sources.length, 2)

    unsub()
    assert.equal(timers.size, 0, 'all timers cleared on unmount')
  } finally {
    globalThis.EventSource = saved.EventSource
    globalThis.window = saved.window
  }
})
