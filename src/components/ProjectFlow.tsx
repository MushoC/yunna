import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { ArrowRight, AudioWaveform, ChevronLeft } from 'lucide-react'
import { formatTokens, singleLine } from '../lib/format'
import {
  CLOUD, buildLanes, buildTasks, dayClock, layoutFlow, newestTasks, peakOverlap, roughly, type Capsule, type CloudNode, type Task,
} from '../lib/project-flow'
import { yunnaApi, type BoardSummary, type BoardTopic, type FleetSnapshot, type SessionTimeline } from '../lib/stream-client'
import { UNASSIGNED, type ProjectIndex, type Scope } from '../lib/topic-filters'
import { LedgerPair } from './VendorMark'

export interface EventFocus { session_id: string; title: string }

const NO_TIMELINE: SessionTimeline = { segments: {}, flow: {} }
const deviceStates: Record<string, string> = {
  idle: '空闲', active: '轻载', busy: '忙碌', owner_gaming_or_active: '前台使用中', releasing: '即将释放', offline: '离线', unknown: '待核验',
}
const paint = (color: string): CSSProperties & Record<'--tool', string> => ({ '--tool': color })
const sized = (height: number, left: number): CSSProperties & Record<'--left', string> => ({ height, '--left': `${left}px` })

function Meter({ label, free, total }: { label: string; free: number | null; total: number | null }) {
  if (free == null || !total) return null
  return <span className="flow-meter" data-low={free / total < .35}>
    {label}<i><b style={{ width: `${Math.min(100, free / total * 100)}%` }} /></i>{Math.round(free)}G
  </span>
}

export function GeekSwitch({ on, onChange, label = '极客' }: { on: boolean; onChange: (on: boolean) => void; label?: string }) {
  return <button type="button" role="switch" aria-checked={on} aria-label="极客深度视图" title="极客深度视图"
    className="geek-switch" onClick={() => onChange(!on)}>
    <AudioWaveform size={14} />{label}<i />
  </button>
}

// Fetches run lengths and call details. After the first load only sessions with new steps are read again.
function useTimeline(board: BoardSummary, sinceMs: number, gapMs: number, context: boolean) {
  const [timeline, setTimeline] = useState<SessionTimeline | null>(null)
  const [failed, setFailed] = useState(false)
  const read = useRef({ key: '', at: new Map<string, number>() })
  useEffect(() => {
    let live = true
    const key = `${gapMs}:${context}`
    const at = read.current.key === key ? read.current.at : new Map<string, number>()
    const due = board.topics.flatMap(t => t.slices).filter(s => s.last_event_ms >= sinceMs && at.get(s.session_id) !== s.last_event_ms)
    void yunnaApi.getTimeline(due.map(s => s.session_id), gapMs, context).then(part => {
      if (!live) return
      const fresh = read.current.key !== key
      for (const s of due) at.set(s.session_id, s.last_event_ms)
      read.current = { key, at }
      setFailed(false)
      setTimeline(old => !old || fresh ? part : { segments: { ...old.segments, ...part.segments }, flow: { ...old.flow, ...part.flow } })
    }, () => {
      if (!live) return
      setFailed(true)
      setTimeline(old => old ?? NO_TIMELINE)
    })
    return () => { live = false }
  }, [board, sinceMs, gapMs, context])
  return { timeline, failed }
}

interface ProjectFlowProps {
  board: BoardSummary
  topics: BoardTopic[]
  fleet: FleetSnapshot | null
  index: ProjectIndex
  scope: Scope
  onScope: (scope: Scope) => void
  geek: boolean
  onGeek: (on: boolean) => void
  onTopic: (topicId: string) => void
  onShowEvents: (focus: EventFocus) => void
}

export const ProjectFlow = memo(function ProjectFlow({ board, topics, fleet, index, scope, onScope, geek, onGeek, onTopic, onShowEvents }: ProjectFlowProps) {
  const [now, setNow] = useState(Date.now)
  const [body, setBody] = useState(0)
  const [pages, setPages] = useState(1)
  const [allRows, setAllRows] = useState(false)
  const [picked, setPicked] = useState<string | null>(null)
  const card = useRef<HTMLElement>(null)
  const plot = useRef<HTMLDivElement>(null)
  const followNow = useRef(true)
  useEffect(() => {
    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(id)
  }, [board])
  useEffect(() => {
    if (!card.current) return
    const observer = new ResizeObserver(([entry]) => setBody(Math.floor(entry.contentRect.width)))
    observer.observe(card.current)
    return () => observer.disconnect()
  }, [])

  const sinceMs = board.generated_ms - board.window_hours * 3_600_000
  const gapMs = (geek ? 10 : 30) * 60_000
  const { timeline, failed } = useTimeline(board, sinceMs, gapMs, geek)
  const members = scope.project ? index.options.get(scope.project)?.members : undefined
  const clouds = useMemo((): CloudNode[] => [
    ...(fleet?.pools ?? []).map(p => ({ id: p.id, label: p.label, online: p.online, busy: (p.active_sessions ?? 0) > 0, jobs: p.jobs })),
    ...(fleet?.services ?? []).filter(s => s.kind === 'sandbox')
      .map(s => ({ id: s.id, label: s.label, online: s.online, busy: (s.activity?.cloud_agents ?? 0) > 0, jobs: s.jobs })),
  ], [fleet])
  // Narrow screens put the device above its rows instead of beside them
  const stacked = body > 0 && body < 700
  const left = stacked ? 104 : 330
  const width = Math.max(120, body - left - 12)
  const { lanes, older, running } = useMemo(() => {
    if (!timeline || !body) return { lanes: [], older: 0, running: 0 }
    const devices = (fleet?.devices ?? []).filter(d => !scope.host || [d.id, d.label].some(v => v.toLowerCase() === scope.host?.toLowerCase()))
    const tasks = buildTasks(topics, devices, clouds, timeline, {
      sinceMs, now, gapMs,
      shows: (project, host) => (!members || members.has((project || UNASSIGNED).toLowerCase())) && (!scope.host || host.toLowerCase() === scope.host.toLowerCase()),
    })
    const page = geek ? { tasks, older: 0 } : newestTasks(tasks, width * pages, now)
    return { lanes: buildLanes(page.tasks, devices, index), older: page.older, running: tasks.filter(t => t.live).length }
  }, [topics, fleet, clouds, index, timeline, members, scope.host, sinceMs, gapMs, now, geek, body, width, pages])
  const flow = useMemo(() => layoutFlow(lanes, { width, now, geek, stacked, maxRows: allRows ? Infinity : 6, inset: older ? 68 : 0 }),
    [lanes, width, now, geek, stacked, allRows, older])
  const order = useMemo(() => [...flow.capsules].sort((a, b) => a.task.runs[a.lead].start_ms - b.task.runs[b.lead].start_ms), [flow])
  const chosen = flow.capsules.find(c => c.task.id === picked) ?? null
  const reachable = chosen ?? order.at(-1)

  useEffect(() => {
    setPages(1)
    followNow.current = true
  }, [scope, geek, board.window_hours])
  // The newest work is at the right edge. Stay there until someone scrolls back
  useLayoutEffect(() => {
    if (plot.current && followNow.current) plot.current.scrollLeft = plot.current.scrollWidth
  }, [flow])

  const pick = (task: Task | null) => {
    setPicked(task?.id ?? null)
    if (task?.topic) onTopic(task.topic)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || !order.length) return
    const at = order.findIndex(c => c.task.id === reachable?.task.id)
    const next = e.key === 'ArrowRight' ? Math.min(order.length - 1, at + 1) : e.key === 'ArrowLeft' ? Math.max(0, at - 1)
      : e.key === 'Home' ? 0 : e.key === 'End' ? order.length - 1 : null
    if (e.key === 'Escape') return setPicked(null)
    if (next === null) return
    e.preventDefault()
    pick(order[next].task)
    plot.current?.querySelector<HTMLElement>(`[data-task="${CSS.escape(order[next].task.id)}"]`)?.focus()
  }

  const tools = [...new Map([...flow.capsules].sort((a, b) => Number(!a.task.topic) - Number(!b.task.topic))
    .map(c => [c.task.topic ? c.task.tool : '算力任务', c.task.color]))]
  const cloudRows = flow.bands.find(b => b.lane.id === CLOUD)?.rows.map(r => r.row.project)
  const idleClouds = clouds.filter(c => !cloudRows?.includes(c.label))
  return (
    <section ref={card} className="flow-card" data-geek={geek} data-stacked={stacked} aria-label="项目流">
      <header className="flow-head">
        <h2>项目流</h2>
        <span className="truncate">{scope.project ? index.options.get(scope.project)?.name : '全部项目'}</span>
        {running > 0 && <span className="flow-running"><i />{running} 项正在运行</span>}
        {failed && <span role="alert" className="text-destructive">明细读取失败</span>}
        {geek && <span className="flow-legend">
          {tools.map(([tool, color]) => <span key={tool} style={paint(color)}><i />{tool}</span>)}
          <span><svg width="12" height="12"><path d="M6 0L4 4L8 7L6 12" /></svg>空档</span>
          <span><svg width="12" height="12"><path d="M6 1V11" /></svg>压缩</span>
        </span>}
        <GeekSwitch on={geek} onChange={onGeek} />
      </header>

      <div className="flow-body" style={sized(flow.height, left)}>
        {flow.bands.map(({ lane, y, height, rows, hidden }) => (
          <div key={lane.id} className="flow-band" style={{ top: y, height }} role="group" aria-label={lane.label}>
            <div className="flow-device" data-state={lane.device?.state} title={lane.device ? `${lane.label} · ${deviceStates[lane.device.state]}` : lane.label}>
              <strong><i className="flow-dot" data-online={lane.device?.online ?? lane.id === CLOUD} data-taken={lane.device?.state === 'owner_gaming_or_active'} /><span className="truncate">{lane.label}</span></strong>
              {lane.device && !lane.device.online ? <span className="flow-meter">离线</span> : <>
                <Meter label="内存" free={lane.device?.ram_free_gb ?? null} total={lane.device?.ram_total_gb ?? null} />
                <Meter label="显存" free={lane.device?.gpu?.free_gb ?? null} total={lane.device?.gpu?.total_gb ?? null} />
              </>}
            </div>
            {rows.map(({ row, y: at }, i) => (
              <button key={row.key} type="button" className="flow-row" style={{ top: at - y, height: flow.capsule }} title={row.branch ? `${row.project} · ${row.branch}` : row.project}
                disabled={scope.project === row.key || lane.id === CLOUD} onClick={() => onScope({ ...scope, project: members ? row.key : row.project.toLowerCase() })}>
                {(!members || lane.id === CLOUD) && row.project !== rows[i - 1]?.row.project && <span className="truncate">{row.project === UNASSIGNED ? '临时' : row.project}</span>}
                {row.branch && <b className="truncate">{row.branch}</b>}
              </button>
            ))}
            {(hidden > 0 || (allRows && rows.length > 6)) && <button type="button" className="flow-more" onClick={() => setAllRows(v => !v)}>{hidden > 0 ? `另 ${hidden} 行` : '收起'}</button>}
          </div>
        ))}
        <div className="flow-plot" ref={plot} onKeyDown={onKeyDown}
          onScroll={e => { followNow.current = e.currentTarget.scrollLeft + e.currentTarget.clientWidth >= e.currentTarget.scrollWidth - 8 }}>
          <div style={{ width: flow.width, height: flow.height }}>
            <svg width={flow.width} height={flow.height} aria-hidden="true">
              {flow.seams.map(s => <g key={s.x} className="flow-seam"><path d={s.d} />{s.text && <text x={s.x} y={34}>{s.text}</text>}</g>)}
              <path className="flow-pause" d={flow.pauses} />
              <path className="flow-relay" d={flow.relays} />
              {flow.loops.map(l => <g key={l.id} className="flow-loops" style={paint(l.color)}><path d={l.threads} /><path d={l.bars} /></g>)}
              {flow.marks.map(m => <g key={m.x}>{!geek && <path className="flow-guide" d={`M${m.x} 24V${flow.height}`} />}<text x={m.at} y={16}>{m.text}</text></g>)}
              {flow.capsules.length > 0 && <text x={flow.width - 2} y={16} textAnchor="end">现在</text>}
            </svg>
            {flow.capsules.map(c => (
              <CapsuleView key={c.task.id} capsule={c} height={flow.capsule} picked={c === chosen} tabbable={c === reachable} geek={geek}
                onPick={() => pick(c === chosen ? null : c.task)} />
            ))}
          </div>
        </div>
        {older > 0 && <button type="button" className="flow-older" onClick={() => {
          followNow.current = false
          setPages(p => p + 1)
        }}><ChevronLeft size={13} />更早 {older}</button>}
        {timeline && !flow.capsules.length && <span className="flow-empty">这段时间没有任务</span>}
      </div>

      {idleClouds.length > 0 && !scope.host && <div className="flow-cloud">
        <strong>{!cloudRows && CLOUD}</strong>
        {idleClouds.map(c => <span key={c.id} data-online={c.online}><i className="flow-dot" data-online={c.online} />{c.label}{c.busy && ' · 正在运行'}</span>)}
      </div>}
      {chosen && <TaskLine key={chosen.task.id} task={chosen.task} now={now} geek={geek} onShowEvents={onShowEvents} />}
    </section>
  )
})

function CapsuleView({ capsule, height, picked, tabbable, geek, onPick }: {
  capsule: Capsule; height: number; picked: boolean; tabbable: boolean; geek: boolean; onPick: () => void
}) {
  const { task, words, label, titled, lead, runs, y } = capsule
  const hint = [words, singleLine(task.title, 90)].filter(Boolean).join('\n')
  return <>
    {runs.map((r, i) => (
      <button key={i} type="button" className="flow-task" data-task={i === lead ? task.id : undefined} data-live={task.live && i === runs.length - 1} data-error={task.error} data-cut={r.cut}
        style={{ ...paint(task.color), left: r.x, width: r.w, top: y, height }} title={hint} aria-label={hint} aria-expanded={picked}
        aria-hidden={i === lead ? undefined : true} tabIndex={i === lead && tabbable ? 0 : -1} onClick={onPick}>
        {geek && r.ridge && <svg width={r.w} height={21} aria-hidden="true"><path className="flow-ridge" d={r.ridge} /><path className="flow-cliff" d={r.cliffs} /></svg>}
        {i === lead && label && <span>{label}{titled && <small className="truncate">{singleLine(task.title, 90)}</small>}</span>}
      </button>
    ))}
  </>
}

function TaskLine({ task, now, geek, onShowEvents }: { task: Task; now: number; geek: boolean; onShowEvents: (focus: EventFocus) => void }) {
  const to = task.runs[task.runs.length - 1].end_ms
  return (
    <div className="flow-line" style={paint(task.color)} aria-live="polite">
      <strong><i />{task.tool}</strong>
      {task.title && <span className="flow-title truncate" title={singleLine(task.title, 300)}>{singleLine(task.title, 120)}</span>}
      <span>{dayClock(task.began_ms, now)} → {task.live ? '现在' : dayClock(to, now, task.began_ms)} · 工作 {roughly(task.active_ms / 1000)}</span>
      {task.eta_s !== null && <span>剩约 {roughly(task.eta_s)}</span>}
      {task.calls > 0 && <span>{task.calls} 次调用</span>}
      {task.subs.length > 0 && <span>子任务 {task.subs.length} · 同时 {peakOverlap(task.subs.flat())}</span>}
      {task.calls > 0 && <span>整理上下文 {task.compactions} 次{geek && ` · 峰值 ${formatTokens(task.peak_tokens)}`}</span>}
      {task.topic && <LedgerPair apiUsd={task.api_usd} subUsd={task.sub_usd} tokens={task.tokens} />}
      {task.topic && <button type="button" onClick={() => onShowEvents({ session_id: task.id, title: task.title })}>查看事件流步骤 <ArrowRight size={14} /></button>}
    </div>
  )
}
