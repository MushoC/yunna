// Lays sessions out as one lane per device and one row per checkout. Pure functions: the component only draws the result.
import { formatTokens, formatToolLabel, formatUsd, formatWorkload, routeColorVar } from './format.ts'
import type { Locale } from './locale.ts'
import { UNASSIGNED, type ProjectIndex } from './topic-filters.ts'
import type { BoardTopic, DeviceJob, FleetDevice, SessionTimeline, TopicSlice } from './stream-client.ts'

export interface Span { start_ms: number; end_ms: number; cut?: boolean } // cut: it began before the time on screen
export interface Task {
  id: string
  topic: string | null
  parent: string | null // the task on screen that this one was started from
  host: string
  checkout: string | null
  tool: string
  color: string
  title: string
  began_ms: number
  active_ms: number
  runs: Span[]
  live: boolean
  error: boolean
  eta_s: number | null
  calls: number
  compactions: number
  peak_tokens: number
  subs: Span[][] // for each sub-task, when it worked
  api_usd: number
  sub_usd: number
  compaction_ms?: number[]
  context: [number, number][]
}
export interface Row { key: string; project: string; branch: string; tasks: Task[] }
export interface Lane { id: string; label: string; device: FleetDevice | null; rows: Row[] }
export interface CloudNode { id: string; label: string; online: boolean; busy: boolean; jobs?: DeviceJob[] }

export const CLOUD = '云端'
const MINUTE = 60_000
export const PAUSE_MS = 10 * MINUTE // a longer pause does not count as work
const HOUR = 60 * MINUTE
const ACTIVE_MS = 5 * MINUTE
const LARGE_CONTEXT = 100_000
const LEFT = .7 // as in server/projections/session-flow.mjs
export const MAX_ROWS = 6 // per device, until someone asks for all
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const sum = <T>(items: T[], value: (item: T) => number) => items.reduce((total, item) => total + value(item), 0)

export function mergeSpans(spans: Span[], gapMs: number): Span[] {
  const out: Span[] = []
  for (const s of [...spans].sort((a, b) => a.start_ms - b.start_ms)) {
    const last = out.at(-1)
    if (last && s.start_ms - last.end_ms <= gapMs) last.end_ms = Math.max(last.end_ms, s.end_ms)
    else out.push({ start_ms: s.start_ms, end_ms: s.end_ms })
  }
  return out
}

export function peakOverlap(spans: Span[]): number {
  const edges = spans.flatMap(s => [{ at: s.start_ms, step: 1 }, { at: s.end_ms, step: -1 }])
    .sort((a, b) => a.at - b.at || b.step - a.step)
  let open = 0
  return edges.reduce((peak, e) => Math.max(peak, open += e.step), 0)
}

const after = (runs: Span[], ms: number): Span[] => runs.filter(r => r.end_ms > ms)
  .map(r => r.start_ms < ms ? { start_ms: ms, end_ms: r.end_ms, cut: true } : r)

interface TaskOptions { sinceMs: number; now: number; gapMs: number; shows: (project: string | null, host: string) => boolean; lang?: Locale }

// A child session of the same tool on the same machine is a sub-task of its parent. Any other child is a hand-over.
export function buildTasks(topics: BoardTopic[], devices: FleetDevice[], clouds: CloudNode[], timeline: SessionTimeline | null, options: TaskOptions): Task[] {
  const { sinceMs, now, gapMs, shows, lang = 'zh' } = options
  // A run takes a minute at least and nothing goes on after now, also where the clock of a machine is ahead
  const bounded = (r: Span): Span => {
    const start_ms = Math.min(r.start_ms, now - MINUTE)
    return { start_ms, end_ms: Math.max(Math.min(r.end_ms, now), start_ms + MINUTE) }
  }
  const tasks: Task[] = []
  for (const topic of topics) {
    if (topic.last_event_ms <= sinceMs) continue
    // Also those that ended before: calls and money count for the whole task, so its sub-tasks do as well
    const slices = new Map(topic.slices.filter(s => shows(s.project_id, s.origin_host)).map(s => [s.session_id, s]))
    const ownerOf = (slice: TopicSlice) => {
      let owner = slice
      for (const seen = new Set<TopicSlice>(); !seen.has(owner);) {
        seen.add(owner)
        const up = owner.manually_linked ? undefined : slices.get(owner.parent_session_id ?? '')
        if (up && up.source_app === slice.source_app && up.origin_host === slice.origin_host) owner = up
      }
      return owner
    }
    const groups = new Map<TopicSlice, TopicSlice[]>()
    for (const s of slices.values()) groups.set(ownerOf(s), [...(groups.get(ownerOf(s)) ?? []), s])
    const spansOf = (s: TopicSlice): Span[] => {
      const known = timeline?.segments[s.session_id]
      return known?.length ? known : [{ start_ms: s.first_event_ms, end_ms: s.last_event_ms }]
    }
    for (const [main, members] of groups) {
      // The view decides which pauses it draws, the working time is the same in every view
      const spans = mergeSpans(members.flatMap(spansOf), PAUSE_MS)
      const work = spans.map(bounded)
      const runs = after(mergeSpans(work, gapMs), sinceMs)
      const last = runs.at(-1)
      if (!last) continue
      const live = now - last.end_ms < ACTIVE_MS && main.state !== 'archived'
      if (live) last.end_ms = now
      const flows = members.flatMap(s => timeline?.flow[s.session_id] ?? [])
      const up = slices.get(main.parent_session_id ?? '')
      tasks.push({
        id: main.session_id, topic: topic.topic_id, parent: up ? ownerOf(up).session_id : null,
        host: main.origin_host, checkout: main.project_id, tool: formatToolLabel(main.source_app, lang).split(' ')[0],
        color: routeColorVar(main.source_app), title: main.title, began_ms: spans[0].start_ms, active_ms: sum(work, r => r.end_ms - r.start_ms),
        runs, live, error: main.state === 'error', eta_s: null,
        calls: sum(flows, f => f.calls), compactions: sum(flows, f => f.compactions), peak_tokens: Math.max(0, ...flows.map(f => f.peak_tokens)),
        subs: [...flows.flatMap(f => f.agents.map(a => [a])), ...members.filter(s => s !== main).map(s => mergeSpans(spansOf(s), PAUSE_MS))],
        api_usd: sum(members, s => s.api_cost_usd), sub_usd: sum(members, s => s.sub_cost_usd),
        compaction_ms: timeline?.flow[main.session_id]?.compaction_ms,
        context: timeline?.flow[main.session_id]?.context ?? [],
      })
    }
  }
  const places = [...devices.map(d => ({ id: d.id, jobs: d.jobs, host: d.id, row: null })), ...clouds.map(c => ({ id: c.id, jobs: c.jobs, host: CLOUD, row: c.label }))]
  for (const { id, jobs, host, row } of places) {
    for (const job of jobs ?? []) {
      // A job that runs has gone on since the snapshot was taken
      const live = job.state === 'running'
      const end_ms = live ? now : job.end_ms
      const runs = after([bounded({ start_ms: job.start_ms, end_ms })], sinceMs)
      if (!runs.length || !shows(job.project_id, host)) continue
      tasks.push({
        // The start of a running program is worked out anew in every snapshot, so it cannot name the task
        id: [id, job.workload, live ? job.pid ?? job.project_id : job.start_ms].join(':'), topic: null, parent: null, host, checkout: row ?? job.project_id,
        tool: formatWorkload(job.workload, lang), color: 'var(--gold)', title: row ? job.project_id ?? '' : '',
        began_ms: job.start_ms, active_ms: end_ms - job.start_ms, runs, live, error: job.state === 'failed',
        eta_s: job.eta_s === null ? null : Math.max(0, job.eta_s - (end_ms - job.end_ms) / 1000), calls: 0, compactions: 0, peak_tokens: 0, subs: [], api_usd: 0, sub_usd: 0, context: [],
      })
    }
  }
  return tasks
}

const newest = (tasks: Task[]) => Math.max(...tasks.flatMap(t => t.runs.map(r => r.end_ms)))

// Every known device gets a lane, busy or not. Rows are checkouts, the ones used last on top. The cloud comes last.
export function buildLanes(tasks: Task[], devices: FleetDevice[], index: ProjectIndex): Lane[] {
  const lanes: Lane[] = [...devices].sort((a, b) => Number(b.local) - Number(a.local))
    .map(device => ({ id: device.id, label: device.label, device, rows: [] }))
  for (const task of tasks) {
    let lane = lanes.find(l => same(l.id, task.host) || same(l.label, task.host))
    if (!lane) lanes.push(lane = { id: task.host, label: task.host, device: null, rows: [] })
    const name = task.checkout || UNASSIGNED
    const key = name.toLowerCase()
    const row = lane.rows.find(r => r.key === key)
    if (row) { row.tasks.push(task); continue }
    const project = lane.id === CLOUD ? name : index.groups.find(g => g.members.has(key))?.name ?? name.replace(/-wt(?:-.*)?$/i, '')
    lane.rows.push({ key, project, branch: lane.id === CLOUD || name === UNASSIGNED ? '' : name.slice(project.length + 1) || 'main', tasks: [task] })
  }
  for (const { rows } of lanes) {
    const family = new Map<string, number>()
    for (const r of rows) family.set(r.project, Math.max(family.get(r.project) ?? 0, newest(r.tasks)))
    rows.sort((a, b) => (family.get(b.project) ?? 0) - (family.get(a.project) ?? 0)
      || Number(b.branch === 'main') - Number(a.branch === 'main') || newest(b.tasks) - newest(a.tasks))
  }
  return lanes.sort((a, b) => Number(a.id === CLOUD) - Number(b.id === CLOUD))
}

const money = (n: number) => n >= 10 ? `$${Math.round(n)}` : formatUsd(n)
export const roughly = (s: number, lang: Locale = 'zh') => lang === 'en'
  ? (s < 100 ? `${Math.max(5, Math.round(s / 5) * 5)}s` : s < 5970 ? `${Math.round(s / 60)}m` : `${Number((s / 3600).toFixed(1))}h`)
  : (s < 100 ? `${Math.max(5, Math.round(s / 5) * 5)} 秒` : s < 5970 ? `${Math.round(s / 60)} 分钟` : `${Number((s / 3600).toFixed(1))} 小时`)

export function taskWords(t: Task, geek = false, lang: Locale = 'zh'): string {
  const en = lang === 'en'
  return [
    t.tool,
    t.live && (t.eta_s === null ? (en ? 'Running' : '正在运行') : en ? `~${roughly(t.eta_s, lang)} left` : `剩约 ${roughly(t.eta_s, lang)}`),
    !t.live && t.error && (en ? 'Err' : '出错'),
    geek && t.calls > 0 && (en ? `${t.calls} calls` : `${t.calls} 次`),
    geek && t.peak_tokens > 0 && (en ? `Peak ${formatTokens(t.peak_tokens)}` : `峰值 ${formatTokens(t.peak_tokens)}`),
    geek && t.compactions > 0 && (en ? `Cmp ${t.compactions}` : `压缩 ${t.compactions}`),
    t.subs.length > 0 && (en ? `+${t.subs.length} sub` : `+${t.subs.length} 子任务`),
    (geek || !t.live) && t.api_usd >= .005 && money(t.api_usd), (geek || !t.live) && t.sub_usd >= .005 && `≈${money(t.sub_usd)}`,
  ].filter(Boolean).join(' · ')
}
// Width of a capsule around its words. An estimate is enough: a label that would not fit gives way to a shorter one
const wordWidth = (text: string, geek = false) => sum([...text], c => c.charCodeAt(0) > 0x2e7f ? geek ? 10 : 11 : geek ? 6 : 6.6) + (geek ? 24 : 34)

interface Need extends Span { need: number }
export interface Ruler { width: number; x: (ms: number) => number; folds: { x: number; ms: number }[]; starts: number[] }

// One time axis for all lanes. Work is to scale, but a run is never narrower than it needs to be, and time in which
// nothing ran shrinks to a seam. So equal times stay on one vertical line while a short run keeps room for its words.
export function ruler(runs: Need[], { width, now, perMinute, seam }: { width: number; now: number; perMinute: number; seam: number }): Ruler {
  const times = [...new Set([...runs.flatMap(r => [r.start_ms, r.end_ms]), now])].sort((a, b) => a - b)
  const at = new Map(times.map((t, i) => [t, i]))
  const step = times.map(() => 0)
  const ending: Need[][] = times.map(() => [])
  for (const r of runs) {
    step[at.get(r.start_ms) ?? 0] += 1
    step[at.get(r.end_ms) ?? 0] -= 1
    ending[at.get(r.end_ms) ?? 0].push(r)
  }
  const xs = [0]
  const folded: number[] = []
  let open = 0
  for (let i = 1; i < times.length; i += 1) {
    open += step[i - 1]
    const span = (times[i] - times[i - 1]) / MINUTE * perMinute
    if (open === 0 && span > seam) folded.push(i)
    xs.push(ending[i].reduce((x, r) => Math.max(x, xs[at.get(r.start_ms) ?? 0] + r.need), xs[i - 1] + (open > 0 ? span : Math.min(span, seam))))
  }
  const total = Math.max(width, xs.at(-1) ?? 0)
  const stretch = total / (xs.at(-1) || 1)
  const x = (ms: number) => {
    let i = times.findIndex(t => t >= ms)
    if (i < 0) i = times.length - 1
    if (i === 0 || times[i] === ms) return xs[i] * stretch
    return (xs[i - 1] + (xs[i] - xs[i - 1]) * (ms - times[i - 1]) / (times[i] - times[i - 1])) * stretch
  }
  return {
    width: total, x, starts: [times[0], ...folded.map(i => times[i])].filter(t => t < now),
    folds: folded.map(i => ({ x: (xs[i - 1] + xs[i]) / 2 * stretch, ms: times[i] - times[i - 1] })),
  }
}

// The run that carries the words: the one that is going on, else the longest
const lead = (t: Task) => t.live ? t.runs.length - 1
  : t.runs.reduce((best, r, i) => r.end_ms - r.start_ms > t.runs[best].end_ms - t.runs[best].start_ms ? i : best, 0)
// `most`: a job of many hours is drawn on a smaller scale where it would make the picture wider than this
function axis(tasks: Task[], width: number, now: number, geek: boolean, most = Infinity, lang: Locale = 'zh'): Ruler {
  const runs = tasks.flatMap(t => t.runs.map((r, i) => ({
    ...r, need: i === lead(t) && (!geek || t.live || !t.topic) ? wordWidth(taskWords(t, false, lang), geek) : geek ? 8 : 16,
  })))
  for (let perMinute = geek ? .8 : 1.4; ; perMinute /= 2) {
    const time = ruler(runs, { width, now, perMinute, seam: geek ? 16 : 22 })
    if (time.width <= most || perMinute < .01) return time
  }
}

// The newest tasks that fit into `width` with all their words. Older ones wait until someone asks for them.
export function newestTasks(tasks: Task[], width: number, now: number, lang: Locale = 'zh'): { tasks: Task[]; older: number } {
  const since = (ms: number) => tasks.flatMap(t => {
    const runs = after(t.runs, ms)
    return runs.length ? [{ ...t, runs }] : []
  })
  const starts = [...new Set(tasks.flatMap(t => t.runs.map(r => r.start_ms)))].sort((a, b) => b - a)
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (axis(since(starts[mid]), 0, now, false, Infinity, lang).width <= width) low = mid
    else high = mid - 1
  }
  const shown = starts.length ? since(starts[low]) : []
  return { tasks: shown, older: tasks.length - shown.length || tasks.filter(t => t.runs[0].start_ms < starts[low]).length }
}

export const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 5)
export function dayClock(ms: number, now: number, previous?: number, lang: Locale = 'zh'): string {
  const day = (t: number) => new Date(t).toDateString()
  if (previous !== undefined && day(previous) === day(ms)) return clock(ms)
  const date = new Date(ms)
  const today = lang === 'en' ? 'Today' : '今天'
  const yesterday = lang === 'en' ? 'Yest' : '昨天'
  return `${day(ms) === day(now) ? today : day(ms) === day(new Date(now).setHours(0, 0, 0, 0) - 1) ? yesterday : `${date.getMonth() + 1}/${date.getDate()}`} ${clock(ms)}`
}
const pause = (ms: number) => ms >= 48 * HOUR ? `${Math.round(ms / 24 / HOUR)}d` : ms >= HOUR ? `${Math.round(ms / HOUR)}h` : `${Math.round(ms / MINUTE)}m`

export interface Capsule { task: Task; y: number; words: string; label: string; titled: boolean; lead: number; runs: { x: number; w: number; cut: boolean; ridge: string; cliffs: string }[] }
export interface Band { lane: Lane; y: number; height: number; hidden: number; rows: { row: Row; y: number }[] }
export interface FlowLayout {
  width: number; height: number; capsule: number; now: string; bands: Band[]; capsules: Capsule[]
  marks: { x: number; at: number; text: string }[]; seams: { x: number; text: string; d: string }[]
  relays: string; pauses: string; loops: { id: string; color: string; threads: string; bars: string }[]
}
const n = (v: number) => String(Math.round(v * 10) / 10)

// First free line for each item, from left to right
function pack<T>(items: T[], edges: (item: T) => [number, number], gap: number, limit = Infinity) {
  const ends: number[] = []
  const line = new Map<T, number>()
  for (const item of [...items].sort((a, b) => edges(a)[0] - edges(b)[0])) {
    const [from, to] = edges(item)
    const free = ends.findIndex(end => end + gap <= from)
    const at = Math.min(free < 0 ? ends.length : free, limit - 1)
    ends[at] = Math.max(ends[at] ?? 0, to)
    line.set(item, at)
  }
  return { line, count: ends.length }
}

// The context of every call as steps, and a gold mark where a compaction cut it down
function ridgeOf(task: Task, run: Span, time: Ruler, height: number, top: number) {
  const left = time.x(run.start_ms)
  const level = (tokens: number) => n(height * (1 - Math.min(1, tokens / top)))
  let ridge = ''
  let cliffs = (task.compaction_ms ?? []).filter(ts => ts >= run.start_ms && ts <= run.end_ms)
    .map(ts => `M${n(time.x(ts) - left)} 1V${height - 1}`).join('')
  let last = 0
  for (const [ts, tokens] of task.context) {
    if (ts >= run.start_ms && ts <= run.end_ms) {
      const x = n(time.x(ts) - left)
      if (!task.compaction_ms && last > LARGE_CONTEXT && tokens < last * LEFT) cliffs += `M${x} ${level(last)}V${level(tokens)}`
      ridge += ridge ? `H${x}V${level(tokens)}` : `M0 ${height}V${level(tokens)}`
    }
    last = tokens
  }
  return { ridge: ridge && `${ridge}H${n(time.x(run.end_ms) - left)}V${height}Z`, cliffs }
}

interface LayoutOptions { width: number; most?: number; now: number; geek: boolean; stacked: boolean; maxRows: number; inset?: number; lang?: Locale }

// `inset` keeps the times clear of what covers the left end of the axis
export function layoutFlow(lanes: Lane[], { width, most, now, geek, stacked, maxRows, inset = 0, lang = 'zh' }: LayoutOptions): FlowLayout {
  const shown = lanes.map(lane => ({ lane, rows: lane.rows.slice(0, maxRows), hidden: Math.max(0, lane.rows.length - maxRows) }))
  const tasks = shown.flatMap(l => l.rows.flatMap(r => r.tasks))
  const time = axis(tasks, width, now, geek, most, lang)
  const capsule = geek ? 34 : 24
  const bands: Band[] = []
  const capsules: Capsule[] = []
  const loops: FlowLayout['loops'] = []
  const top = Math.max(200_000, ...tasks.map(t => t.peak_tokens))
  const extent = (t: Task): [number, number] => [time.x(t.runs[0].start_ms), time.x(t.runs[t.runs.length - 1].end_ms)]
  let y = geek ? 42 : 26
  for (const { lane, rows, hidden } of shown) {
    const head = stacked ? 32 : lane.device?.online && lane.device.gpu ? 56 : 42
    const band: Band = { lane, y, height: 0, hidden, rows: [] }
    let at = y + 8 + (stacked ? head : 0)
    for (const row of rows) {
      band.rows.push({ row, y: at })
      const lines = pack([...row.tasks].sort((a, b) => a.began_ms - b.began_ms), extent, 6)
      for (let i = 0; i < lines.count; i += 1) {
        let deepest = 0
        for (const task of row.tasks.filter(t => lines.line.get(t) === i)) {
          const runs = task.runs.map(r => ({ x: time.x(r.start_ms), w: time.x(r.end_ms) - time.x(r.start_ms), cut: r.cut === true, ...ridgeOf(task, r, time, 21, top) }))
          const room = runs[lead(task)].w + 3
          const words = taskWords(task, geek, lang)
          const runningTag = lang === 'en' ? 'Running' : '正在运行'
          const label = [words, taskWords(task, false, lang), task.live ? `${task.tool} · ${runningTag}` : '', task.tool].find(text => text && wordWidth(text, geek) <= room) ?? ''
          const titled = task.title !== '' && label === words && room - wordWidth(words, geek) > 60
          capsules.push({ task, y: at, words, label, titled, lead: lead(task), runs })
          if (!geek || !task.subs.length) continue
          const edges = (s: Span): [number, number] => [time.x(s.start_ms), Math.max(time.x(s.start_ms) + 8, time.x(s.end_ms))]
          const spells = after(task.subs.flat(), task.runs[0].start_ms)
          const depth = pack(spells, edges, 7, 10)
          deepest = Math.max(deepest, depth.count)
          const from = at + capsule
          let threads = ''
          let bars = ''
          for (const s of spells) {
            const [a, b] = edges(s)
            const low = from + 7 + (depth.line.get(s) ?? 0) * 5
            threads += `M${n(a - 4)} ${from}C${n(a)} ${from} ${n(a - 3)} ${low} ${n(a + 2)} ${low}M${n(b - 2)} ${low}C${n(b + 3)} ${low} ${n(b)} ${from} ${n(b + 4)} ${from}`
            bars += `M${n(a + 2)} ${low}H${n(b - 2)}`
          }
          loops.push({ id: task.id, color: task.color, threads, bars })
        }
        at += capsule + 6 + (deepest ? deepest * 5 + 6 : 0)
      }
    }
    band.height = Math.max(at + 2 + (lane.rows.length > MAX_ROWS ? 22 : 0), y + head + 10) - y
    bands.push(band)
    y += band.height + 6
  }

  // A hand-over to another row or tool is a gold line, the same tool going on in the same row only a dotted one
  const placed = new Map(capsules.map(c => [c.task.id, c]))
  let relays = ''
  let pauses = ''
  for (const c of capsules) {
    const middle = c.y + capsule / 2
    c.runs.slice(1).forEach((r, i) => { pauses += `M${n(c.runs[i].x + c.runs[i].w + 4)} ${middle}H${n(r.x - 4)}` })
    const from = placed.get(c.task.parent ?? '')
    if (!from) continue
    const to = c.runs[0].x
    const source = from.runs.filter(r => r.x <= to).at(-1) ?? from.runs[0]
    const right = source.x + source.w
    if (from.y !== c.y) {
      const x = Math.max(source.x + Math.min(12, source.w / 2), Math.min(right - 12, to - 18))
      const start = from.y + (from.y < c.y ? capsule : 0)
      relays += `M${n(x)} ${start}C${n(x)} ${n((start + middle) / 2)} ${n(Math.max(2, to - 24))} ${middle} ${n(to - 2)} ${middle}m-5 -3.5l5 3.5l-5 3.5`
    } else if (from.task.tool !== c.task.tool) relays += `M${n(Math.min(right + 1, to - 5))} ${middle}H${n(to - 2)}m-4 -3.5l4 3.5l-4 3.5`
    else if (to > right) pauses += `M${n(right + 4)} ${middle}H${n(to - 4)}`
  }

  // The seams tell how long ago the work stopped. Without them the end of the axis has to say it
  const stopped = !geek && tasks.length > 0 && now - newest(tasks) > 3 * PAUSE_MS
  // Times stand where work started, first after a pause, then wherever there is room
  const spots: { ms: number; x: number; at: number }[] = []
  for (const ms of [...time.starts, ...tasks.flatMap(t => t.runs.map(r => r.start_ms)).sort((a, b) => a - b)]) {
    const x = time.x(ms)
    const at = Math.max(x, inset)
    if (at < time.width - (stopped ? 180 : 90) && spots.every(s => Math.abs(s.at - at) > 104)) spots.push({ ms, x, at })
  }
  spots.sort((a, b) => a.x - b.x)
  const marks = spots.map(({ ms, x, at }, i) => ({ x, at, text: dayClock(ms, now, spots[i - 1]?.ms, lang) }))
  const end = lang === 'en'
    ? (!tasks.length ? 'No tasks in window' : stopped ? `${dayClock(newest(tasks), now, spots.at(-1)?.ms, lang)} idle · Now` : 'Now')
    : (!tasks.length ? '这段时间没有任务' : stopped ? `${dayClock(newest(tasks), now, spots.at(-1)?.ms, lang)} 停 · 现在` : '现在')
  let labelled = -99
  const seams = geek ? time.folds.map(({ x, ms }) => {
    let d = `M${n(x)} 40`
    for (let at = 48, i = 1; at < y - 10; at += 7 + Math.abs(Math.sin(x + i * 7)) * 8, i += 1) d += `L${n(x + Math.sin(x * 3 + i * 12.9898) * 3)} ${n(at)}`
    const text = x - labelled > 24 ? pause(ms) : ''
    if (text) labelled = x
    return { x, text, d: `${d}L${n(x)} ${y - 6}` }
  }) : []
  return { width: time.width, height: Math.max(26, y - 6), capsule, now: end, bands, capsules, marks, seams, relays, pauses, loops }
}
