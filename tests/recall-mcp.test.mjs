import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { sessionTopicLinkPath } from '../server/contracts/api-contract.mjs'
import { SUBSCRIPTION_QUOTA_IDS } from '../server/contracts/subscription-quota.mjs'
import { openHostDb, randomSpanId, randomTraceId } from '../server/core-db/host-db.mjs'
import { startYunnaStack } from '../server/index.mjs'
import { deterministicSpanId } from '../server/lib/trace-ids.mjs'
import { ulid } from '../server/lib/ulid.mjs'
import { callRecallTool, RECALL_TOOLS } from '../server/recall-mcp.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MCP_BIN = path.resolve(__dirname, '../bin/yunna-recall-mcp.mjs')

test('Read-only recall MCP searches history without mutating DB and redacts secrets', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-mcp-'))
  const dbPath = path.join(tmpDir, 'host.db')
  const fakeKey = ['sk', 'proj', '1234567890abcdef1234567890'].join('-')
  const hostDb = openHostDb({ dbPath, hostId: 'local-dev' })
  try {
    const now = Date.now()
    hostDb.appendEventsBatch([
      {
        event_id: ulid(now),
        trace_id: randomTraceId(),
        span_id: randomSpanId(),
        source_kind: 'cli',
        source_app: 'claude_code',
        origin_host: 'local-dev',
        project_id: 'yunna',
        session_id: 'sess-recall-1',
        kind: 'turn.user',
        actor: 'user',
        status: 'ok',
        ts_ms: now,
        summary_text: `Investigate prompt cache hit rate drops with key ${fakeKey}`,
      },
    ])
  } finally {
    hostDb.close()
  }

  try {
    assert.ok(RECALL_TOOLS.length >= 4)
    const searchRes = callRecallTool('yunna_search_history', { query: 'cache hit rate' }, { dbPath })
    const serialized = typeof searchRes === 'string' ? searchRes : JSON.stringify(searchRes)
    assert.match(serialized, /cache hit rate/i)
    // Egress redactor must mask API keys
    assert.ok(!serialized.includes(fakeKey))
    assert.match(serialized, /\[REDACTED_SECRET\]/)

    // Verify stdio bin does not double-wrap tool results and preserves isError + yunna_* naming
    const inputLines = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'yunna_search_history', arguments: { query: 'cache hit rate' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'yunna_search_history', arguments: { query: '' } } }),
    ].join('\n') + '\n'
    const proc = spawnSync(process.execPath, [MCP_BIN], {
      input: inputLines,
      encoding: 'utf8',
      env: { ...process.env, YUNNA_HOST_DB: dbPath },
    })
    assert.equal(proc.status, 0, proc.stderr)
    const responses = proc.stdout.trim().split('\n').map(l => JSON.parse(l))
    assert.equal(responses.length, 2)
    assert.ok(Array.isArray(responses[0].result.content))
    assert.ok(!responses[0].result.content[0].text.startsWith('{\n  "content"'), 'MCP bin must not double-wrap result')
    assert.ok(!responses[0].result.content[0].text.includes(fakeKey))
    assert.equal(responses[1].result.isError, true, 'MCP bin must preserve isError on tool error')
    assert.match(responses[1].result.content[0].text, /yunna_search_history/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('subscription Recall reads cold and active caches, uses stored prices and never creates or appends WAL', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-quota-mcp-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dbPath = path.join(dir, 'host.db')
  const now = () => 1_800_000_000_000
  const host = openHostDb({ dbPath, hostId: 'unit-host' })
  const tool = RECALL_TOOLS.find(t => t.name === 'yunna_get_subscription_quota')
  assert.equal(tool.annotations.readOnlyHint, true)
  assert.deepEqual(tool.inputSchema.properties.provider.enum, SUBSCRIPTION_QUOTA_IDS)
  const read = args => callRecallTool(tool.name, args, { dbPath, now })
  try {
    host.pluginKvSet('_system.quota', 'snapshot', { schema_version: 1, providers: { claude: {
      provider: 'claude', status: 'ok', stale: false, fetched_at_ms: now() - 12_345,
      plan: 'Pro dev@example.org', detail: 'token=fixture-secret',
      windows: [{ label: 'Weekly', used_percent: 18, resets_at: new Date(now()).toISOString() }],
    } } })
    host.pluginKvSet('_system.pricing', 'catalog', { prices: { 'unit-model': { input: 4, output: 8, cache_read: 1 } } })
    host.appendEventsBatch([{ source_app: 'claude_cli', source_kind: 'cli', origin_host: 'other-host',
      ts_ms: now() - 1000, kind: 'llm.call', model: 'unit-model', tokens_in: 500_000, cost_usd: 0, billing_source: 'subscription' }])
    const wal = fs.readFileSync(dbPath + '-wal')
    const all = read({}).structuredContent
    assert.deepEqual(all.providers.map(p => p.provider), SUBSCRIPTION_QUOTA_IDS)
    assert.equal(all.host_id, 'unit-host')
    assert.equal(all.usage_scope, 'synced_hosts')
    assert.equal(all.observed_at_ms, now())
    assert.equal(all.snapshot_age_ms, 12_345)
    assert.equal(read({ provider: 'unknown' }).isError, true)
    assert.deepEqual(fs.readFileSync(dbPath + '-wal'), wal)
  } finally {
    host.close()
  }
  const before = fs.readFileSync(dbPath)
  const result = read({ provider: 'claude' })
  assert.doesNotMatch(JSON.stringify(result), /refreshing|dev@example|fixture-secret/)
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
  const { providers } = result.structuredContent
  assert.equal(providers.length, 1)
  const [p] = providers
  assert.deepEqual([p.provider, p.expired, p.windows[0].expired, p.snapshot_age_ms], ['claude', true, true, 12_345])
  assert.deepEqual([p.window_kind, p.weekly_calls, p.weekly_est_usd], ['rolling_7d', 1, 2])
  assert.deepEqual(fs.readFileSync(dbPath), before)
  assert.deepEqual(fs.readdirSync(dir), ['host.db'])
})

test('opening an existing host.db sheds its unused indexes in place: same version, append-only rows, and recall still follows span links', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-index-'))
  const dbPath = path.join(tmpDir, 'host.db')
  const indexes = db => db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'trace_events' AND sql IS NOT NULL").all().map(r => r.name)
  try {
    let hostDb = openHostDb({ dbPath, hostId: 'local-dev' })
    const now = Date.now()
    const start = (id, at) => ({
      event_id: ulid(at), trace_id: randomTraceId(), span_id: deterministicSpanId(`session:${id}`), source_kind: 'cli', source_app: 'codex_cli',
      session_id: id, kind: 'session.start', actor: 'system', status: 'ok', ts_ms: at, summary_text: `session ${id}`,
    })
    hostDb.appendEventsBatch([start('codex:parent', now - 2_000), start('codex:child', now - 1_000)])
    hostDb.insertTraceLinks([{
      link_id: 'link-1', from_span_id: deterministicSpanId('session:codex:parent'), to_span_id: deterministicSpanId('session:codex:child'),
      trace_id: randomTraceId(), relation: 'forked_from', confidence: 'exact', evidence_json: '{}', created_ms: now,
    }])
    // What a database written by v0.1.0 still carries
    hostDb.db.exec(`CREATE INDEX idx_te_trace_span ON trace_events(trace_id, span_id);
      CREATE INDEX idx_te_origin_cursor ON trace_events(origin_host, origin_seq);
      CREATE INDEX idx_trace_events_span_id ON trace_events(span_id, session_id) WHERE span_id IS NOT NULL;
      DROP INDEX idx_te_session_span;`)
    hostDb.close()

    hostDb = openHostDb({ dbPath, hostId: 'local-dev' })
    const names = indexes(hostDb.db)
    assert.deepEqual(names.filter(n => ['idx_te_trace_span', 'idx_te_origin_cursor', 'idx_trace_events_span_id'].includes(n)), [])
    assert.ok(names.includes('idx_te_session_span') && names.includes('idx_te_source_ts'), 'fleet pins idx_te_source_ts by name')
    assert.equal(hostDb.db.prepare('PRAGMA user_version').get()?.user_version, 5)
    assert.throws(() => hostDb.db.exec("UPDATE trace_events SET status = 'error'"), /append|immutable|只增|DESK/i)
    assert.throws(() => hostDb.db.exec('DELETE FROM trace_events'), /append|immutable|只增|DESK/i)
    hostDb.close()

    assert.match(JSON.stringify(callRecallTool('yunna_get_topic_timeline', { id: 'codex:child' }, { dbPath })), /codex:parent 后（trace_link）/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('recall groups sessions exactly as the board does after a link is made and after it is taken back', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-links-'))
  const stack = await startYunnaStack({
    homeDir: home, yunnaHome: home, hostId: 'local', port: 0, watch: false, probes: { networkPricing: false, allowSystemHostProbe: false },
  })
  try {
    const now = Date.now()
    const said = (session_id, ts_ms, attrs = {}) => ({ session_id, ts_ms, source_kind: 'cli', source_app: 'codex_cli', kind: 'turn.user', summary_text: session_id, attrs })
    // gamma was started by alpha; beta is on its own
    stack.hostDb.appendEventsBatch([said('alpha', now - 3_000), said('beta', now - 2_000), said('gamma', now - 1_000, { parent_session_id: 'alpha' })])
    const link = async (id, parent) => {
      const res = await fetch(stack.endpoint.url + sessionTopicLinkPath(id), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parent_session_id: parent }),
      })
      assert.equal(res.status, 200)
    }
    const sizes = async () => {
      const count = topics => Object.fromEntries(topics.map(t => [t.topic_id, t.session_count]).sort())
      const recall = count(callRecallTool('yunna_list_recent_topics', {}, { dbPath: path.join(home, 'host.db') }).structuredContent.topics)
      const board = await (await fetch(`${stack.endpoint.url}/api/v1/board/summary`)).json()
      assert.deepEqual(recall, count(board.topics))
      return recall
    }
    assert.deepEqual(await sizes(), { alpha: 2, beta: 1 })
    await link('beta', 'alpha')
    assert.deepEqual(await sizes(), { alpha: 3 })
    await link('beta', null)
    assert.deepEqual(await sizes(), { alpha: 2, beta: 1 })
    await link('gamma', null)
    assert.deepEqual(await sizes(), { alpha: 1, beta: 1, gamma: 1 }, 'taking a session out also overrides the parent found automatically')
  } finally {
    await stack.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('Recall MCP folds user home paths and egress-redact covers additional secret formats', async () => {
  const { redactEgressJson, redactEgressText, redactPrivatePaths } = await import('../server/lib/egress-redact.mjs')
  const fakeUnix = ['', 'Users', 'alice', '.yunna', 'host.db'].join('/')
  const missing = callRecallTool('yunna_list_recent_topics', {}, { env: { YUNNA_HOST_DB: fakeUnix } })
  assert.equal(missing.isError, true)
  assert.equal(missing.structuredContent.db_path, '~/.yunna/host.db')
  assert.ok(!JSON.stringify(missing).includes('alice'))

  assert.equal(redactPrivatePaths(['C:', 'Users', 'alice', 'project'].join('\\')), '~\\project')
  assert.equal(redactPrivatePaths('https://' + ['mybox', 'custom-net', 'ts', 'net'].join('.') + '/api'), 'https://[TAILNET_HOST]/api')

  for (const sample of [
    'AWS_SECRET_ACCESS_KEY=abcd1234efgh5678',
    'Cookie: sid=abcd1234efgh5678',
    'npm_' + 'a'.repeat(36),
    'glpat-' + 'b'.repeat(20),
    'hf_' + 'c'.repeat(30),
  ]) {
    const out = redactEgressText(sample)
    assert.ok(out.total >= 1, `should redact ${sample}`)
    assert.ok(out.text.includes('[REDACTED_SECRET]'))
  }
  const nested = redactEgressJson({ cookie: 'sid=123', password: 123456, secret: { value: 'top' } }).value
  assert.equal(nested.cookie, '[REDACTED_SECRET]')
  assert.equal(nested.password, '[REDACTED_SECRET]')
  assert.equal(nested.secret, '[REDACTED_SECRET]')
})
