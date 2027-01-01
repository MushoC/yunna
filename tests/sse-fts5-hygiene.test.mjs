// SSE live-stream lifecycle & backpressure hygiene, live client reconnect invariants,
// and FTS5 hostile-query resilience across hostDb, HTTP /api/v1/events/search and the read-only recall MCP.

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { SSE_QUOTA_UPDATED_EVENT_NAME, assertRouteResponse } from '../server/contracts/api-contract.mjs'
import { openHostDb, randomSpanId, randomTraceId } from '../server/core-db/host-db.mjs'
import { ulid } from '../server/lib/ulid.mjs'
import { callRecallTool } from '../server/recall-mcp.mjs'
import { createYunnaServer } from '../server/server.mjs'
import { createSseHub, SSE_REPLAY_LIMIT } from '../server/sse-hub.mjs'
import { subscribeLiveStream } from '../src/lib/stream-client.ts'

const FAKE_KEY = ['sk', 'proj', 'abcdef1234567890abcdef1234'].join('-')

const HOSTILE_QUERIES = [
  '"unclosed', '""', "''", 'AND', 'OR', 'NOT', 'NEAR', 'a AND', 'OR b', 'NOT foo', 'foo NOT',
  'foo:bar', 'event_id:abc', 'summary_text:foo', 'kind:turn.user', '^foo', 'foo*', '*', '* foo', '+foo', '-foo', '-',
  '(((a', 'a)))', '{a b}', 'NEAR(a b)', 'a NEAR/2 b', 'a/b', 'a\\b', 'foo\0bar', '\0', '\u0001\u001f\u007f',
  '...', ' ;;; ', '"', '""""', "'", '😀', '中文检索', '\uD800', 'foo\uD800bar', '\u2028\u2029', '\uFEFF',
  'x'.repeat(10 * 1024), FAKE_KEY,
]
const OVERSIZED_QUERIES = ['a '.repeat(6000), `${'tok '.repeat(40)}${FAKE_KEY}`]

const SEED_SUMMARIES = [
  `cache hit rate regression with key ${FAKE_KEY}`,
  'event_id:abc 中文检索 测试 😀 emoji',
  'a/b a\\b (((a a))) {a b} ^foo foo* +foo -foo',
]

function seedEvents(nowMs) {
  return SEED_SUMMARIES.map((summary, i) => ({
    event_id: ulid(nowMs + i),
    trace_id: randomTraceId(),
    span_id: randomSpanId(),
    source_kind: 'cli',
    source_app: 'claude_code',
    origin_host: 'hygiene-host',
    project_id: 'demo',
    session_id: `sess-hygiene-${i}`,
    kind: 'turn.user',
    actor: 'user',
    status: 'ok',
    ts_ms: nowMs + i,
    summary_text: summary,
  }))
}

async function waitFor(predicate, { timeoutMs = 5000, stepMs = 5, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`)
    await delay(stepMs)
  }
}

async function withTimeout(promise, ms, label) {
  let timer = null
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** Bare HTTP server wired to one hub; records req/res listener baselines before the hub attaches. */
async function startHubServer(hubOpts = {}) {
  const hub = createSseHub(hubOpts)
  const conns = []
  const server = http.createServer((req, res) => {
    const count = () => ({
      reqClose: req.listenerCount('close'),
      resClose: res.listenerCount('close'),
      resError: res.listenerCount('error'),
    })
    const baseline = count()
    hub.handleStream(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'))
    conns.push({ req, res, baseline, count })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const stop = async () => {
    hub.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(() => resolve(undefined)))
  }
  return { hub, server, conns, port, stop }
}

/** Raw TCP SSE client: lets tests reset, stall (pause) or read the exact bytes on the wire. */
async function openRawStream(port, extraHeaders = '', httpVersion = '1.1') {
  const socket = net.connect(port, '127.0.0.1')
  const chunks = []
  const client = {
    socket,
    errors: [],
    bytes: () => Buffer.concat(chunks),
    text: () => Buffer.concat(chunks).toString('utf8'),
  }
  socket.on('data', chunk => chunks.push(chunk))
  socket.on('error', err => client.errors.push(err))
  await new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(undefined))
    socket.once('error', reject)
  })
  socket.write(`GET /api/v1/stream?views=events HTTP/${httpVersion}\r\nHost: 127.0.0.1\r\n${extraHeaders}\r\n`)
  await waitFor(() => client.text().includes('event: connected'), { label: 'connected frame' })
  return client
}

const countFrames = (text, name) => text.split(`event: ${name}\n`).length - 1

/** Spec-style SSE parser fed one byte at a time through a streaming UTF-8 decoder (worst-case chunk splits). */
function parseSseBytes(bytes) {
  const decoder = new TextDecoder('utf-8')
  let text = ''
  for (let i = 0; i < bytes.length; i += 1) text += decoder.decode(bytes.subarray(i, i + 1), { stream: true })
  text += decoder.decode()
  const frames = []
  let cur = { id: null, event: 'message', data: [] }
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line === '') {
      if (cur.data.length > 0) frames.push({ id: cur.id, event: cur.event, data: cur.data.join('\n') })
      cur = { id: null, event: 'message', data: [] }
      continue
    }
    if (line.startsWith(':')) continue
    const idx = line.indexOf(':')
    const field = idx === -1 ? line : line.slice(0, idx)
    const raw = idx === -1 ? '' : line.slice(idx + 1)
    const value = raw.startsWith(' ') ? raw.slice(1) : raw
    if (field === 'event') cur.event = value
    else if (field === 'data') cur.data.push(value)
    else if (field === 'id') cur.id = value
  }
  return frames
}

test('local observer: events-only SSE triggers a two-day summary with separate local-day ledgers', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-observer-'))
  const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'hygiene-host' })
  const now = new Date(2026, 0, 2, 0, 5).getTime()
  const server = createYunnaServer({ hostDb, yunnaHome: home, homeDir: home, port: 0, now: () => now })
  let client
  try {
    const { url, port } = await server.listen()
    const get = async (route, endpoint) => {
      const res = await fetch(url + endpoint)
      assert.equal(res.status, 200)
      return assertRouteResponse(route, await res.json())
    }
    const usage = () => get('usage.summary', '/api/v1/usage/summary?days=2')
    const [previous, api, sub] = seedEvents(now - 1000)
    hostDb.appendEventsBatch([{ ...previous, ts_ms: now - 600_000, kind: 'llm.call', billing_source: 'api_key', cost_usd: 91 }])
    const health = await get('health', '/api/v1/health')
    assert.equal(health.sse.heartbeat_ms, 25_000)
    client = await openRawStream(port, 'Last-Event-ID: 99\r\n', '1.0')
    await waitFor(() => client.text().includes('event: resync.required\n'), { label: 'cursor ahead of server' })
    assert.doesNotMatch(client.text(), /^id:/m, 'control frames leave the cursor unchanged')
    assert.match(client.text(), /content-type: text\/event-stream/i)
    assert.match(client.text(), /x-yunna-sse-client-id: sse_/i)
    assert.deepEqual((await usage()).by_day.map(row => row.day), ['2026-01-01'])

    const batch = [
      { ...api, kind: 'llm.call', billing_source: 'api_key', cost_usd: 1.25, tokens_in: 900, tokens_out: 12 },
      { ...sub, kind: 'llm.call', billing_source: 'subscription', cost_usd: 4, tokens_in: 10, tokens_out: 8, tokens_cache_rd: 80, tokens_cache_wr: 10 },
    ]
    hostDb.appendEventsBatch(batch)
    server.onEventsCommitted(batch)
    await waitFor(() => countFrames(client.text(), 'trace_event') === 2, { label: 'usage refresh signal' })
    const summary = await usage()
    assert.equal(summary.days, 2)
    const today = summary.by_day.find(row => row.day === '2026-01-02')
    assert.equal(today.calls, 2)
    assert.deepEqual([today.api_cost_usd, today.sub_cost_usd], [1.25, 4])
    assert.deepEqual([today.total_input_tokens, today.tokens_out, today.tokens_cache_wr], [1000, 20, 10])
    assert.equal(today.cache_covered_input_tokens, 100)
    assert.equal(today.cache_hit_rate, 0.8)
    assert.equal(today.net_savings_usd, null)
  } finally {
    client?.socket.destroy()
    await server.close()
    hostDb.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('SSE: a quota control frame neither resets nor consumes a trace cursor', async t => {
  const rows = [{ id: 7, kind: 'llm.call' }]
  const { hub, port, stop } = await startHubServer({
    latestId: () => rows.at(-1).id,
    eventsAfter: seq => rows.filter(row => row.id > seq),
  })
  t.after(stop)
  const client = await openRawStream(port, '', '1.0')
  t.after(() => client.socket.destroy())
  const data = { observed_at_ms: 123, providers: ['codex'] }
  hub.publishControl({ event: SSE_QUOTA_UPDATED_EVENT_NAME, views: ['sessions'], data })
  hub.publishControl({ event: SSE_QUOTA_UPDATED_EVENT_NAME, views: ['events'], data })
  assert.equal(hub.stats().last_id, 7)
  rows.push({ id: 8, kind: 'llm.call' })
  hub.announce()
  await waitFor(() => client.text().includes('event: trace_event'))
  const frames = parseSseBytes(client.bytes())
  assert.deepEqual(frames.map(f => [f.event, f.id]), [['connected', null], ['quota.updated', null], ['trace_event', '8']])
  assert.deepEqual(JSON.parse(frames[1].data), data)
  assert.equal(hub.stats().last_id, 8)
})

test('SSE: a reconnecting client gets the committed rows it missed from the database, even across a server restart', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-replay-'))
  const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'hygiene-host' })
  const start = async () => {
    const server = createYunnaServer({ hostDb, yunnaHome: home, homeDir: home, port: 0 })
    return { server, ...(await server.listen()) }
  }
  const ids = client => [...client.text().matchAll(/^id: (\d+)$/gm)].map(m => Number(m[1]))
  let { server, port } = await start()
  let client
  try {
    const [a, b, c] = seedEvents(Date.now())
    // A badly escaped file URI must not break the stream or, worse, end the process after the header is sent.
    hostDb.appendEventsBatch([a, { ...b, project_id: null, attrs: { cwd: ['file://', 'home', 'me', 'Projects', '中文', '50%off'].join('/') } }])
    server.onEventsCommitted()
    client = await openRawStream(port, 'Last-Event-ID: 1\r\n')
    await waitFor(() => ids(client).length === 1, { label: 'missed row' })
    assert.deepEqual(ids(client), [2])
    assert.match(client.text(), /"resolved_project":"中文"/)
    client.socket.destroy()
    await server.close()

    ;({ server, port } = await start())
    hostDb.appendEventsBatch([c])
    client = await openRawStream(port, 'Last-Event-ID: 2\r\n')
    await waitFor(() => ids(client).length === 1, { label: 'row committed around the restart' })
    server.onEventsCommitted()
    hostDb.appendEventsBatch([{ ...c, event_id: ulid(Date.now()) }])
    server.onEventsCommitted()
    await waitFor(() => ids(client).length === 2, { label: 'live row' })
    assert.deepEqual(ids(client), [3, 4], 'each row arrives once')
    assert.doesNotMatch(client.text(), new RegExp(FAKE_KEY))

    const more = n => hostDb.appendEventsBatch(Array.from({ length: n }, () => ({ ...c, event_id: ulid(Date.now()) })))
    more(250)
    server.onEventsCommitted()
    await waitFor(() => ids(client).at(-1) === 254, { label: 'a commit larger than one replay' })
    assert.equal(ids(client).length, 2 + SSE_REPLAY_LIMIT)
    assert.equal(countFrames(client.text(), 'resync.required'), 1, 'a live client learns about the gap')
    client.socket.destroy()
    client = await openRawStream(port, 'Last-Event-ID: 4\r\n')
    await waitFor(() => ids(client).at(-1) === 254, { label: 'the newest missed rows' })
    assert.deepEqual([ids(client)[0], countFrames(client.text(), 'resync.required')], [255 - SSE_REPLAY_LIMIT, 1])
  } finally {
    client?.socket.destroy()
    await server.close()
    hostDb.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('SSE hub: a failing replay read surfaces before the response starts', () => {
  const hub = createSseHub({ eventsAfter: () => { throw new Error('database unavailable') } })
  const res = Object.assign(new EventEmitter(), { writeHead: () => assert.fail('header sent'), write: () => assert.fail('body sent') })
  const req = Object.assign(new EventEmitter(), { headers: { 'last-event-id': '1' } })
  assert.throws(() => hub.handleStream(req, res, new URL('http://127.0.0.1/api/v1/stream')), /database unavailable/)
  assert.equal(hub.stats().active_clients, 0)
  hub.close()
})

test('SSE hub: 100 abrupt disconnects release subscriptions, heartbeat timer and req/res listeners', async () => {
  const { hub, conns, port, stop } = await startHubServer({ heartbeatMs: 20 })
  try {
    for (let i = 0; i < 100; i += 1) {
      const client = await openRawStream(port, i % 3 === 0 ? 'Last-Event-ID: 0\r\n' : '')
      assert.equal(hub.stats().active_clients, 1)
      assert.equal(hub.stats().heartbeat_active, true)
      if (i % 2 === 0) client.socket.resetAndDestroy()
      else client.socket.destroy()
      hub.publish({ event: 'trace_event', data: { i } })
      await waitFor(() => hub.stats().active_clients === 0, { label: `client ${i} released` })
    }
    assert.equal(conns.length, 100)
    const stats = hub.stats()
    assert.equal(stats.active_clients, 0)
    assert.equal(stats.heartbeat_active, false, 'zero clients must leave zero heartbeat timers')
    for (const conn of conns) assert.deepEqual(conn.count(), conn.baseline, 'hub listeners must be detached')
  } finally {
    await stop()
  }
})

test('SSE hub: a healthy client survives a committed 500-event batch larger than maxClientBufferBytes', async () => {
  // Default limits: one collector commit batch (TAIL_COMMIT_BATCH = 500) easily exceeds 256 KiB in one synchronous burst.
  const { hub, port, stop } = await startHubServer()
  const nowMs = Date.now()
  const events = Array.from({ length: 500 }, (_, i) => ({
    id: i + 1,
    event_id: `ev-burst-${i}`,
    trace_id: 'trace-burst',
    span_id: `span-${i}`,
    kind: 'turn.assistant',
    ts_ms: nowMs + i,
    summary_text: 'x'.repeat(240),
    attrs_json: JSON.stringify({ content: 'y'.repeat(800) }),
  }))
  try {
    const client = await openRawStream(port)
    hub.publishTraceEvents(events)
    await waitFor(() => countFrames(client.text(), 'trace_event') === 500 || client.socket.destroyed, { label: 'burst delivered' })
    assert.equal(hub.stats().dropped_slow_clients, 0, 'a same-tick burst is not a slow consumer')
    assert.equal(hub.stats().active_clients, 1)
    assert.equal(countFrames(client.text(), 'trace_event'), 500)
    client.socket.destroy()
  } finally {
    await stop()
  }
})

test('SSE hub: a stalled consumer is dropped with bounded backlog; writes to destroyed streams never throw', async () => {
  const maxClientBufferBytes = 64 * 1024
  const { hub, conns, port, stop } = await startHubServer({ maxClientBufferBytes })
  const frame = 'z'.repeat(8 * 1024)
  const burstFrames = 8
  try {
    const stalled = await openRawStream(port)
    stalled.socket.pause()
    const { res } = conns.at(-1)
    let maxPending = 0
    for (let burst = 0; burst < 2000 && hub.stats().active_clients > 0; burst += 1) {
      for (let i = 0; i < burstFrames; i += 1) hub.publish({ event: 'trace_event', data: { burst, i, frame } })
      maxPending = Math.max(maxPending, res.writableLength)
      await delay(1)
    }
    assert.equal(hub.stats().active_clients, 0, 'stalled consumer must be disconnected')
    assert.equal(hub.stats().dropped_slow_clients, 1)
    assert.equal(res.destroyed, true)
    const bound = maxClientBufferBytes + burstFrames * (frame.length + 256)
    assert.ok(maxPending <= bound, `per-client backlog stays bounded (max pending ${maxPending} > ${bound})`)
    stalled.socket.destroy()

    const victim = await openRawStream(port)
    conns.at(-1).res.destroy()
    assert.doesNotThrow(() => hub.publish({ event: 'trace_event', data: { after: 'server-side destroy' } }))
    await waitFor(() => hub.stats().active_clients === 0, { label: 'destroyed response released' })
    victim.socket.destroy()
  } finally {
    await stop()
  }
})

test('SSE: yunnaServer.close() ends every live stream and in-flight request, stops the heartbeat and resolves promptly', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-sse-close-'))
  const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'hygiene-host' })
  const probing = Promise.withResolvers()
  const probeFleet = () => { probing.resolve(undefined); return new Promise(() => {}) }
  const yunnaServer = createYunnaServer({ hostDb, yunnaHome: tmpHome, homeDir: tmpHome, port: 0, probeFleet })
  try {
    const { port, url } = await yunnaServer.listen()
    const slowRequest = assert.rejects(fetch(url + '/api/v1/fleet'))
    await probing.promise
    const clients = []
    for (let i = 0; i < 5; i += 1) clients.push(await openRawStream(port))
    assert.equal(yunnaServer.sseHub.stats().active_clients, 5)
    const socketsClosed = Promise.all(clients.map(c => new Promise(resolve => c.socket.once('close', resolve))))
    await withTimeout(yunnaServer.close(), 2000, 'yunnaServer.close()')
    await withTimeout(socketsClosed, 2000, 'client sockets closing')
    await slowRequest
    const stats = yunnaServer.sseHub.stats()
    assert.equal(stats.active_clients, 0)
    assert.equal(stats.heartbeat_active, false)
    for (const c of clients) assert.ok(c.text().endsWith('0\r\n\r\n'), 'each chunked SSE response is ended gracefully')
  } finally {
    hostDb.close()
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('SSE hub: close() keeps tearing down every client when one response end() throws', () => {
  const hub = createSseHub()
  const stubs = []
  for (let i = 0; i < 3; i += 1) {
    const req = Object.assign(new EventEmitter(), { headers: {} })
    const res = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      writableLength: 0,
      writeHead() { return res },
      write() { return true },
      end() {
        if (i !== 1) return res
        throw Object.assign(new Error('simulated socket failure on end()'), { code: 'ERR_SIMULATED_END' })
      },
    })
    hub.handleStream(req, res, new URL('http://127.0.0.1/api/v1/stream'))
    stubs.push({ req, res })
  }
  assert.equal(hub.stats().active_clients, 3)
  assert.doesNotThrow(() => hub.close())
  assert.equal(hub.stats().active_clients, 0)
  assert.equal(hub.stats().heartbeat_active, false)
  for (const { req, res } of stubs) {
    assert.equal(req.listenerCount('close'), 0)
    assert.equal(res.listenerCount('close'), 0)
    assert.equal(res.listenerCount('error'), 0)
  }
})

test('SSE hub: hostile event names and payloads stay in one well-formed frame even when UTF-8 bytes split', async () => {
  const { hub, port, stop } = await startHubServer()
  try {
    const client = await openRawStream(port)
    const payload = {
      summary_text: 'line1\r\nline2\n\ndata: injected\r\rid: 999\u2028\u2029 中文 😀 é',
      nested: { emoji: '🧪', nul: 'a\u0000b' },
    }
    hub.publish({ event: 'trace_event\r\nid: 777\nevent: hijack', data: payload })
    hub.publish({ event: 'trace_event', data: { tail: true } })
    await waitFor(() => client.text().includes('"tail":true'), { label: 'tail frame' })
    const raw = client.bytes()
    const body = raw.subarray(raw.indexOf('\r\n\r\n') + 4)
    // Strip HTTP/1.1 chunked framing (size lines) before handing the payload bytes to the SSE parser.
    const parts = []
    let at = 0
    while (at < body.length) {
      const lineEnd = body.indexOf('\r\n', at)
      const size = Number.parseInt(body.subarray(at, lineEnd).toString('latin1'), 16)
      if (!Number.isFinite(size) || size === 0) break
      parts.push(body.subarray(lineEnd + 2, lineEnd + 2 + size))
      at = lineEnd + 2 + size + 2
    }
    const frames = parseSseBytes(Buffer.concat(parts))
    assert.deepEqual(frames.map(f => f.event), ['connected', 'trace_eventid: 777event: hijack', 'trace_event'])
    assert.equal(frames[0].id, null, 'control frames never move the client cursor')
    assert.deepEqual(frames.slice(1).map(f => f.id), ['1', '2'])
    assert.deepEqual(JSON.parse(frames[1].data), payload)
    assert.deepEqual(JSON.parse(frames[2].data), { tail: true })
    client.socket.destroy()
  } finally {
    await stop()
  }
})

test('stream-client: reconnect resumes from the last event id, malformed frames are ignored, no timers leak', () => {
  const sources = []
  class FakeEventSource {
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
    emit(name, data, lastEventId) { this.listeners.get(name)?.({ data, lastEventId }) }
  }
  const timers = new Map()
  let nextTimerId = 1
  const fakeWindow = {
    setTimeout(fn, ms) {
      const id = nextTimerId
      nextTimerId += 1
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
  }
  const fireTimers = () => {
    for (const [id, timer] of [...timers]) {
      timers.delete(id)
      timer.fn()
    }
  }
  const saved = { EventSource: globalThis.EventSource, window: globalThis.window, warn: console.warn }
  const warnings = []
  globalThis.EventSource = FakeEventSource
  globalThis.window = fakeWindow
  console.warn = (...args) => { warnings.push(args) }
  try {
    const received = []
    const states = []
    const unsubscribe = subscribeLiveStream(ev => received.push(ev), connected => states.push(connected))
    assert.equal(sources.length, 1)
    const first = sources[0]
    assert.equal(first.url, '/api/v1/stream?views=all')
    first.onopen()
    const row = { id: 7, event_id: 'ev-7', trace_id: 't', span_id: 's', kind: 'turn.user', ts_ms: 1 }
    for (const bad of ['{"broken', '\uFFFD', '', 'null', '[]', '42', '{"event_id":1}']) first.emit('trace_event', bad, '6')
    first.emit('trace_event', JSON.stringify(row), '7')
    first.emit('trace_event', JSON.stringify({ event: { ...row, id: 8, event_id: 'ev-8' } }), '8')
    assert.deepEqual(received.map(ev => ev.event_id), ['ev-7', 'ev-8'])
    assert.equal(warnings.length, 3, 'unparsable frames are reported, not thrown')

    first.onerror()
    assert.equal(first.closed, true)
    assert.equal(timers.size, 1, 'exactly one pending reconnect')
    fireTimers()
    assert.equal(sources.length, 2)
    assert.match(sources[1].url, /[?&]last_event_id=8(?:&|$)/, 'reconnect must resume after the last delivered id')
    sources[1].onerror()
    assert.equal(timers.size, 1)
    unsubscribe()
    assert.equal(timers.size, 0, 'unmount clears the pending reconnect timer')
    assert.equal(sources[1].closed, true)
    assert.deepEqual(states, [true, false, false])
    sources[1].onerror()
    assert.equal(timers.size, 0, 'late errors after unmount never schedule reconnects')
    assert.equal(sources.length, 2)

    const signals = []
    const closeQuota = subscribeLiveStream(ev => received.push(ev), undefined, {
      onQuotaUpdated: () => signals.push('quota'), onResync: () => signals.push('resync'),
    })
    const active = sources.at(-1)
    active.onopen()
    active.emit('connected', JSON.stringify({ latest_id: 18 }), '')
    active.emit('quota.updated', JSON.stringify({ observed_at_ms: 2, providers: ['claude'] }), '99')
    active.emit('resync.required', '{}', '')
    assert.deepEqual(signals, ['quota', 'resync'])
    assert.equal(received.length, 2)
    active.onerror()
    fireTimers()
    assert.match(sources.at(-1).url, /last_event_id=18$/)
    closeQuota()
    assert.equal(timers.size, 0)

    const before = sources.length
    for (let i = 0; i < 50; i += 1) subscribeLiveStream(() => {}, () => {})()
    assert.equal(sources.length, before + 50)
    assert.ok(sources.slice(before).every(es => es.closed), 'every mount is closed by its unmount')
    assert.equal(timers.size, 0)
  } finally {
    globalThis.EventSource = saved.EventSource
    globalThis.window = saved.window
    console.warn = saved.warn
  }
})

test('FTS5: hostDb.searchEventsFts never throws on hostile query syntax, NUL bytes or extreme limits', () => {
  const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'hygiene-host' })
  try {
    hostDb.appendEventsBatch(seedEvents(Date.now()))
    for (const q of [...HOSTILE_QUERIES, ...OVERSIZED_QUERIES]) {
      const label = JSON.stringify(q.slice(0, 24))
      let rows
      assert.doesNotThrow(() => { rows = hostDb.searchEventsFts(q, 50) }, `searchEventsFts(${label})`)
      assert.ok(Array.isArray(rows), label)
    }
    assert.equal(hostDb.searchEventsFts('cache\0rate', 50).length, 1, 'NUL acts as a term separator')
    for (const limit of [-1, 0, Number.NaN, Number.POSITIVE_INFINITY, 1e12, '7', null]) {
      assert.ok(hostDb.searchEventsFts('foo', limit).length <= 1000, `limit ${String(limit)}`)
    }
  } finally {
    hostDb.close()
  }
})

test('FTS5: GET /api/v1/events/search answers 200 with the contract shape for hostile q and extreme limits', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-fts-http-'))
  const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'hygiene-host' })
  const yunnaServer = createYunnaServer({ hostDb, yunnaHome: tmpHome, homeDir: tmpHome, port: 0 })
  try {
    hostDb.appendEventsBatch(seedEvents(Date.now()))
    const { url } = await yunnaServer.listen()
    const encoded = []
    for (const q of HOSTILE_QUERIES) {
      try {
        encoded.push(encodeURIComponent(q))
      } catch (err) {
        assert.ok(err instanceof URIError, 'only lone surrogates are not URI-encodable')
      }
    }
    encoded.push('%00', '%ED%A0%80', '%FF%FE', '%', '%zz', 'a%00%22b')
    for (const q of encoded) {
      const res = await fetch(`${url}/api/v1/events/search?q=${q}&limit=20`)
      const body = await res.json()
      assert.equal(res.status, 200, `q=${q.slice(0, 40)} -> ${JSON.stringify(body).slice(0, 160)}`)
      assertRouteResponse('events.search', body)
    }
    for (const limit of ['-1', '0', '1e309', 'abc', '999999', '0x10', '', '1.9']) {
      const res = await fetch(`${url}/api/v1/events/search?q=foo&limit=${limit}`)
      const body = await res.json()
      assert.equal(res.status, 200, `limit=${limit}`)
      assertRouteResponse('events.search', body)
      assert.ok(body.events.length <= 500)
    }
  } finally {
    await yunnaServer.close()
    hostDb.close()
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('FTS5: cold read-only recall search survives hostile queries, redacts secrets and leaves no -wal/-shm', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-fts-mcp-'))
  const dbPath = path.join(tmpDir, 'host.db')
  try {
    const writer = openHostDb({ dbPath, hostId: 'hygiene-host' })
    try {
      writer.appendEventsBatch(seedEvents(Date.now()))
    } finally {
      writer.close()
    }
    assert.deepEqual(fs.readdirSync(tmpDir), ['host.db'], 'cold DB precondition: no -wal/-shm')
    const limits = [undefined, -5, 0, 1e9, 'x', null]
    let i = 0
    for (const query of [...HOSTILE_QUERIES, ...OVERSIZED_QUERIES]) {
      const res = callRecallTool('yunna_search_history', { query, limit: limits[i % limits.length] }, { dbPath })
      i += 1
      assert.ok(Array.isArray(res?.content) && typeof res.content[0]?.text === 'string', JSON.stringify(query.slice(0, 24)))
      assert.ok(!JSON.stringify(res).includes(FAKE_KEY), 'recall egress must never echo an unredacted key')
    }
    const hit = callRecallTool('yunna_search_history', { query: 'cache hit rate' }, { dbPath })
    assert.equal(hit.structuredContent.hits.length, 1)
    assert.match(hit.structuredContent.hits[0].snippet, /\[REDACTED_SECRET\]/)
    assert.deepEqual(fs.readdirSync(tmpDir), ['host.db'], 'read-only recall must not create -wal/-shm on a cold DB')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
