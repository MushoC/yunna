import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { computeCacheHitRate, queryCacheAnalytics } from '../server/cache-analytics.mjs'
import { piCollector, normalizePiLine } from '../server/collectors/pi.mjs'
import { createCollectorRegistry, startCollectorManager } from '../server/collectors/registry.mjs'
import { openHostDb } from '../server/core-db/host-db.mjs'
import { deterministicSpanId } from '../server/lib/trace-ids.mjs'
import { ulidDeterministic } from '../server/lib/ulid.mjs'
import { projectSessionFlow } from '../server/projections/session-flow.mjs'
import { formatToolLabel, routeColorVar } from '../src/lib/format.ts'

const time = Date.parse('2026-02-01T00:00:00Z')
const row = (i, type, fields) => ({ type, id: `e${i}`, parentId: i ? `e${i - 1}` : null, timestamp: new Date(time + i).toISOString(), ...fields })
const message = (i, role, fields) => row(i, 'message', { message: { role, timestamp: time + i, ...fields } })
const header = row(0, 'session', { id: 's1', version: 3, parentSession: '/sessions/--work--/2026-01-31_s0.jsonl', cwd: '~/Projects/demo' })
const usage = { input: 100, output: 32, reasoning: 12, cacheRead: 800, cacheWrite: 100, cacheWrite1h: 20, totalTokens: 1032, cost: { total: .25 } }
const lines = [
  header, row(1, 'model_change', { provider: 'openai', modelId: 'alias' }),
  message(2, 'user', { content: [{ type: 'image', data: 'skip image' }, { type: 'text', text: 'Fix this' }] }),
  message(3, 'assistant', { provider: 'openai', model: 'alias', responseModel: 'gpt-5', thinkingLevel: 'high', stopReason: 'toolUse', usage,
    content: [{ type: 'thinking', thinking: 'skip reasoning' }, { type: 'text', text: 'Checking' },
      { type: 'toolCall', id: 'tc', name: 'read', arguments: { path: 'src/page.ts', other: 'skip args' } }] }),
  message(4, 'toolResult', { toolCallId: 'tc', toolName: 'read', isError: true, content: 'missing file', usage }),
  row(5, 'usage', { kind: 'cache_warm', provider: 'openai', model: 'gpt-5', usage }),
  row(6, 'compaction', { summary: 'shorter', tokensBefore: 3800, firstKeptEntryId: 'e3', usage }),
  row(7, 'branch_summary', { fromId: 'e2', summary: 'prior work', usage }),
  row(8, 'session_info', { name: '  Demo   dev@example.org  ' }),
]
const context = () => ({ parserState: {}, originHost: 'book', resolveProjectId: cwd => path.basename(cwd) })
const parse = (ctx = context()) => lines.flatMap(line => normalizePiLine(JSON.stringify(line), ctx).events)
const attrs = e => JSON.parse(e.attrs_json)

test('Pi tree, forks, model selection, named sessions and tool errors retain deterministic ancestry', () => {
  const ctx = context()
  const [fork] = normalizePiLine(header, ctx).links
  assert.equal(fork.relation, 'forked_from')
  assert.equal(fork.created_ms, time)
  assert.equal(JSON.parse(fork.evidence_json).parent_session_id, 'pi:s0')
  const events = parse(ctx)
  assert.deepEqual(events, parse())
  assert.equal(new Set(events.map(e => e.event_id)).size, events.length)
  assert.ok(events.every(e => e.source_app === 'pi_cli' && e.project_id === 'demo' && e.session_id === 'pi:s1'))
  assert.doesNotMatch(JSON.stringify(events), /skip |dev@example/)
  const [start, change, user, call, tool, failure, nested, warm, compact, brief, branch, branchCall, info] = events
  assert.equal(attrs(start).cwd, '~/Projects/demo')
  assert.deepEqual([change.kind, change.model], ['session.model_changed', 'alias'])
  assert.deepEqual([user.kind, user.summary_text], ['turn.user', 'Fix this'])
  assert.equal(call.parent_span_id, user.span_id)
  assert.equal(call.span_id, deterministicSpanId('pi:s1:e3'))
  assert.equal(call.event_id, ulidDeterministic('pi:s1:e3', time + 3))
  assert.deepEqual([call.model, call.provider, call.summary_text, attrs(call).thinking_level], ['gpt-5', 'openai', 'Checking', 'high'])
  assert.deepEqual([tool.kind, attrs(tool).path, attrs(tool).tool_call_id], ['tool.call', 'src/page.ts', 'tc'])
  assert.deepEqual([failure.kind, failure.status, failure.summary_text], ['tool.result', 'error', 'missing file'])
  assert.equal(nested.parent_span_id, failure.span_id)
  assert.equal(attrs(warm).usage_kind, 'cache_warm')
  assert.deepEqual([compact.kind, attrs(compact).tokens_before, attrs(compact).first_kept_entry_id], ['chat.compact', 3800, 'e3'])
  assert.equal(branch.kind, 'run.summary')
  assert.equal(attrs(info).title, 'Demo [REDACTED_EMAIL]')
  assert.deepEqual([call, nested, warm, brief, branchCall], events.filter(e => e.kind === 'llm.call'))
  for (const e of events.filter(e => e.kind === 'llm.call')) {
    assert.deepEqual([e.billing_source, e.tokens_in, e.tokens_cache_rd, e.tokens_cache_wr, e.tokens_out, e.tokens_reasoning, e.cost_usd],
      ['api_key', 100, 800, 100, 32, 12, .25])
    assert.equal(computeCacheHitRate(e), .8)
  }
  assert.equal(formatToolLabel('pi_cli'), 'Pi CLI')
  assert.equal(routeColorVar('pi_cli'), 'var(--route-5)')
})

test('Pi v1 offsets, nested timestamps, missing metrics, malformed lines and missing summary usage', () => {
  for (const version of [1, 2, 3]) {
    const ctx = { ...context(), rawRef: { offset: 0 } }
    normalizePiLine({ ...header, version }, ctx)
    for (const line of ['bad', '{', null, [], '{}', { type: 'message' }, { type: 'usage', timestamp: 'invalid', usage }]) {
      assert.deepEqual(normalizePiLine(line, ctx), { events: [], links: [] })
    }
    const line = { type: 'message', message: { role: 'assistant', timestamp: time, stopReason: 'error', errorMessage: 'token=secret', model: 'a',
      usage: { output: 0, cacheWrite1h: 7, input: -1, reasoning: 2 ** 60, cacheRead: '' } } }
    const [call] = normalizePiLine(line, ctx).events
    assert.equal(call.event_id, ulidDeterministic('pi:s1:0', time))
    assert.equal(call.status, 'error')
    assert.equal(call.summary_text, 'token=[REDACTED_SECRET]')
    assert.deepEqual([call.tokens_in, call.tokens_out, call.tokens_reasoning, call.tokens_cache_rd, call.tokens_cache_wr, call.cost_usd],
      [null, 0, null, null, null, null])
    ctx.rawRef.offset += 10
    assert.notEqual(call.event_id, normalizePiLine(line, ctx).events[0].event_id)
    for (const type of ['compaction', 'branch_summary']) assert.equal(normalizePiLine(row(10, type, {}), ctx).events.length, 1)
    const [plain] = normalizePiLine(message(11, 'user', { content: 'plain' }), ctx).events
    assert.equal(plain.summary_text, 'plain')
    assert.equal(normalizePiLine(message(12, 'assistant', { model: 'original' }), ctx).events[0].model, 'original')
  }
})

test('Pi ingestion resumes across batches and duplicate roots without double billing or artificial context drops', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-pi-'))
  const prior = process.env.PI_CODING_AGENT_DIR
  t.after(() => {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prior
    fs.rmSync(home, { recursive: true, force: true })
  })
  process.env.PI_CODING_AGENT_DIR = path.join(home, '.pi', 'agent')
  assert.equal(piCollector.defaultPaths(home).length, 1)
  process.env.PI_CODING_AGENT_DIR = path.join(home, 'extra')
  const files = piCollector.defaultPaths(home).map(root => {
    const dir = path.join(root.path, '--work-demo--')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, '2026-02-01_s1.jsonl')
    fs.writeFileSync(file, JSON.stringify(header) + '\nbroken\n')
    return file
  })
  assert.equal(files.length, 2)
  assert.equal(piCollector.shouldIncludeFile('backup.jsonl.bak'), false)
  assert.deepEqual(piCollector.detect({ homeDir: home }).roots.map(r => r.recentFiles), [1, 1])
  const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'book' })
  const registry = createCollectorRegistry([piCollector])
  const scan = async () => {
    const manager = startCollectorManager({ registry, hostDb, hostId: 'book', homeDir: home, watch: false })
    try { await manager.bootstrap() } finally { await manager.close() }
  }
  t.after(() => hostDb.close())
  await scan()
  const body = lines.map(e => JSON.stringify(e)).join('\n') + '\n'
  fs.appendFileSync(files[1], body.slice(body.indexOf('\n') + 1))
  await scan()
  fs.writeFileSync(files[0], body)
  await scan()
  await scan()
  const db = hostDb.db
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM trace_events').get().n, parse().length)
  const row = db.prepare('SELECT * FROM sessions_view').get()
  assert.deepEqual([row.title, row.project_id, row.parent_session_id, row.tokens_out], ['Demo [REDACTED_EMAIL]', 'demo', 'pi:s0', 160])
  assert.equal(db.prepare('SELECT count(*) AS n FROM trace_links').get().n, 1)
  const { totals } = queryCacheAnalytics(hostDb, null, { sinceMs: time - 1, untilMs: time + 100 })
  assert.deepEqual([totals.calls, totals.cache_hit_rate, totals.api_cost_usd, totals.sub_cost_usd], [5, .8, 1.25, 0])
  const calls = hostDb.querySessionCalls(['pi:s1'])
  const flow = projectSessionFlow(calls, { context: true })['pi:s1']
  assert.deepEqual([flow.calls, flow.compactions, flow.peak_tokens, flow.compaction_ms, flow.context], [5, 1, 3800, [time + 6], [[time + 3, 1000]]])
  assert.equal(projectSessionFlow(calls)['pi:s1'].compactions, 1)
  assert.equal(fs.readFileSync(files[0], 'utf8'), body)
})
