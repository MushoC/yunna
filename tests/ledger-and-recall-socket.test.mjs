import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertRouteResponse } from '../server/contracts/api-contract.mjs'
import { queryCacheAnalytics } from '../server/cache-analytics.mjs'
import { openHostDb } from '../server/core-db/host-db.mjs'
import { startYunnaStack } from '../server/index.mjs'
import { resolveLedgerArchivesDir } from '../server/lib/paths.mjs'
import { hydrateTraceRow, packTraceColumns } from '../server/lib/trace-zstd-codec.mjs'
import { randomSpanId, randomTraceId } from '../server/lib/trace-ids.mjs'
import { ulid } from '../server/lib/ulid.mjs'
import { callRecallTool } from '../server/recall-mcp.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const RECALL_BIN = path.resolve(__dirname, '../bin/yunna-recall-mcp.mjs')
const DAY_MS = 24 * 3_600_000

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('trace-zstd-codec packs repetitive paths and hydrates byte-for-byte losslessly', () => {
  const dict = new Map()
  const rev = new Map()
  let nextId = 1
  const intern = p => {
    if (!dict.has(p)) {
      dict.set(p, nextId)
      rev.set(nextId, p)
      nextId += 1
    }
    return dict.get(p)
  }

  const originalAttrs = JSON.stringify({
    cwd: '/workspace/synthetic-project/packages/core',
    source_path: '/tmp/synthetic-cli/sessions/2026/12/rollout-session-alpha-"quoted".jsonl',
    git_branch: 'feat/compact-ledger',
    content: 'Implement lossless Zstd column packing with path interning across 1M rows. '.repeat(6),
    tool_name: 'edit_file',
    exit_code: 0,
  })
  const originalRawRef = JSON.stringify({
    path: '/tmp/synthetic-cli/sessions/2026/12/rollout-session-alpha-"quoted".jsonl',
    line: 42,
  })

  const packed = packTraceColumns({
    session_id: 'sess-codec-1',
    source_kind: 'cli',
    kind: 'tool.call',
    attrs_json: originalAttrs,
    raw_ref_json: originalRawRef,
  }, intern)

  assert.ok(packed.attrs_zst instanceof Uint8Array && packed.attrs_zst.byteLength > 0)
  assert.ok(packed.raw_zst instanceof Uint8Array && packed.raw_zst.byteLength > 0)
  assert.equal(packed.raw_ref_json, null)
  // SQL-indexed scalar hint stays in narrow attrs_json while bulky content & paths move to attrs_zst
  const narrow = JSON.parse(packed.attrs_json)
  assert.equal(narrow.git_branch, 'feat/compact-ledger')
  assert.equal(narrow.content, undefined)
  assert.equal(narrow.source_path, undefined)
  assert.equal(dict.size, 2)

  const hydrated = hydrateTraceRow({
    seq: 1,
    attrs_json: packed.attrs_json,
    raw_ref_json: packed.raw_ref_json,
    attrs_zst: packed.attrs_zst,
    raw_zst: packed.raw_zst,
  }, id => rev.get(id) ?? null)

  assert.equal(hydrated.attrs_json, originalAttrs)
  assert.equal(hydrated.raw_ref_json, originalRawRef)
  assert.equal('attrs_zst' in hydrated, false)
  assert.equal('raw_zst' in hydrated, false)
})

test('2B (ledger_only) prunes >30d step rows while preserving rollups, session anchors, watermarks, and immutability triggers', t => {
  const dir = makeTempDir('yunna-ledger-2b-')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dbPath = path.join(dir, 'host.db')
  const nowMs = Date.UTC(2026, 11, 31, 12, 0, 0)
  const oldMs = nowMs - 45 * DAY_MS
  const hotMs = nowMs - 2 * DAY_MS

  const hostDb = openHostDb({ dbPath, hostId: 'host-alpha' })
  t.after(() => hostDb.close())

  const traceId = randomTraceId()
  // 1. Old session start + topic link + fine-grained llm.call + tool.call (45 days old)
  hostDb.appendEventsBatch([
    {
      event_id: ulid(oldMs),
      trace_id: traceId,
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'codex_cli',
      session_id: 'sess-old',
      project_id: 'proj-alpha',
      kind: 'session.start',
      ts_ms: oldMs,
      summary_text: 'Old architectural session',
      attrs_json: JSON.stringify({ cwd: '/workspace/proj-alpha', title: 'Old architectural session' }),
    },
    {
      event_id: ulid(oldMs + 100),
      trace_id: traceId,
      span_id: randomSpanId(),
      source_kind: 'yunna',
      source_app: 'yunna',
      session_id: 'sess-old',
      project_id: 'proj-alpha',
      kind: 'session.topic.linked',
      ts_ms: oldMs + 100,
      summary_text: 'Linked topic',
      attrs_json: JSON.stringify({ parent_session_id: 'sess-root' }),
    },
    {
      event_id: ulid(oldMs + 200),
      trace_id: traceId,
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'codex_cli',
      session_id: 'sess-old',
      project_id: 'proj-alpha',
      kind: 'llm.call',
      model: 'gpt-5',
      billing_source: 'api',
      tokens_in: 12000,
      tokens_out: 1500,
      cost_usd: 0.42,
      ts_ms: oldMs + 200,
      summary_text: 'Old step call 1',
      attrs_json: JSON.stringify({ cwd: '/workspace/proj-alpha', source_path: '/tmp/codex/old-rollout.jsonl', detail: 'x'.repeat(300) }),
    },
    {
      event_id: ulid(oldMs + 300),
      trace_id: traceId,
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'codex_cli',
      session_id: 'sess-old',
      project_id: 'proj-alpha',
      kind: 'tool.call',
      ts_ms: oldMs + 300,
      summary_text: 'Old tool execution',
      attrs_json: JSON.stringify({ cwd: '/workspace/proj-alpha', source_path: '/tmp/codex/old-rollout.jsonl', output: 'y'.repeat(300) }),
    },
    // 2. Hot event on host-alpha (2 days old) so host-alpha watermark advances past oldMs
    {
      event_id: ulid(hotMs),
      trace_id: randomTraceId(),
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'codex_cli',
      session_id: 'sess-hot',
      project_id: 'proj-alpha',
      kind: 'llm.call',
      model: 'gpt-5',
      billing_source: 'api',
      tokens_in: 4000,
      tokens_out: 500,
      cost_usd: 0.12,
      ts_ms: hotMs,
      summary_text: 'Recent hot call',
      attrs_json: JSON.stringify({ cwd: '/workspace/proj-alpha', source_path: '/tmp/codex/hot-rollout.jsonl' }),
    },
  ])

  // Remote spoke whose ONLY event is 45 days old — vector-clock head anchor MUST NOT be pruned!
  hostDb.applyDeltaBatch([
    {
      event_id: ulid(oldMs + 500),
      trace_id: randomTraceId(),
      span_id: randomSpanId(),
      origin_host: 'spoke-dormant',
      origin_seq: 9,
      lamport_ts: 9,
      source_kind: 'cli',
      source_app: 'claude_cli',
      session_id: 'sess-remote-old',
      kind: 'tool.call',
      ts_ms: oldMs + 500,
      summary_text: 'Dormant spoke last known step',
      attrs_json: JSON.stringify({ cwd: '/workspace/remote' }),
    },
  ])

  const rollupsBefore = hostDb.db.prepare('SELECT SUM(tokens_in) AS ti, ROUND(SUM(cost_usd), 4) AS cost FROM usage_daily_rollup').get()
  const usage90Before = queryCacheAnalytics(hostDb, null, { sinceMs: nowMs - 90 * DAY_MS, untilMs: nowMs })
  const watermarksBefore = hostDb.getOriginWatermarks()

  const preStatus = hostDb.getLedgerStatus({ mode: 'ledger_only', hotDays: 30, nowMs })
  assertRouteResponse('ledger.status', preStatus)
  // Non-billing old tool.call is prunable; billing llm.call, session.*, hot event, and spoke-dormant max-origin_seq are permanently protected!
  assert.equal(preStatus.prunable_events, 1)

  const report = hostDb.compactLedger({ mode: 'ledger_only', hotDays: 30, nowMs })
  assertRouteResponse('ledger.compact', report)
  assert.equal(report.pruned_events, 1)
  assert.equal(report.archived_events, 0)

  const rollupsAfter = hostDb.db.prepare('SELECT SUM(tokens_in) AS ti, ROUND(SUM(cost_usd), 4) AS cost FROM usage_daily_rollup').get()
  const usage90After = queryCacheAnalytics(hostDb, null, { sinceMs: nowMs - 90 * DAY_MS, untilMs: nowMs })
  assert.deepEqual(rollupsAfter, rollupsBefore)
  assert.equal(usage90After.totals.api_cost_usd, usage90Before.totals.api_cost_usd, '90-day usage analytics must remain 100% exact after 2B pruning')
  assert.deepEqual(hostDb.getOriginWatermarks(), watermarksBefore)

  const remainingKinds = hostDb.db.prepare('SELECT kind FROM trace_events ORDER BY seq ASC').all().map(r => r.kind)
  assert.deepEqual(remainingKinds, ['session.start', 'session.topic.linked', 'llm.call', 'llm.call', 'tool.call'])

  // Immutability triggers MUST be active after compactLedger finishes
  assert.throws(() => {
    hostDb.db.prepare('DELETE FROM trace_events WHERE seq = 1').run()
  }, /DESK_TRACE_IMMUTABLE/)
})

test('2A (cold_archive) exports .jsonl.zst bundles and Recall MCP searches archived hits transparently', async t => {
  const yunnaHome = makeTempDir('yunna-ledger-2a-')
  t.after(() => fs.rmSync(yunnaHome, { recursive: true, force: true }))
  const dbPath = path.join(yunnaHome, 'host.db')
  const archivesDir = resolveLedgerArchivesDir({ yunnaHome })
  const nowMs = Date.UTC(2026, 11, 31, 12, 0, 0)
  const oldMs = Date.UTC(2026, 9, 15, 10, 0, 0) // 2026-10

  const hostDb = openHostDb({ dbPath, hostId: 'host-beta' })
  t.after(() => hostDb.close())

  hostDb.appendEventsBatch([
    {
      event_id: ulid(oldMs),
      trace_id: randomTraceId(),
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'claude_cli',
      session_id: 'sess-october',
      project_id: 'proj-kintsugi',
      kind: 'turn.user',
      ts_ms: oldMs,
      summary_text: 'Design kintsugi ceramic timeline with horizon bands',
      attrs_json: JSON.stringify({
        cwd: '/workspace/proj-kintsugi',
        source_path: '/tmp/claude/october.jsonl',
        title: 'October Timeline Study',
      }),
    },
    {
      event_id: ulid(oldMs + 1000),
      trace_id: randomTraceId(),
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'claude_cli',
      session_id: 'sess-october',
      project_id: 'proj-kintsugi',
      kind: 'turn.assistant',
      ts_ms: oldMs + 1000,
      summary_text: 'Adopted rare-keyword-october-amber-glaze in macro lane',
      attrs_json: JSON.stringify({
        cwd: '/workspace/proj-kintsugi',
        source_path: '/tmp/claude/october.jsonl',
      }),
    },
    {
      event_id: ulid(nowMs - 1000),
      trace_id: randomTraceId(),
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'claude_cli',
      session_id: 'sess-recent',
      project_id: 'proj-kintsugi',
      kind: 'turn.user',
      ts_ms: nowMs - 1000,
      summary_text: 'Recent turn keeping host watermark current',
      attrs_json: JSON.stringify({ cwd: '/workspace/proj-kintsugi' }),
    },
  ])

  const report = hostDb.compactLedger({
    mode: 'cold_archive',
    hotDays: 30,
    archivesDir,
    nowMs,
  })
  assert.equal(report.pruned_events, 2)
  assert.equal(report.archived_events, 2)
  assert.deepEqual(report.archive_files, ['events-2026-10.jsonl.zst'])

  // Pruned from SQLite trace_events, yet searchable via Recall MCP cold archive reader!
  const remainingInSql = hostDb.db.prepare("SELECT COUNT(*) AS n FROM trace_events WHERE session_id = 'sess-october'").get().n
  assert.equal(remainingInSql, 0)

  const recallRes = await callRecallTool('yunna_search_history', {
    query: 'rare-keyword-october-amber-glaze',
    include_archived: true,
  }, {
    dbPath,
    env: { YUNNA_HOME: yunnaHome },
    now: () => nowMs,
  })
  assert.equal(recallRes.isError, undefined)
  assert.equal(recallRes.structuredContent.hits.length, 1)
  assert.equal(recallRes.structuredContent.hits[0].session_id, 'sess-october')
})

test('yunna-recall-mcp proxies over daemon recall.sock and falls back cleanly when daemon stops', async t => {
  const yunnaHome = makeTempDir('yunna-sock-')
  t.after(() => fs.rmSync(yunnaHome, { recursive: true, force: true }))

  const stack = await startYunnaStack({
    yunnaHome,
    hostId: 'host-sock-test',
    port: 0,
    watch: false,
    networkPricing: false,
    probes: {
      allowSystemHostProbe: false,
      probeTailscale: async () => ({ available: false, running: false, self: null, peers: [] }),
      probeFleet: async () => ({ observed_ms: Date.now(), devices: [], services: [], projects: [] }),
    },
  })
  let stackClosed = false
  t.after(async () => {
    if (!stackClosed) await stack.close()
  })

  stack.hostDb.appendEventsBatch([
    {
      event_id: ulid(),
      trace_id: randomTraceId(),
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'codex_cli',
      session_id: 'sess-socket-proxy',
      project_id: 'proj-socket',
      kind: 'turn.user',
      ts_ms: Date.now(),
      summary_text: 'Verify single-daemon Unix socket recall proxy',
      attrs_json: JSON.stringify({ title: 'Socket Proxy Verification', cwd: '/workspace/proj-socket' }),
    },
  ])

  // HTTP ledger status & compact endpoints also work end-to-end
  const statusRes = await fetch(`${stack.endpoint.url}/api/v1/ledger/status`)
  assert.equal(statusRes.status, 200)
  const statusBody = await statusRes.json()
  assertRouteResponse('ledger.status', statusBody)
  assert.equal(statusBody.mode, 'ledger_only')

  const compactRes = await fetch(`${stack.endpoint.url}/api/v1/ledger/compact`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'cold_archive', hot_days: 30, vacuum: false }),
  })
  assert.equal(compactRes.status, 200)
  const compactBody = await compactRes.json()
  assertRouteResponse('ledger.compact', compactBody)
  assert.equal(compactBody.mode, 'cold_archive')

  async function rpcOverStdio(requests) {
    const child = spawn(process.execPath, [RECALL_BIN], {
      env: {
        ...process.env,
        YUNNA_HOME: yunnaHome,
        YUNNA_HOST_DB: '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
    const responses = []
    const iter = rl[Symbol.asyncIterator]()
    try {
      for (const req of requests) {
        child.stdin.write(`${JSON.stringify(req)}\n`)
        const next = await iter.next()
        assert.equal(next.done, false)
        responses.push(JSON.parse(next.value))
      }
    } finally {
      child.stdin.end()
      rl.close()
      child.kill()
    }
    return responses
  }

  // 1. Live daemon running -> proxies over recall.sock
  if (process.platform !== 'win32') {
    assert.ok(stack.recallSocketPath && fs.existsSync(stack.recallSocketPath))
  }
  const [listResp, searchResp] = await rpcOverStdio([
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'yunna_search_history', arguments: { query: 'Unix socket recall proxy' } },
    },
  ])
  assert.ok(Array.isArray(listResp.result?.tools) && listResp.result.tools.length >= 5)
  assert.equal(searchResp.result?.structuredContent?.hits?.[0]?.session_id, 'sess-socket-proxy')

  // 2. Daemon stopped -> falls back seamlessly to local read-only SQLite
  await stack.close()
  stackClosed = true

  const [offlineResp] = await rpcOverStdio([
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'yunna_search_history', arguments: { query: 'Unix socket recall proxy' } },
    },
  ])
  assert.equal(offlineResp.result?.structuredContent?.hits?.[0]?.session_id, 'sess-socket-proxy')
})

test('regression: transaction rollback clears path dictionary cache, repeated compactLedger never drops attrs_zst, and strict 2A hydration aborts on missing dictionary', t => {
  const dir = makeTempDir('yunna-peer-reg-')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dbPath = path.join(dir, 'host.db')
  const archivesDir = path.join(dir, 'archives')
  const nowMs = Date.UTC(2026, 11, 31, 12, 0, 0)
  const oldMs = nowMs - 60 * DAY_MS

  const hostDb = openHostDb({ dbPath, hostId: 'host-reg' })
  t.after(() => hostDb.close())

  // 1. P0 #1: Rolled-back batch must never poison pathToId / idToPath mapping
  assert.throws(() => {
    hostDb.appendEventsBatch([
      {
        event_id: ulid(oldMs),
        trace_id: randomTraceId(),
        span_id: randomSpanId(),
        source_kind: 'cli',
        source_app: 'codex_cli',
        session_id: 's-rb',
        kind: 'tool.call',
        ts_ms: oldMs,
        summary_text: 'rollback candidate',
        attrs_json: JSON.stringify({ cwd: '/workspace/path-alpha-first', detail: 'x'.repeat(120) }),
      },
      {}, // invalid event triggers transaction rollback
    ])
  })

  hostDb.appendEventsBatch([
    {
      event_id: ulid(oldMs + 10),
      trace_id: randomTraceId(),
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'codex_cli',
      session_id: 's-rb',
      kind: 'tool.call',
      ts_ms: oldMs + 10,
      summary_text: 'valid beta',
      attrs_json: JSON.stringify({ cwd: '/workspace/path-beta-second', detail: 'x'.repeat(120) }),
    },
    {
      event_id: ulid(oldMs + 20),
      trace_id: randomTraceId(),
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'codex_cli',
      session_id: 's-rb',
      kind: 'tool.call',
      ts_ms: oldMs + 20,
      summary_text: 'valid alpha',
      attrs_json: JSON.stringify({ cwd: '/workspace/path-alpha-first', detail: 'x'.repeat(120) }),
    },
    // 2. P0 #2: Row with packed attrs_zst (multibyte git_branch) + unbeneficial raw_ref_json survives multiple compactLedger() passes
    {
      event_id: ulid(nowMs - 1000),
      trace_id: randomTraceId(),
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'codex_cli',
      session_id: 's-hot-keep',
      kind: 'tool.call',
      ts_ms: nowMs - 1000,
      summary_text: 'multibyte hot row',
      attrs_json: JSON.stringify({ content: 'KeepBody'.repeat(90), git_branch: '中文分支名称'.repeat(15) }),
      raw_ref_json: '{"short":"123456789012345678901234567890"}',
    },
  ])

  const hydratedRows = hostDb.db.prepare("SELECT * FROM trace_events WHERE session_id = 's-rb' ORDER BY seq").all().map(r => hostDb.hydrateEvent(r))
  assert.equal(JSON.parse(hydratedRows[0].attrs_json).cwd, '/workspace/path-beta-second')
  assert.equal(JSON.parse(hydratedRows[1].attrs_json).cwd, '/workspace/path-alpha-first')

  hostDb.compactLedger({ mode: 'ledger_only', hotDays: 30, nowMs, vacuum: false })
  hostDb.compactLedger({ mode: 'ledger_only', hotDays: 30, nowMs, vacuum: false })
  const keptHot = hostDb.hydrateEvent(hostDb.db.prepare("SELECT * FROM trace_events WHERE session_id = 's-hot-keep'").get())
  assert.equal(JSON.parse(keptHot.attrs_json).content, 'KeepBody'.repeat(90))

  // 3. P0 #3 & P1 #12: Simulate missing source_files entry -> 2A cold_archive throws, rolls back DELETE, and leaves zero .jsonl.zst
  hostDb.appendEventsBatch([
    {
      event_id: ulid(oldMs + 50),
      trace_id: randomTraceId(),
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'codex_cli',
      session_id: 's-corrupt-guard',
      kind: 'tool.call',
      ts_ms: oldMs + 50,
      summary_text: 'guarded old row',
      attrs_json: JSON.stringify({ cwd: '/workspace/missing-dict-entry-test', detail: 'z'.repeat(120) }),
    },
    {
      event_id: ulid(nowMs),
      trace_id: randomTraceId(),
      span_id: randomSpanId(),
      source_kind: 'cli',
      source_app: 'codex_cli',
      session_id: 's-corrupt-guard',
      kind: 'turn.user',
      ts_ms: nowMs,
      summary_text: 'head anchor',
    },
  ])
  hostDb.db.prepare("DELETE FROM source_files WHERE path = '/workspace/missing-dict-entry-test'").run()
  // Re-open so in-memory idToPath cache is empty and must hit SQLite source_files
  const reopened = openHostDb({ dbPath, hostId: 'host-reg' })
  t.after(() => reopened.close())

  const countBefore = reopened.db.prepare('SELECT COUNT(*) AS n FROM trace_events').get().n
  assert.throws(() => {
    reopened.compactLedger({ mode: 'cold_archive', hotDays: 30, archivesDir, nowMs, vacuum: false })
  }, { code: 'YUNNA_CODEC_MISSING_PATH' })
  assert.equal(reopened.db.prepare('SELECT COUNT(*) AS n FROM trace_events').get().n, countBefore, 'DELETE must roll back when hydration fails')
  assert.equal(fs.existsSync(archivesDir) ? fs.readdirSync(archivesDir).length : 0, 0, 'no corrupt archive file may be published')
})
