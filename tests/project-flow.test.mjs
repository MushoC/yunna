import assert from 'node:assert/strict'
import test from 'node:test'
import { openHostDb } from '../server/core-db/host-db.mjs'
import { cloudJobs, projectDevice } from '../server/projections/fleet.mjs'
import { projectSessionFlow } from '../server/projections/session-flow.mjs'
import { CLOUD, buildLanes, buildTasks, dayClock, layoutFlow, newestTasks, peakOverlap, ruler, taskWords } from '../src/lib/project-flow.ts'
import { projectIndex } from '../src/lib/topic-filters.ts'

const NOW = new Date(2026, 11, 27, 15).getTime()
const ago = minutes => NOW - minutes * 60_000
const slice = (session_id, from, to, over = {}) => ({
  session_id, parent_session_id: null, project_id: 'Orbit', title: 'Title ' + session_id, source_app: 'claude_code', origin_host: 'book', state: 'idle',
  first_event_ms: ago(from), last_event_ms: ago(to), manually_linked: false, api_cost_usd: 0, sub_cost_usd: 1, tokens_in: 10, ...over,
})
const device = (id, over = {}) => ({ id, label: id, local: false, online: true, state: 'idle', gpu: null, jobs: [], ...over })
const devices = [device('mini'), device('render', { online: false, state: 'offline' }), device('book', { local: true })]
const job = (workload, from, to, over = {}) => ({ workload, project_id: 'Orbit-wt-a', start_ms: ago(from), end_ms: ago(to), state: 'done', eta_s: null, ...over })
const index = projectIndex(['Orbit', 'Orbit-wt-a', 'Tide'].map(project_id => ({ project_id, hosts: ['book'], active_count: 0 })), ['book'])
const tasksOf = (slices, { machines = devices, clouds = [], timeline = null, hours = 24, shows = () => true } = {}) =>
  buildTasks([{ topic_id: 'T', slices }], machines, clouds, timeline, { sinceMs: NOW - hours * 3_600_000, now: NOW, gapMs: 30 * 60_000, shows })
const lanesOf = (tasks, machines = devices) => buildLanes(tasks, machines, index)
const draw = (tasks, over = {}) => layoutFlow(lanesOf(tasks), { width: 900, now: NOW, geek: false, stacked: false, maxRows: 6, ...over })
// A busy day: 60 sessions of three tools on two machines, many at the same time
const day = Array.from({ length: 60 }, (_, i) => slice('s' + i, 1400 - i * 23, 1400 - i * 23 - 5 - i % 7 * 9, {
  source_app: ['claude_code', 'codex_cli', 'antigravity'][i % 3], origin_host: i % 4 ? 'book' : 'mini', project_id: ['Orbit', 'Orbit-wt-a', 'Tide'][i % 3], sub_cost_usd: i,
}))

test('session flow: sub-agents get their own spans, a context that more than halves is a compaction', t => {
  const db = openHostDb({ dbPath: ':memory:', hostId: 'book' })
  t.after(() => db.close())
  const call = (minute, tokens, attrs = {}, over = {}) => ({
    ts_ms: ago(60) + minute * 60_000, session_id: 'S', source_app: 'claude_code', source_kind: 'cli', origin_host: 'book', kind: 'llm.call',
    tokens_in: 1000, tokens_cache_rd: tokens - 1000, tokens_out: 5, attrs, ...over,
  })
  db.appendEventsBatch([
    call(0, 90_000), call(1, 30_000), call(2, 180_000), call(5, 60_000), call(6, 61_000),
    call(2, 20_000, { source_path: '/logs/S/subagents/agent-1.jsonl' }), call(4, 9_000, { source_path: '/logs/S/subagents/agent-1.jsonl' }),
    call(3, 150_000, { agent_id: 'reader' }), call(4, 10_000, { agent_id: 'reader' }), call(6.5, 62_000, { agent_id: 'main' }),
    call(7, 1, {}, { kind: 'tool.call' }), call(8, 900_000, {}, { billing_source: 'proxied_dedup' }),
  ])
  const { S } = projectSessionFlow(db.querySessionCalls(['S', 'missing']), { context: true })
  assert.deepEqual([S.calls, S.compactions, S.peak_tokens], [10, 1, 180_000], 'a drop from a small context, or inside a sub-agent, does not count')
  assert.deepEqual(S.agents.map(a => [(a.start_ms - ago(60)) / 60_000, (a.end_ms - ago(60)) / 60_000, a.calls]), [[2, 4, 2], [3, 4, 2]])
  assert.deepEqual(S.context.map(([, tokens]) => tokens), [90_000, 30_000, 180_000, 60_000, 61_000, 62_000])
  assert.equal(projectSessionFlow(db.querySessionCalls(['S'])).S.context, undefined)
})

test('jobs: a report wins over the process that it is about, old progress is dropped, clouds have jobs too', () => {
  const report = (kind, workload, minutes, over = {}) => ({ host: 'render', kind: 'fleet.' + kind, workload, ts_ms: ago(minutes), project_id: 'Orbit-wt-a', ...over })
  const tasks = [
    report('progress', 'blender_3d', 0, { progress: .5, elapsed_s: 600, pid: 7 }), report('progress', 'cuda_12g', 90, { progress: .2 }),
    report('completed', 'cpu_build', 60, { duration_s: 300 }), report('failed', 'video_encode', 50, { duration_s: 60 }), report('progress', 'video_encode', 49.5, { progress: .9 }),
    report('completed', 'cuda_12g', 30, { duration_s: 600, host: 'colab' }),
  ]
  const process = (pid, workload, elapsed_s) => ({ pid, name: workload, workload, elapsed_s, ram_gb: 1, vram_gb: null, cpu_pct: 90 })
  const { jobs } = projectDevice({ id: 'render', online: true, locked: true, gpu: null, models: [], disks: [], inventory: [],
    processes: [process(7, 'blender_3d', 620), process(8, 'cpu_build', 45), process(9, 'other', 9000)] }, { sessions: [], tasks }, NOW)
  assert.deepEqual(jobs.map(j => [j.workload, j.state, j.project_id, (NOW - j.start_ms) / 1000, j.eta_s]), [
    ['blender_3d', 'running', 'Orbit-wt-a', 600, 600], ['cpu_build', 'running', null, 45, 255],
    ['cpu_build', 'done', 'Orbit-wt-a', 3600, null], ['video_encode', 'failed', 'Orbit-wt-a', 3000, null],
  ])
  assert.deepEqual(cloudJobs('colab', { tasks }, NOW).map(j => [j.workload, j.state]), [['cuda_12g', 'done']])
})

test('tasks: a helper session of the same tool is part of its owner, another tool or machine is a hand-over', () => {
  const [main, codex, mini] = tasksOf([
    slice('main', 200, 60), slice('helper', 180, 170, { parent_session_id: 'main', api_cost_usd: .5 }), slice('deep', 175, 172, { parent_session_id: 'helper' }),
    slice('codex', 50, 2, { parent_session_id: 'helper', source_app: 'codex_cli' }), slice('mini', 40, 20, { parent_session_id: 'main', origin_host: 'mini' }),
    slice('old', 5000, 4000),
  ])
  assert.deepEqual([main.id, main.subs.length, main.sub_usd, main.api_usd, main.parent, main.live], ['main', 2, 3, .5, null, false])
  assert.deepEqual([codex.id, codex.parent, codex.live, codex.runs.at(-1).end_ms], ['codex', 'main', true, NOW])
  assert.deepEqual([mini.id, mini.parent], ['mini', 'main'])
  assert.equal(taskWords(main), 'Claude · +2 子任务 · $0.50 · ≈$3.00', 'the two ledgers stay apart')
  assert.equal(taskWords(codex), 'Codex · 正在运行')
  const gap = { segments: { main: [{ start_ms: ago(200), end_ms: ago(180) }, { start_ms: ago(170), end_ms: ago(160) }, { start_ms: ago(90), end_ms: ago(60) }] }, flow: {} }
  assert.equal(tasksOf([slice('main', 200, 60)], { timeline: gap })[0].runs.length, 2, 'pauses up to half an hour belong to a run')
  const peak = spans => peakOverlap(spans.map(([start_ms, end_ms]) => ({ start_ms, end_ms })))
  assert.deepEqual([peak([[0, 5], [6, 9], [4, 7]]), peak([[3, 3]]), peak([])], [2, 1, 0])
})

test('lanes: every known machine has one, also without work or when it is off, and the cloud comes last', () => {
  const machines = devices.map(d => d.id === 'mini' ? { ...d, jobs: [job('cpu_build', 9, 0, { state: 'running', eta_s: 130 })] } : d)
  const clouds = [{ id: 'colab', label: 'Colab', online: true, busy: false, jobs: [job('cuda_12g', 80, 60)] }]
  const lanes = lanesOf(tasksOf([slice('a', 90, 50), slice('b', 40, 20, { project_id: 'Orbit-wt-a', origin_host: 'BOOK' }), slice('c', 30, 9, { project_id: null, origin_host: 'attic' })],
    { machines, clouds }), machines)
  assert.deepEqual(lanes.map(l => [l.label, l.rows.map(r => [r.project, r.branch].join('/'))]), [
    ['book', ['Orbit/main', 'Orbit/wt-a']], ['mini', ['Orbit/wt-a']], ['render', []], ['attic', ['临时 / 未归类/']], [CLOUD, ['Colab/']],
  ])
  assert.equal(taskWords(lanes[1].rows[0].tasks[0]), '构建与测试 · 剩约 2 分钟')
  assert.equal(tasksOf([slice('a', 90, 50)], { machines, clouds, shows: (project, host) => project === 'Orbit' && host === 'book' }).length, 1)
})

test('time axis: equal times share a line, short runs keep their width and idle hours shrink', () => {
  const runs = [[600, 595, 100], [590, 400, 16], [420, 410, 90], [30, 28, 120], [29, 5, 40]].map(([from, to, need]) => ({ start_ms: ago(from), end_ms: ago(to), need }))
  const time = ruler(runs, { width: 300, now: NOW, perMinute: 1, seam: 20 })
  for (const r of runs) assert.ok(time.x(r.end_ms) - time.x(r.start_ms) >= r.need - .01)
  const xs = Array.from({ length: 600 }, (_, i) => time.x(ago(600 - i)))
  assert.ok(xs.every((x, i) => !i || x >= xs[i - 1]))
  assert.equal(time.x(NOW), time.width)
  assert.deepEqual(time.folds.map(f => f.ms / 60_000), [370], 'only the long pause is folded')
  assert.ok(time.x(ago(30)) - time.x(ago(400)) < 30)
})

test('simple view: tasks never overlap, no label is cut and it fits the width until someone asks for more', () => {
  const tasks = tasksOf(day)
  const first = newestTasks(tasks, 900, NOW)
  const more = newestTasks(tasks, 1800, NOW)
  assert.ok(first.tasks.length > 3 && first.tasks.length < more.tasks.length)
  for (const page of [first, more]) assert.equal(page.tasks.length + page.older, tasks.length)
  const flow = draw(first.tasks, { inset: 68 })
  assert.equal(flow.width, 900)
  assert.deepEqual([flow.seams.length, flow.loops.length], [0, 0])
  const lines = Map.groupBy(flow.capsules, c => c.y)
  for (const line of lines.values()) {
    const boxes = line.flatMap(c => c.runs).sort((a, b) => a.x - b.x)
    boxes.forEach((b, i) => assert.ok(!i || b.x >= boxes[i - 1].x + boxes[i - 1].w))
  }
  for (const c of flow.capsules) assert.equal(c.label, c.words)
  assert.ok(flow.marks.length > 2 && flow.marks[0].at >= 68 && flow.marks.every((m, i) => !i || m.at - flow.marks[i - 1].at > 100))
  const cut = first.tasks.find(t => t.runs[0].cut)
  if (cut) assert.ok(cut.began_ms < cut.runs[0].start_ms, 'a task that began earlier still tells its real start')
  assert.deepEqual(newestTasks([], 900, NOW), { tasks: [], older: 0 })
})

test('geek view: folded pauses, the climb of the context, its cliffs and the loops of sub-agents', () => {
  const timeline = { segments: {}, flow: { a: { calls: 4, compactions: 1, peak_tokens: 180_000,
    agents: [[300, 290], [298, 280], [285, 281]].map(([from, to]) => ({ start_ms: ago(from), end_ms: ago(to), calls: 3 })),
    context: [[310, 50_000], [300, 180_000], [290, 40_000], [270, 90_000]].map(([minute, tokens]) => [ago(minute), tokens]) } } }
  const tasks = tasksOf([slice('a', 310, 260), slice('b', 20, 1, { parent_session_id: 'a', source_app: 'codex_cli', origin_host: 'mini' })], { timeline })
  const flow = draw(tasks, { geek: true })
  assert.deepEqual(flow.seams.map(s => s.text), ['4h'])
  assert.equal(flow.loops[0].bars.match(/M/g).length, 3)
  const [a, b] = flow.capsules
  assert.equal(a.runs[0].cliffs.match(/M/g).length, 1)
  assert.match(a.runs[0].ridge, /^M0 21V[\d.H V]+Z$/)
  assert.equal(b.runs[0].ridge, '')
  assert.match(flow.relays, /^M/)
  assert.ok(taskWords(tasks[0], true).includes('4 次 · 峰值 180.0K · 压缩 1 · +3 子任务'))
  assert.equal(draw(tasks).relays.length > 0 && draw(tasks).loops.length, 0)
  assert.deepEqual([dayClock(ago(60), NOW), dayClock(ago(1440), NOW), dayClock(ago(30), NOW, ago(60)), dayClock(ago(2880), NOW)], ['今天 14:00', '昨天 15:00', '14:30', '12/25 15:00'])
})
