import assert from 'node:assert/strict'
import test from 'node:test'
import { batchTraceEvents, subscribeLiveStream } from '../src/lib/stream-client.ts'
import { SUBSCRIPTION_QUOTA_PROVIDERS } from '../server/contracts/api-contract.mjs'
import { quotaAmount, quotaView } from '../src/lib/subscription-quota.ts'
import { formatTokens, singleLine } from '../src/lib/format.ts'
import { openHostDb } from '../server/core-db/host-db.mjs'
import { buildBoardSummary } from '../server/projections/board-summary.mjs'
import { filterTopics, projectIndex, resolveScope, UNASSIGNED } from '../src/lib/topic-filters.ts'
import { buildProgressItems, isMuseActivity } from '../src/lib/event-noise.ts'
import { readMuseStatus, setMusePaused } from '../server/lib/muse-bridge.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('quota card distinguishes a verified zero, stale and expired readings, unavailable windows and unpriced calls', () => {
  const spec = SUBSCRIPTION_QUOTA_PROVIDERS.find(p => p.id === 'antigravity')
  const now = Date.UTC(2026, 0, 1)
  const weekly = { label: 'Gemini weekly', used_percent: 0, window_minutes: 10080, resets_at: new Date(now + 1).toISOString() }
  const other = { ...weekly, label: 'Claude weekly', used_percent: 95 }
  const entry = { provider: spec.id, status: 'ok', windows: [other, weekly], weekly_calls: 3, weekly_est_usd: 12.4 }
  assert.equal(quotaView(spec, entry, now).percent, 0)
  assert.equal(quotaView(spec, entry, now + 1).state, 'expired')
  assert.equal(quotaView(spec, entry, now + 1).percent, null)
  assert.equal(quotaView(spec, { ...entry, stale: true }, now).state, 'stale')
  assert.equal(quotaView(spec, entry, now, true).state, 'stale')
  assert.equal(quotaView(spec, { ...entry, windows: [other] }, now).state, 'no_windows')
  assert.equal(quotaView(spec, { ...entry, error_code: 'logged_out', stale: true }, now).percent, null)
  for (const error_code of ['not_installed', 'logged_out', 'timeout', 'no_windows', 'probe_failed', 'disabled']) {
    const view = quotaView(spec, { status: 'error', error_code, detail: 'private diagnostic' }, now)
    assert.equal(view.state, error_code)
    assert.equal(view.percent, null)
    assert.doesNotMatch(JSON.stringify(view), /private diagnostic/)
  }
  assert.equal(quotaAmount(entry), '≈$12.40')
  assert.equal(quotaAmount({ ...entry, weekly_unpriced_calls: 1 }), '≥$12.40')
  assert.equal(quotaAmount({ ...entry, weekly_est_usd: null }), '—')
})

test('Kimi prefers monthly total, including CodexBar labels and durations, then falls back to a usable 5h window', () => {
  const spec = SUBSCRIPTION_QUOTA_PROVIDERS.find(p => p.id === 'kimi')
  const short = { key: 'limit5h', used_percent: 0, window_minutes: 300 }
  const monthly = { key: 'monthTotal', used_percent: 25.13, resets_at: new Date(1000).toISOString() }
  const code = { key: 'primary', label: 'Monthly code', used_percent: 19.29, window_minutes: 43200 }
  const view = (windows, time = 0) => quotaView(spec, { status: 'ok', windows, expired: false }, time)
  for (const w of [monthly, { key: 'secondary', label: 'Monthly total' }, { key: 'tertiary', window_minutes: 40320 }]) {
    const v = view([short, code, { ...monthly, ...w }])
    assert.deepEqual([v.percent, v.period], [25.1, 'monthly'])
  }
  assert.equal(view([short, monthly], 1000).state, 'expired')
  assert.deepEqual([view([short]).percent, view([short]).period], [0, '5h'])
  assert.equal(view([{ key: 'primary', label: '5h', used_percent: 0 }]).period, '5h')
})

test('formatTokens uses two decimals for billions and preserves smaller units and missing values', () => {
  assert.equal(formatTokens(null), '—')
  assert.equal(formatTokens(Number.NaN), '—')
  assert.equal(formatTokens(0), '0')
  assert.equal(formatTokens(1_200), '1.2K')
  assert.equal(formatTokens(999_990_000), '999.99M')
  assert.equal(formatTokens(1_000_000_000), '1.00B')
  assert.equal(formatTokens(1_203_260_000), '1.20B')
  assert.equal(formatTokens(12_349_000_000), '12.35B')
})

const row = (project_id, host, active_count = 0) => ({ project_id, hosts: [host], active_count })
const scope = (project = null, host = null) => ({ project, host })
const sample = [
  row(null, 'mini'), row('atelier-p2p3-stage', 'gpu', 1), row('Atelier', 'book'),
  row('Atelier-wt-lights', 'mini'), row('AtelierPro', 'book'),
  row('Orbit_A', 'mini'), row('orbit_B', 'gpu'), row('Sky-wt-demo', 'book'),
]

test('project count uses named families, folds bounded aliases, merges hosts and puts unassigned last', () => {
  const index = projectIndex(sample, ['book'])
  assert.equal(index.count, 4)
  assert.deepEqual(index.groups.map(g => g.name), ['Atelier', 'AtelierPro', 'Orbit', 'Sky', UNASSIGNED])
  assert.deepEqual(index.groups[0].children.map(c => c.key), ['atelier-p2p3-stage', 'atelier-wt-lights'])
  assert.deepEqual([...index.groups[0].hosts].sort(), ['book', 'gpu', 'mini'])
  assert.ok(index.groups[0].active)
  assert.equal(index.options.get('orbit').children.length, 2)
  assert.equal(projectIndex([sample[0]], []).count, 0)
  assert.equal(projectIndex([row('Example', 'mini'), row('EXAMPLE', 'book')], []).count, 1)
})

test('selection retains a compatible host and resets only an incompatible host, even across joined topics', () => {
  const index = projectIndex(sample, ['book', 'mini', 'gpu'])
  assert.deepEqual(resolveScope(index, scope('atelier', 'gpu')), scope('atelier', 'gpu'))
  assert.deepEqual(resolveScope(index, scope('atelier-p2p3-stage', 'book')), scope('atelier-p2p3-stage'))
  assert.deepEqual(resolveScope(index, scope('atelierpro', 'gpu')), scope('atelierpro'))
  assert.deepEqual(resolveScope(index, scope(null, 'mini')), scope(null, 'mini'))
  assert.deepEqual(resolveScope(index, scope('removed', 'gone')), scope())
  const slices = sample.map(s => ({ project_id: s.project_id, origin_host: s.hosts[0] }))
  const topics = [[slices[0]], [slices[1], slices[4]], [slices[2]], [slices[3]]]
    .map((list, i) => ({ topic_id: i, title: 'Topic ' + i, project_id: list[0].project_id,
      hosts: list.map(s => s.origin_host), tools: ['codex_cli'], slices: list }))
  const ids = (project, host, q = '') => filterTopics(topics, index, scope(project, host), q).map(t => t.topic_id)
  assert.deepEqual(ids('atelier'), [1, 2, 3])
  assert.deepEqual(ids('atelier', 'book'), [2])
  assert.deepEqual(ids('atelier-p2p3-stage', 'gpu', 'topic 1'), [1])
  assert.deepEqual(ids('atelierpro', 'book'), [1])
  assert.deepEqual(ids('atelier', null, 'codex'), [1, 2, 3])
  assert.deepEqual(ids(UNASSIGNED), [0])
})

test('Board returns every indexed project with its selectable slices beyond both previous history caps', t => {
  const db = openHostDb({ dbPath: ':memory:', hostId: 'local' })
  t.after(() => db.close())
  const now = 1_800_000_000_000
  db.appendEventsBatch(Array.from({length: 1005}, (_,i) => ({
    ts_ms: now-i*1000, session_id: 's'+i, source_app: 'codex_cli', source_kind: 'cli',
    origin_host: i===1004?'gpu':'book', kind: 'turn.user',
    project_id: i===1004?'Studio-wt-shadows': i>=1002?'Studio':'App'+(i%14),
    summary_text: { 500:'Soften the shadows', 501:'Codex session s501' }[i],
    attrs: { title: i===500 || i===501 ? undefined : 'Title '+i, cwd:{ 1002:'~/.codex/worktrees/7f3a/Studio', 1003:'~/Projects/Studio/.worktrees/lines' }[i] ?? null },
  })))
  const result = buildBoardSummary(db, null, p => p.startsWith('Studio') ? 'Studio' : p, { nowMs:now })
  const index = projectIndex(result.projects, result.known_hosts)
  assert.equal(result.totals.topics, result.topics.length)
  assert.equal(result.topics.length, 1005)
  assert.deepEqual(['s0', 's500', 's501'].map(id => result.topics.find(t => t.topic_id === id).title), ['Title 0', 'Soften the shadows', ''], 'the first words name a session without a title')
  assert.equal(index.count, 15)
  assert.deepEqual(index.options.get('studio').children.map(c => c.name).sort(), ['Studio-wt-7f3a', 'Studio-wt-lines', 'Studio-wt-shadows'])
  assert.equal(filterTopics(result.topics, index, scope('studio-wt-shadows', 'gpu'), '')[0].topic_id, 's1004')
  for (const key of index.options.keys()) assert.ok(filterTopics(result.topics, index, scope(key), '').length > 0)
})

test('50 KiB unbroken text is bounded and cleaned without splitting Unicode or modifying the raw payload', () => {
  const body = 'X'.repeat(50 * 1024)
  const source = ' \r\n\ttrace\r\n' + body
  for (const cap of [48, 100, 160, 180, 240, 320]) {
    const line = singleLine(source, cap)
    assert.equal(line.length, cap)
    assert.match(line, /^trace X+…$/)
  }
  assert.equal(singleLine('ab🟢123', 4), 'ab…')
  assert.ok(source.endsWith(body))
})

test('500 SSE messages render in one 100 ms batch, keep the newest 200, deduplicate replay and cancel on unmount', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const saved = globalThis.EventSource
  let deliver
  globalThis.EventSource = class {
    addEventListener(name, fn) { assert.equal(name, 'trace_event'); deliver = fn }
    close() { deliver = undefined }
  }
  t.after(() => {
    if (saved === undefined) delete globalThis.EventSource
    else globalThis.EventSource = saved
  })
  const rendered = []
  const batch = batchTraceEvents(events => rendered.push(events))
  const unsubscribe = subscribeLiveStream(batch.push)
  const emit = (i, text = 'event ' + i) => deliver({ lastEventId: String(i), data: JSON.stringify({
    event_id: 'e'+i, id:i, trace_id:'trace', span_id:'span', ts_ms:i, summary_text:text, kind:'custom',
  }) })
  const huge = 'Z'.repeat(50 * 1024)
  for (let i = 1; i <= 500; i++) emit(i, i === 500 ? huge : undefined)
  t.mock.timers.tick(99)
  assert.deepEqual(rendered, [])
  t.mock.timers.tick(1)
  assert.equal(rendered.length, 1)
  assert.deepEqual(rendered[0].map(e => e.id), Array.from({length:200}, (_,i) => 500-i))
  assert.equal(rendered[0][0].summary_text, huge)
  emit(500, 'replay')
  emit(501)
  emit(501, 'updated')
  t.mock.timers.tick(100)
  assert.equal(rendered.length, 2)
  assert.equal(rendered[1].length, 200)
  assert.equal(new Set(rendered[1].map(e => e.event_id)).size, 200)
  assert.deepEqual(rendered[1].slice(0,2).map(e => e.summary_text), ['updated','replay'])
  emit(502)
  unsubscribe()
  batch.close()
  t.mock.timers.tick(1000)
  assert.equal(rendered.length, 2)
})

test('buildProgressItems folds consecutive internal plumbing steps while preserving intent, tool actions, switches and errors', () => {
  const base = {
    id: 1, trace_id: 'tr', span_id: 'sp', parent_span_id: null, origin_host: 'book', source_kind: 'cli',
    source_app: 'claude_code', project_id: 'yunna', session_id: 's1', actor: 'assistant', provider: 'anthropic',
    model: 'claude-sonnet-4-5', status: 'ok', duration_ms: 400, billing_source: 'subscription',
    tokens_in: 100, tokens_out: 40, tokens_cache_rd: 500, tokens_cache_wr: 0, tokens_reasoning: 0,
    cost_usd: null, attrs_json: null,
  }
  const steps = [
    { ...base, event_id: 'e1', kind: 'turn.user', ts_ms: 1000, summary_text: 'Check SSE replay cursor' },
    { ...base, event_id: 'e2', kind: 'turn.assistant', ts_ms: 2000, summary_text: '' },
    { ...base, event_id: 'e3', kind: 'turn.user', ts_ms: 3000, summary_text: '01JHG8X3K9P2R4T6V8W0Y2Z4AB' },
    { ...base, event_id: 'e4', kind: 'turn.assistant', ts_ms: 4000, summary_text: '[tool:Bash]', attrs_json: JSON.stringify({ command: 'npm test' }) },
    { ...base, event_id: 'e5', kind: 'llm.call', ts_ms: 5000, model: 'claude-opus-4-5', summary_text: 'All tests passed' },
    { ...base, event_id: 'e6', kind: 'tool.call', ts_ms: 6000, status: 'error', summary_text: 'HTTP 401 expired' },
  ]
  const stubT = {
    events: {
      sem: {
        intent: '用户意图', prompt: '用户提问', toolReturn: '工具回传', toolCall: '关键动作',
        assistant: '助手响应', output: '进展输出', modelSwitch: '切换模型', errorStep: '异常中断',
        thinking: '思考过程', llmCall: '模型推理',
        callTool: name => `执行 ${name}`,
        modelTokens: (m, i, o) => `${m} · ${i}/${o}`,
        toolContextReturn: '工具回传', internalThinking: '思考过程',
      },
    },
  }
  const items = buildProgressItems(steps, 'zh', stubT)
  assert.deepEqual(items.map(i => i.type), ['step', 'fold', 'step', 'step', 'step'])
  assert.equal(items[0].sem.tone, 'intent')
  assert.equal(items[1].events.length, 2)
  assert.equal(items[1].thinkingCount, 1)
  assert.equal(items[1].toolReturnCount, 1)
  assert.equal(items[2].sem.tone, 'tool')
  assert.equal(items[3].modelSwitchedFrom, 'claude-sonnet-4-5')
  assert.equal(items[4].sem.tone, 'error')
  assert.equal(isMuseActivity(['sparkling-muse']), true)
  assert.equal(isMuseActivity(['yunna', '~/Projects/yunna']), false)
})

test('muse-bridge reads sanitized status and toggles pause.flag cleanly', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-muse-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'showcase'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'showcase', 'index.html'), '<!doctype html>', 'utf8')
  const st0 = await readMuseStatus(dir)
  assert.equal(st0.available, true)
  assert.equal(st0.paused, false)
  assert.equal(st0.phase, 'idle')
  assert.equal(st0.showcase_available, true)
  const st1 = await setMusePaused(dir, true, 1_700_000_000_000)
  assert.equal(st1.paused, true)
  assert.equal(st1.phase, 'paused')
  const st2 = await setMusePaused(dir, false, 1_700_000_001_000)
  assert.equal(st2.paused, false)
  assert.equal(st2.phase, 'idle')
})

test('resolveGitMainWorktree never opens macOS TCC-protected folders and collapses worktrees purely by path', async t => {
  const { isProtectedUserPath, resolveGitMainWorktree } = await import('../server/lib/canonical-project.mjs')
  const tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'yunna-tcc-guard-'))
  t.after(() => fs.promises.rm(tmpHome, { recursive: true, force: true }))

  const docWorktree = path.join(tmpHome, 'Documents', 'CourseRepo', '.claude', 'worktrees', 'branch-1')
  await fs.promises.mkdir(docWorktree, { recursive: true })
  await fs.promises.writeFile(path.join(docWorktree, '.git'), 'gitdir: /nonexistent/should-never-be-read\n', 'utf8')

  assert.equal(isProtectedUserPath(docWorktree, { platform: 'darwin', homeDir: tmpHome }), true)
  assert.equal(isProtectedUserPath(path.join(tmpHome, 'Projects', 'yunna'), { platform: 'darwin', homeDir: tmpHome }), false)
  assert.equal(isProtectedUserPath(docWorktree, { platform: 'linux', homeDir: tmpHome }), false)

  // On macOS, TCC-protected worktrees collapse via pure path string with zero fs.readFileSync calls.
  const origRead = fs.readFileSync
  let reads = 0
  fs.readFileSync = (...args) => {
    reads += 1
    return origRead(...args)
  }
  try {
    assert.equal(
      resolveGitMainWorktree(docWorktree, { platform: 'darwin', homeDir: tmpHome }),
      path.join(tmpHome, 'Documents', 'CourseRepo').replace(/\\/g, '/'),
    )
    assert.equal(resolveGitMainWorktree(path.join(tmpHome, 'Desktop', 'Notes'), { platform: 'darwin', homeDir: tmpHome }), null)
    assert.equal(reads, 0)
  } finally {
    fs.readFileSync = origRead
  }
})
