import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { ArrowRight, AudioWaveform, ChevronLeft, Waves } from 'lucide-react'
import { formatTokens, singleLine } from '../lib/format'
import { displayProject, useI18n } from '../lib/i18n'
import {
  CLOUD, MAX_ROWS, PAUSE_MS, buildLanes, buildTasks, dayClock, layoutFlow, newestTasks, peakOverlap, roughly, type Capsule, type CloudNode, type Task,
} from '../lib/project-flow'
import { yunnaApi, type BoardSummary, type BoardTopic, type FleetSnapshot, type SessionTimeline } from '../lib/stream-client'
import { UNASSIGNED, type ProjectIndex, type Scope } from '../lib/topic-filters'
import { isPoolBusy } from './FleetPanel'
import { HandoffButton } from './HandoffButton'
import { LedgerPair } from './VendorMark'
import { WaterCanvas } from './WaterCanvas'

export interface EventFocus { session_id: string; title: string; until_ms: number | null } // null: up to now
export type FlowZoomTier = 'macro' | 'mid' | 'micro'

const NO_TIMELINE: SessionTimeline = { segments: {}, flow: {} }
const paint = (color: string): CSSProperties & Record<'--tool', string> => ({ '--tool': color })
const sized = (height: number, left: number): CSSProperties & Record<'--left', string> => ({ height, '--left': `${left}px` })

function Meter({ label, free, total }: { label: string; free: number | null; total: number | null }) {
  const { t } = useI18n()
  if (free == null || !total) return null
  return <span className="flow-meter" data-low={free / total < .35}>
    {label}<i><b style={{ width: `${Math.min(100, free / total * 100)}%` }} /></i>{t.flow.freeGb(Math.round(free))}
  </span>
}

export function GeekSwitch({ on, onChange, label }: { on: boolean; onChange: (on: boolean) => void; label?: string }) {
  const { t } = useI18n()
  return <button type="button" role="switch" aria-checked={on} aria-label={t.flow.geekFull} title={t.flow.geekFull}
    className="geek-switch" onClick={() => onChange(!on)}>
    <AudioWaveform size={14} />{label ?? t.flow.geekShort}<i />
  </button>
}

export function WaterSwitch({ on, onChange, label }: { on: boolean; onChange: (on: boolean) => void; label?: string }) {
  const { t } = useI18n()
  return <button type="button" role="switch" aria-checked={on} aria-label={t.zoom.waterAria} title={t.zoom.waterAria}
    className="geek-switch" onClick={() => onChange(!on)}>
    <Waves size={14} />{label ?? t.zoom.waterShort}<i />
  </button>
}

// Fetches run lengths and call details. After the first load only sessions with new steps are read again.
function useTimeline(board: BoardSummary, sinceMs: number, context: boolean) {
  const [timeline, setTimeline] = useState<SessionTimeline | null>(null)
  const [failed, setFailed] = useState(false)
  const read = useRef({ context, at: new Map<string, number>() })
  useEffect(() => {
    let live = true
    const fresh = read.current.context !== context
    const at = fresh ? new Map<string, number>() : read.current.at
    const due = board.topics.filter(t => t.last_event_ms > sinceMs).flatMap(t => t.slices).filter(s => at.get(s.session_id) !== s.last_event_ms)
    void yunnaApi.getTimeline(due.map(s => s.session_id), PAUSE_MS, context).then(part => {
      if (!live) return
      for (const s of due) at.set(s.session_id, s.last_event_ms)
      read.current = { context, at }
      setFailed(false)
      setTimeline(old => !old || fresh ? part : { segments: { ...old.segments, ...part.segments }, flow: { ...old.flow, ...part.flow } })
    }, () => {
      if (!live) return
      setFailed(true)
      setTimeline(old => old ?? NO_TIMELINE)
    })
    return () => { live = false }
  }, [board, sinceMs, context])
  return { timeline, failed }
}

interface ProjectFlowProps {
  board: BoardSummary
  topics: BoardTopic[]
  search: string
  fleet: FleetSnapshot | null
  index: ProjectIndex
  scope: Scope
  onScope: (scope: Scope) => void
  geek: boolean
  onGeek: (on: boolean) => void
  waterRipple?: boolean
  onWaterRipple?: (on: boolean) => void
  onTopic: (topicId: string) => void
  onShowEvents: (focus: EventFocus) => void
  pulseKey?: string | number | null
}

export const ProjectFlow = memo(function ProjectFlow({ board, topics, search, fleet, index, scope, onScope, geek, onGeek, waterRipple = true, onWaterRipple, onTopic, onShowEvents, pulseKey = null }: ProjectFlowProps) {
  const { lang, t } = useI18n()
  const [now, setNow] = useState(Date.now)
  const [body, setBody] = useState(0)
  const [pages, setPages] = useState(1)
  const [allRows, setAllRows] = useState(false)
  const [macroMode, setMacroMode] = useState(false)
  const [picked, setPicked] = useState<{ id: string; until_ms: number | null } | null>(null)
  const zoomTier: FlowZoomTier = geek ? 'micro' : macroMode ? 'macro' : 'mid'
  const selectZoomTier = (tier: FlowZoomTier) => {
    if (tier === 'micro') {
      setMacroMode(false)
      if (!geek) onGeek(true)
    } else if (tier === 'macro') {
      setMacroMode(true)
      if (geek) onGeek(false)
    } else {
      setMacroMode(false)
      if (geek) onGeek(false)
    }
  }
  const card = useRef<HTMLElement>(null)
  const plot = useRef<HTMLDivElement>(null)
  const followNow = useRef(true)
  const back = useRef(0) // the distance from now at which someone asked for older work
  const last = useRef<string | null>(null) // the arrow keys go on from here when nothing is open
  useEffect(() => {
    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(id)
  }, [board])
  useEffect(() => {
    if (!card.current) return
    const observer = new ResizeObserver(([entry]) => setBody(width => Math.floor(entry.contentRect.width) || width))
    observer.observe(card.current)
    return () => observer.disconnect()
  }, [])

  const sinceMs = board.generated_ms - board.window_hours * 3_600_000
  const gapMs = geek ? PAUSE_MS : 3 * PAUSE_MS
  const { timeline, failed } = useTimeline(board, sinceMs, geek)
  const members = scope.project ? index.options.get(scope.project)?.members : undefined
  const clouds = useMemo((): CloudNode[] => [
    ...(fleet?.pools ?? []).map(p => ({ id: p.id, label: p.label, online: p.online || isPoolBusy(p), busy: isPoolBusy(p), jobs: p.jobs })),
    ...(fleet?.services ?? []).filter(s => s.kind === 'sandbox')
      .map(s => ({ id: s.id, label: s.label, online: s.online, busy: (s.activity?.cloud_agents ?? 0) > 0, jobs: s.jobs })),
  ], [fleet])
  // Narrow screens put the device above its rows instead of beside them
  const stacked = body > 0 && body < 700
  const left = stacked ? 104 : 330
  const width = Math.max(120, body - left - 12)
  const { tasks, lanes, fullLanes, older } = useMemo(() => {
    if (!timeline || !body) return { tasks: [], lanes: [], fullLanes: [], older: 0 }
    const devices = (fleet?.devices ?? []).filter(d => !scope.host || [d.id, d.label].some(v => v.toLowerCase() === scope.host?.toLowerCase()))
    const word = search.trim().toLowerCase()
    const tasks = buildTasks(topics, devices, clouds, timeline, {
      sinceMs, now, gapMs, lang,
      shows: (project, host) => (!members || members.has((project || UNASSIGNED).toLowerCase())) && (!scope.host || host.toLowerCase() === scope.host.toLowerCase()),
    }).filter(task => task.topic || !word || [task.checkout || UNASSIGNED, task.host, task.tool, task.title].some(text => text.toLowerCase().includes(word))) // the topics come filtered
    const page = geek ? { tasks, older: 0 } : newestTasks(tasks, width * pages, now, lang)
    return {
      tasks,
      lanes: buildLanes(page.tasks, devices, index),
      fullLanes: buildLanes(tasks, devices, index),
      older: page.older,
    }
  }, [topics, search, fleet, clouds, index, timeline, members, scope.host, sinceMs, gapMs, now, geek, body, width, pages, lang])
  const flow = useMemo(() => layoutFlow(lanes, { width, most: geek ? undefined : width * pages, now, geek, stacked, maxRows: allRows ? Infinity : MAX_ROWS, inset: older ? (lang === 'en' ? 88 : 68) : 0, lang }),
    [lanes, width, pages, now, geek, stacked, allRows, older, lang])
  const order = useMemo(() => [...flow.capsules].sort((a, b) => a.task.runs[a.lead].start_ms - b.task.runs[b.lead].start_ms), [flow])
  // What is open stays open when newer work pushes its capsule off the page
  const open = tasks.find(task => task.id === picked?.id)
  const running = tasks.filter(task => task.live).length
  const reachable = order.find(c => c.task.id === (picked?.id ?? last.current)) ?? order.at(-1)

  useEffect(() => {
    setPages(1)
    followNow.current = true
  }, [scope.project, scope.host, geek, board.window_hours])
  // The newest work is at the right edge. Stay there until someone scrolls back, or asks for the page before this one
  useLayoutEffect(() => {
    const view = plot.current
    if (!view) return
    if (followNow.current) view.scrollLeft = view.scrollWidth
    else if (back.current) view.scrollLeft = view.scrollWidth - back.current - view.clientWidth * .9
    back.current = 0
  }, [flow])

  // The run that was picked is where the event stream opens. Nothing follows the last one, so it has no end
  const pick = ({ task }: Capsule, run: number, toggle = false) => {
    const until_ms = run === task.runs.length - 1 ? null : task.runs[run].end_ms
    last.current = task.id
    if (toggle && picked?.id === task.id && picked.until_ms === until_ms) return setPicked(null)
    setPicked({ id: task.id, until_ms })
    if (task.topic) onTopic(task.topic)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || !order.length) return
    const at = order.findIndex(c => c.task.id === reachable?.task.id)
    const next = e.key === 'ArrowRight' ? Math.min(order.length - 1, at + 1) : e.key === 'ArrowLeft' ? Math.max(0, at - 1)
      : e.key === 'Home' ? 0 : e.key === 'End' ? order.length - 1 : null
    if (e.key === 'Escape') return setPicked(null)
    if (next === null) return
    e.preventDefault()
    pick(order[next], order[next].lead)
    plot.current?.querySelector<HTMLElement>(`[data-task="${CSS.escape(order[next].task.id)}"]`)?.focus()
  }

  const tools = [...new Map([...flow.capsules].sort((a, b) => Number(!a.task.topic) - Number(!b.task.topic))
    .map(c => [c.task.topic ? c.task.tool : t.flow.computeJob, c.task.color]))]
  const scopeLabel = scope.project ? displayProject(index.options.get(scope.project)?.name, lang) : t.flow.allProjects
  const isDark = typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
  const horizonBands = useMemo(() => {
    if (zoomTier !== 'macro') return []
    const BINS = 48
    const spanMs = Math.max(1, now - sinceMs)
    return fullLanes.map(lane => {
      const bins = new Float64Array(BINS)
      let totalTasks = 0
      for (const row of lane.rows) {
        for (const task of row.tasks) {
          totalTasks += 1
          for (const run of task.runs) {
            const s = Math.max(0, Math.min(BINS - 1, Math.floor(((run.start_ms - sinceMs) / spanMs) * BINS)))
            const e = Math.max(s, Math.min(BINS - 1, Math.floor(((run.end_ms - sinceMs) / spanMs) * BINS)))
            for (let b = s; b <= e; b += 1) bins[b] += 1
          }
        }
      }
      let peak = 1
      for (let b = 0; b < BINS; b += 1) if (bins[b] > peak) peak = bins[b]
      return { lane, bins: Array.from(bins), peak, totalTasks }
    })
  }, [zoomTier, fullLanes, sinceMs, now])

  return (
    <section ref={card} className="flow-card" data-geek={geek} data-zoom={zoomTier} data-stacked={stacked} aria-label={t.flow.title}>
      <header className="flow-head">
        <h2>{t.flow.title}</h2>
        <span className="truncate">{scopeLabel}</span>
        {running > 0 && <span className="flow-running"><i />{t.flow.runningCount(running)}</span>}
        {failed && <span role="alert" className="text-destructive">{t.flow.timelineFailed}</span>}
        {geek && <span className="flow-legend">
          {tools.map(([tool, color]) => <span key={tool} style={paint(color)}><i />{tool}</span>)}
          <span><svg width="12" height="12"><path d="M6 0L4 4L8 7L6 12" /></svg>{t.flow.idleGap}</span>
          <span><svg width="12" height="12"><path d="M6 1V11" /></svg>{t.flow.compaction}</span>
        </span>}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {onWaterRipple && zoomTier !== 'macro' && (
            <WaterSwitch on={waterRipple} onChange={onWaterRipple} />
          )}
          <div className="flow-zoom-switch" role="group" aria-label={t.zoom.aria}>
            {([
              ['macro', t.zoom.macro],
              ['mid', t.zoom.mid],
              ['micro', t.zoom.micro],
            ] as const).map(([tierId, tierLabel]) => (
              <button
                key={tierId}
                type="button"
                aria-pressed={zoomTier === tierId}
                onClick={() => selectZoomTier(tierId)}
              >
                {tierLabel}
              </button>
            ))}
          </div>
        </div>
      </header>

      {zoomTier === 'macro' ? (
        <div className="flow-horizon-list" title={t.zoom.macroHint}>
          {horizonBands.map(({ lane, bins, peak, totalTasks }) => {
            const laneLabel = lane.id === CLOUD ? t.flow.cloud : lane.label
            const midCut = Math.max(1, peak * 0.5)
            return (
              <button
                key={lane.id}
                type="button"
                className="flow-horizon-row"
                onClick={() => selectZoomTier('mid')}
              >
                <span className="flow-horizon-label">
                  <i className="flow-dot" data-online={lane.device?.online} data-taken={lane.device?.state === 'owner_gaming_or_active'} />
                  <strong className="truncate">{laneLabel}</strong>
                  <small className="font-mono text-10 text-muted-foreground">{totalTasks}</small>
                </span>
                <span className="flow-horizon-strip" aria-hidden="true">
                  {bins.map((val, idx) => {
                    const basePct = Math.min(100, (Math.min(val, midCut) / midCut) * 100)
                    const overPct = val > midCut ? Math.min(100, ((val - midCut) / midCut) * 100) : 0
                    return (
                      <span key={idx} className="flow-horizon-bin">
                        {basePct > 0 && <i className="horizon-band-1" style={{ height: `${Math.max(16, basePct)}%` }} />}
                        {overPct > 0 && <i className="horizon-band-2" style={{ height: `${Math.max(16, overPct)}%` }} />}
                      </span>
                    )
                  })}
                </span>
              </button>
            )
          })}
        </div>
      ) : (
      <div className="flow-body" style={sized(flow.height, left)}>
        {waterRipple && <WaterCanvas pulseKey={pulseKey ?? picked?.id ?? null} dark={isDark} />}
        {flow.bands.map(({ lane, y, height, rows, hidden }) => {
          const laneLabel = lane.id === CLOUD ? t.flow.cloud : lane.label
          return (
            <div key={lane.id} className="flow-band" style={{ top: y, height }} role="group" aria-label={laneLabel}>
              <div className="flow-device" data-state={lane.device?.state} title={lane.device ? `${laneLabel} · ${t.flow.deviceStates[lane.device.state]}` : laneLabel}>
                <strong><i className="flow-dot" data-online={lane.device?.online} data-taken={lane.device?.state === 'owner_gaming_or_active'} /><span className="truncate">{laneLabel}</span>
                  {lane.device?.state === 'owner_gaming_or_active' && <small>{t.flow.inUse}</small>}</strong>
                {lane.device && !lane.device.online ? <span className="flow-meter">{t.flow.offline}</span> : <>
                  <Meter label={t.flow.ram} free={lane.device?.ram_free_gb ?? null} total={lane.device?.ram_total_gb ?? null} />
                  <Meter label={t.flow.vram} free={lane.device?.gpu?.free_gb ?? null} total={lane.device?.gpu?.total_gb ?? null} />
                </>}
              </div>
              {rows.map(({ row, y: at }, i) => {
                const target = members ? row.key : row.project.toLowerCase()
                const rowProjectLabel = displayProject(row.project, lang, true)
                const rowTitle = row.branch ? `${displayProject(row.project, lang)} · ${row.branch}` : displayProject(row.project, lang)
                return <button key={row.key} type="button" className="flow-row" style={{ top: at - y, height: flow.capsule }} title={rowTitle}
                  disabled={scope.project === row.key || lane.id === CLOUD || !index.options.has(target)} onClick={() => onScope({ ...scope, project: target })}>
                  {(!members || lane.id === CLOUD) && row.project !== rows[i - 1]?.row.project && <span className="truncate">{rowProjectLabel}</span>}
                  {row.branch && <b className="truncate">{row.branch}</b>}
                </button>
              })}
              {(hidden > 0 || (allRows && rows.length > MAX_ROWS)) && <button type="button" className="flow-more" onClick={() => setAllRows(v => !v)}>{hidden > 0 ? t.flow.moreRows(hidden) : t.common.collapse}</button>}
            </div>
          )
        })}
        <div className="flow-plot" ref={plot} onKeyDown={onKeyDown}
          onScroll={e => { followNow.current = e.currentTarget.scrollLeft + e.currentTarget.clientWidth >= e.currentTarget.scrollWidth - 8 }}>
          <div style={{ width: flow.width, height: flow.height }}>
            <svg width={flow.width} height={flow.height} aria-hidden="true">
              {flow.seams.map(s => <g key={s.x} className="flow-seam"><path d={s.d} />{s.text && <text x={s.x} y={34}>{s.text}</text>}</g>)}
              <path className="flow-pause" d={flow.pauses} />
              {flow.loops.map(l => <g key={l.id} className="flow-loops" style={paint(l.color)}><path d={l.threads} /><path d={l.bars} /></g>)}
              {flow.marks.map(m => <g key={m.x}>{!geek && <path className="flow-guide" d={`M${m.x} 24V${flow.height}`} />}<text x={m.at} y={16}>{m.text}</text></g>)}
              {timeline && <text x={flow.width - 2} y={16} textAnchor="end">{flow.now}</text>}
            </svg>
            {/* In order of time, so that a new task is added at the end and moves no other: a moved button loses the focus */}
            {order.map(c => (
              <CapsuleView key={c.task.id} capsule={c} height={flow.capsule} picked={c.task.id === picked?.id} tabbable={c === reachable} geek={geek}
                onPick={run => pick(c, run, true)} />
            ))}
            <svg className="flow-relay" width={flow.width} height={flow.height} aria-hidden="true"><path d={flow.relays} /></svg>
          </div>
        </div>
        {older > 0 && <button type="button" className="flow-older" onClick={() => {
          followNow.current = false
          back.current = plot.current ? plot.current.scrollWidth - plot.current.scrollLeft : 0
          setPages(p => p * 2)
        }}><ChevronLeft size={13} />{t.flow.older(older)}</button>}
      </div>
      )}

      {clouds.length > 0 && !scope.host && <div className="flow-cloud">
        <strong>{!flow.bands.some(b => b.lane.id === CLOUD) && t.flow.cloud}</strong>
        {clouds.map(c => <span key={c.id} data-online={c.online}><i className="flow-dot" data-online={c.online} data-taken={c.busy || undefined} />{c.label}{c.busy && ` · ${t.flow.running}`}</span>)}
      </div>}
      {open && <TaskLine key={open.id} task={open} now={now} geek={geek} onShowEvents={() => onShowEvents({ session_id: open.id, title: open.title, until_ms: picked?.until_ms ?? null })} />}
    </section>
  )
})

function CapsuleView({ capsule, height, picked, tabbable, geek, onPick }: {
  capsule: Capsule; height: number; picked: boolean; tabbable: boolean; geek: boolean; onPick: (run: number) => void
}) {
  const { task, words, label, titled, lead, runs, y } = capsule
  const hint = [words, singleLine(task.title, 90), [task.host, task.checkout].filter(Boolean).join(' · ')].filter(Boolean).join('\n')
  return <>
    {runs.map((r, i) => (
      <button key={i} type="button" className="flow-task" data-task={i === lead ? task.id : undefined} data-live={task.live && i === runs.length - 1} data-error={task.error} data-cut={r.cut}
        style={{ ...paint(task.color), left: r.x, width: r.w, top: y, height }} title={hint} aria-label={hint} aria-expanded={picked}
        aria-hidden={i === lead ? undefined : true} tabIndex={i === lead && tabbable ? 0 : -1} onClick={() => onPick(i)}>
        {geek && (r.ridge || r.cliffs) && <svg width={r.w} height={21} aria-hidden="true"><path className="flow-ridge" d={r.ridge} /><path className="flow-cliff" d={r.cliffs} /></svg>}
        {i === lead && label && <span>{label}{titled && <small className="truncate">{singleLine(task.title, 90)}</small>}</span>}
      </button>
    ))}
  </>
}

function TaskLine({ task, now, geek, onShowEvents }: { task: Task; now: number; geek: boolean; onShowEvents: () => void }) {
  const { lang, t } = useI18n()
  const to = task.runs[task.runs.length - 1].end_ms
  return (
    <div className="flow-line" style={paint(task.color)} aria-live="polite">
      <strong><i />{task.tool}</strong>
      {task.title && <span className="flow-title truncate" title={singleLine(task.title, 300)}>{singleLine(task.title, 120)}</span>}
      <span>{dayClock(task.began_ms, now, undefined, lang)} → {task.live ? t.flow.now : dayClock(to, now, task.began_ms, lang)} · {t.flow.activeFor(roughly(task.active_ms / 1000, lang))}</span>
      {task.eta_s !== null && <span>{t.flow.etaLeft(roughly(task.eta_s, lang))}</span>}
      {task.calls > 0 && <span>{t.flow.calls(task.calls)}</span>}
      {task.subs.length > 0 && <span>{t.flow.subs(task.subs.length, peakOverlap(task.subs.flat()))}</span>}
      {task.calls > 0 && <span>{t.flow.compactions(task.compactions)}{geek && ` · ${t.flow.peak(formatTokens(task.peak_tokens))}`}</span>}
      {task.topic && <LedgerPair apiUsd={task.api_usd} subUsd={task.sub_usd} />}
      {task.topic && <span className="ml-auto inline-flex items-center gap-3">
        <HandoffButton sessionId={task.id} />
        <button type="button" onClick={onShowEvents}>{t.flow.viewEvents} <ArrowRight size={14} /></button>
      </span>}
    </div>
  )
}
