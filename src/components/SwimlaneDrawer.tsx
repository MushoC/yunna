import { memo, useEffect, useMemo, useState } from 'react'
import { Check, Terminal } from 'lucide-react'
import {
  buildProgressItems,
  formatFoldSummary,
  isMuseActivity,
} from '../lib/event-noise'
import {
  formatClock,
  formatDurationMs,
  formatRelativeTime,
  formatToolLabel,
  singleLine,
} from '../lib/format'
import { displayProject, useI18n } from '../lib/i18n'
import { hardwareThumbUrl, inferHardwareKind } from '../lib/industrial-assets'
import { buildLanes, buildTasks, CLOUD, type Task } from '../lib/project-flow'
import {
  yunnaApi,
  type BoardSummary,
  type BoardTopic,
  type EventFocus,
  type FleetSnapshot,
  type SessionTimeline,
  type TraceEventRow,
  type UiAssetPack,
} from '../lib/stream-client'
import { projectIndex } from '../lib/topic-filters'
import { HandoffButton } from './HandoffButton'
import { SlideDrawer } from './SlideDrawer'

interface SwimlaneDrawerProps {
  open: boolean
  board: BoardSummary | null
  fleet: FleetSnapshot | null
  sortedTopics: BoardTopic[]
  windowHours: number
  assetPack: UiAssetPack
  onChangeWindowHours: (h: number) => void
  onShowEvents: (focus: EventFocus) => void
  onClose: () => void
  onToast: (msg: string) => void
}

function formatTickClock(tsMs: number, windowHours: number): string {
  const d = new Date(tsMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  if (windowHours <= 24) return `${pad(d.getHours())}:${pad(d.getMinutes())}`
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}h`
}

export const SwimlaneDrawer = memo(function SwimlaneDrawer({
  open,
  board,
  fleet,
  sortedTopics,
  windowHours,
  assetPack,
  onChangeWindowHours,
  onShowEvents,
  onClose,
  onToast,
}: SwimlaneDrawerProps) {
  const { lang, t } = useI18n()
  const [viewMode, setViewMode] = useState<'swimlane' | 'list'>('swimlane')
  const [laneHours, setLaneHours] = useState<6 | 24 | 168>(6)
  const [timeline, setTimeline] = useState<SessionTimeline | null>(null)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [stepsCache, setStepsCache] = useState<Record<string, TraceEventRow[]>>({})
  const [stepsLoading, setStepsLoading] = useState(false)
  const [expandedFolds, setExpandedFolds] = useState<Record<string, boolean>>({})
  const [copied, setCopied] = useState(false)

  const nowMs = board?.generated_ms ?? Date.now()
  const effectiveHours = laneHours
  const spanMs = effectiveHours * 3_600_000
  const sinceMs = nowMs - spanMs

  // Fetch session timeline segments when drawer opens
  useEffect(() => {
    if (!open || !board) return
    const ids = sortedTopics
      .slice(0, 40)
      .flatMap(tp => tp.slices.map(s => s.session_id))
      .slice(0, 50)
    if (ids.length === 0) return
    let alive = true
    void yunnaApi.getTimeline(ids, effectiveHours <= 24 ? 10 * 60_000 : 30 * 60_000, false).then(
      res => { if (alive) setTimeline(res) },
      err => { void err },
    )
    return () => { alive = false }
  }, [open, board, sortedTopics, effectiveHours])

  const index = useMemo(
    () => projectIndex(board?.projects ?? [], board?.known_hosts ?? []),
    [board],
  )

  const devices = fleet?.devices ?? []
  const clouds = useMemo(() => {
    const pools = (fleet?.pools ?? []).map(p => ({
      id: p.id,
      label: p.id === 'colab' ? t.overview.colabName : t.overview.flowName,
      online: p.online,
      busy: (p.active_sessions ?? 0) > 0,
      jobs: p.jobs,
    }))
    return pools
  }, [fleet, t])

  const tasks = useMemo(() => {
    return buildTasks(sortedTopics, devices, clouds, timeline, {
      sinceMs,
      now: nowMs,
      gapMs: effectiveHours <= 24 ? 15 * 60_000 : 60 * 60_000,
      shows: () => true,
      lang,
    })
  }, [sortedTopics, devices, clouds, timeline, sinceMs, nowMs, effectiveHours, lang])

  const lanes = useMemo(() => buildLanes(tasks, devices, index), [tasks, devices, index])

  // Select first urgent/active task by default
  useEffect(() => {
    if (!open) return
    if (selectedTaskId && tasks.some(tk => tk.id === selectedTaskId)) return
    const first = tasks.find(tk => tk.error) ?? tasks.find(tk => tk.live) ?? tasks[0] ?? null
    setSelectedTaskId(first?.id ?? null)
  }, [open, tasks, selectedTaskId])

  const selectedTask: Task | null = useMemo(
    () => tasks.find(tk => tk.id === selectedTaskId) ?? tasks[0] ?? null,
    [tasks, selectedTaskId],
  )

  const selectedTopic: BoardTopic | null = useMemo(() => {
    if (!selectedTask?.topic) return null
    return sortedTopics.find(tp => tp.topic_id === selectedTask.topic) ?? null
  }, [selectedTask, sortedTopics])

  // Load human step trail for the selected swimlane task (and top 5 when in list view)
  useEffect(() => {
    if (!open) return
    const targetIds: string[] = []
    if (viewMode === 'swimlane' && selectedTask && !selectedTask.id.includes(':')) {
      targetIds.push(selectedTask.id)
    } else if (viewMode === 'list') {
      for (const tp of sortedTopics.slice(0, 6)) {
        const sid = tp.latest_session_id ?? tp.slices.at(-1)?.session_id
        if (sid) targetIds.push(sid)
      }
    }
    const missing = targetIds.filter(id => !(id in stepsCache))
    if (missing.length === 0) return

    let alive = true
    setStepsLoading(true)
    void Promise.all(
      missing.map(async (sid): Promise<readonly [string, TraceEventRow[]]> => {
        try {
          const res = await yunnaApi.getEvents({ session_id: sid, limit: 60 })
          return [sid, res.events.slice().sort((a, b) => a.ts_ms - b.ts_ms)]
        } catch (err) {
          void err
          return [sid, []]
        }
      }),
    ).then(pairs => {
      if (!alive) return
      setStepsCache(prev => {
        const next = { ...prev }
        for (const [id, rows] of pairs) next[id] = rows
        return next
      })
      setStepsLoading(false)
    })
    return () => { alive = false }
  }, [open, viewMode, selectedTask, sortedTopics, stepsCache])

  const selectedSteps = useMemo(() => {
    if (!selectedTask) return []
    const rows = stepsCache[selectedTask.id] ?? []
    return buildProgressItems(rows, lang, t)
  }, [selectedTask, stepsCache, lang, t])

  const ticks = useMemo(() => {
    return [0, 0.25, 0.5, 0.75, 1].map(frac => ({
      pct: frac * 100,
      label: frac === 1 ? t.flow.now : formatTickClock(sinceMs + frac * spanMs, effectiveHours),
    }))
  }, [sinceMs, spanMs, effectiveHours, t])

  const positionOf = (task: Task): { leftPct: number; widthPct: number } => {
    const start = task.runs[0]?.start_ms ?? task.began_ms
    const end = task.runs.at(-1)?.end_ms ?? nowMs
    const rawLeft = ((Math.max(sinceMs, start) - sinceMs) / Math.max(1, spanMs)) * 100
    const rawRight = ((Math.min(nowMs, end) - sinceMs) / Math.max(1, spanMs)) * 100
    const minW = 28
    const width = Math.max(minW, Math.min(100, rawRight - rawLeft))
    const left = Math.max(0, Math.min(100 - width, rawLeft))
    return { leftPct: left, widthPct: width }
  }

  const copyResume = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd)
      setCopied(true)
      onToast(t.common.copied)
      window.setTimeout(() => setCopied(false), 1600)
    } catch (err) {
      void err
      onToast(t.fleet.prompt.copyManual)
    }
  }

  const headerControls = (
    <div className="flex flex-wrap items-center gap-2">
      <div className="ind-filters">
        <button type="button" className="ind-chip" aria-pressed={viewMode === 'swimlane'} onClick={() => setViewMode('swimlane')}>
          {t.overview.laneViewSwimlane}
        </button>
        <button type="button" className="ind-chip" aria-pressed={viewMode === 'list'} onClick={() => setViewMode('list')}>
          {t.overview.laneViewList}
        </button>
      </div>
      <div className="ind-filters">
        <button type="button" className="ind-chip" aria-pressed={laneHours === 6} onClick={() => setLaneHours(6)}>
          6h
        </button>
        <button
          type="button"
          className="ind-chip"
          aria-pressed={laneHours === 24}
          onClick={() => { setLaneHours(24); if (windowHours < 24) onChangeWindowHours(24) }}
        >
          {t.board.last24h}
        </button>
        <button
          type="button"
          className="ind-chip"
          aria-pressed={laneHours === 168}
          onClick={() => { setLaneHours(168); if (windowHours < 168) onChangeWindowHours(168) }}
        >
          {t.board.last7d}
        </button>
      </div>
    </div>
  )

  return (
    <SlideDrawer
      open={open}
      title={t.overview.timelineDrawerTitle}
      size="xl"
      headerExtra={headerControls}
      onClose={onClose}
    >
      {viewMode === 'swimlane' ? (
        <>
          {/* Time-Scaled Multi-Machine Horizontal Swimlanes */}
          <div className="lane-board">
            <div className="lane-axis">
              <span>{t.overview.machinesTitle}</span>
              <div className="lane-ticks">
                {ticks.map(tk => (
                  <span key={tk.pct} className="lane-tick" style={{ left: `${tk.pct}%` }}>{tk.label}</span>
                ))}
              </div>
            </div>

            {lanes.map(lane => {
              const allLaneTasks = lane.rows.flatMap(r => r.tasks)
              const dev = lane.device
              const kind = dev ? inferHardwareKind(dev) : null
              const tone = !dev ? 'dim' : !dev.online ? 'dim' : dev.state === 'releasing' ? 'sig' : dev.state === 'busy' ? 'warn' : 'ok'
              return (
                <div key={lane.id} className="lane-group">
                  <div className="lane-gutter">
                    {dev && kind && assetPack !== 'vector' && (
                      <span className="lane-gutter-icon">
                        <img src={hardwareThumbUrl(assetPack, kind)} alt={lane.label} width={22} height={22} />
                      </span>
                    )}
                    <div className="lane-gutter-meta">
                      <div className="flex items-center gap-1.5">
                        <i className="ind-lamp" data-tone={tone} />
                        <span className="lane-gutter-name">{lane.label === CLOUD ? t.flow.cloud : lane.label}</span>
                      </div>
                      <span className="lane-gutter-sub">
                        {dev?.gpu ? t.overview.vramFreeOf(dev.gpu.free_gb, dev.gpu.total_gb)
                          : dev?.ram_free_gb != null ? t.overview.freeValue(dev.ram_free_gb)
                          : `${allLaneTasks.length}`}
                      </span>
                    </div>
                  </div>

                  <div className="lane-track">
                    {allLaneTasks.length === 0 ? (
                      <div className="lane-empty">{t.overview.laneEmptyHost}</div>
                    ) : (
                      allLaneTasks.slice(0, 6).map(task => {
                        const pos = positionOf(task)
                        const isSel = selectedTask?.id === task.id
                        const isMuse = isMuseActivity([task.checkout, task.title])
                        const titleLabel = singleLine(task.title, 48) || displayProject(task.checkout, lang, true)
                        return (
                          <div key={task.id} className="lane-row-slot">
                            <button
                              type="button"
                              className="lane-pill"
                              aria-selected={isSel}
                              data-error={task.error ? 'true' : undefined}
                              style={{ left: `${pos.leftPct}%`, width: `${pos.widthPct}%` }}
                              onClick={() => setSelectedTaskId(task.id)}
                              title={`${task.tool} · ${titleLabel}`}
                            >
                              <i className="ind-lamp" data-tone={task.error ? 'err' : task.live ? 'ok' : isMuse ? 'warn' : 'dim'} />
                              <span className="lane-pill-agent">{task.tool}</span>
                              {isMuse && <span className="ind-badge" data-tone="muse">Muse</span>}
                              <span className="lane-pill-title">{titleLabel}</span>
                            </button>
                          </div>
                        )
                      })
                    )}
                  </div>
                </div>
              )
            })}
          </div>

          {/* Inline Docked "每一步在干什么" Inspector for the Clicked Swimlane Task */}
          <section className="lane-inspector">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="ind-sec-title">{t.overview.laneStepInspector}</span>
                {selectedTask && (
                  <>
                    <span className="ind-badge">{selectedTask.tool}</span>
                    {isMuseActivity([selectedTask.checkout, selectedTask.title]) && (
                      <span className="ind-badge" data-tone="muse">Muse</span>
                    )}
                    <strong className="truncate text-13 font-semibold">
                      {singleLine(selectedTask.title, 90) || displayProject(selectedTask.checkout, lang, true)}
                    </strong>
                  </>
                )}
              </div>
              {selectedTask && (
                <div className="flex flex-wrap items-center gap-2">
                  {selectedTopic?.teleport_cmd && (
                    <button
                      type="button"
                      className="ind-btn"
                      onClick={() => void copyResume(selectedTopic.teleport_cmd ?? '')}
                    >
                      {copied ? <Check size={12} /> : <Terminal size={12} />}
                      <span>{copied ? t.common.copied : t.overview.copyResumeCmd}</span>
                    </button>
                  )}
                  {!selectedTask.id.includes(':') && <HandoffButton sessionId={selectedTask.id} />}
                  {!selectedTask.id.includes(':') && (
                    <button
                      type="button"
                      className="ind-btn ind-btn-sig"
                      onClick={() => {
                        onClose()
                        onShowEvents({ session_id: selectedTask.id, title: selectedTask.title, until_ms: null })
                      }}
                    >
                      {t.overview.openInEvents}
                    </button>
                  )}
                </div>
              )}
            </div>

            {!selectedTask ? (
              <div className="ind-mono text-12 text-muted-foreground">{t.overview.laneSelectHint}</div>
            ) : stepsLoading && selectedSteps.length === 0 ? (
              <div className="ind-mono text-12 text-muted-foreground">{t.overview.loadingSteps}</div>
            ) : selectedSteps.length === 0 ? (
              <div className="step-item">
                <div className="step-top">
                  <span>{selectedTask.host}</span>
                  <span>{formatClock(selectedTask.began_ms)} · {formatDurationMs(selectedTask.active_ms)}</span>
                </div>
                <div className="step-detail">{selectedTask.title || displayProject(selectedTask.checkout, lang, true)}</div>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {selectedSteps.map(item => {
                  if (item.type === 'fold') {
                    const foldOpen = Boolean(expandedFolds[item.id])
                    const summary = formatFoldSummary(item, t)
                    return (
                      <div key={item.id}>
                        <button
                          type="button"
                          className="fold-bar"
                          aria-expanded={foldOpen}
                          onClick={() => setExpandedFolds(prev => ({ ...prev, [item.id]: !prev[item.id] }))}
                        >
                          <span>{foldOpen ? '▾' : '▸'} {t.events.fold.bar(item.events.length, summary)}</span>
                          {item.totalDurationMs > 0 && <span>{formatDurationMs(item.totalDurationMs)}</span>}
                        </button>
                        {foldOpen && (
                          <div className="fold-raw">
                            {item.events.map(ev => (
                              <div key={ev.event_id}>
                                {formatClock(ev.ts_ms)} · {ev.kind} · {singleLine(ev.summary_text || ev.model || '—', 120)}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  }
                  return (
                    <div key={item.id} className="step-item" data-tone={item.sem.tone}>
                      <div className="step-top">
                        <span>{item.sem.label}{item.modelSwitchedFrom ? ` · ${item.modelSwitchedFrom} → ${item.event.model}` : ''}</span>
                        <span>
                          {formatClock(item.event.ts_ms)}
                          {item.event.duration_ms ? ` · ${formatDurationMs(item.event.duration_ms)}` : ''}
                        </span>
                      </div>
                      <div className="step-detail">{item.detail}</div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        </>
      ) : (
        /* Step List Mode (Task Title + Key Human Step Capsules) */
        <div className="flex flex-col gap-3">
          {sortedTopics.slice(0, 8).map(topic => {
            const sid = topic.latest_session_id ?? topic.slices.at(-1)?.session_id ?? topic.topic_id
            const agent = formatToolLabel(topic.tools[0], lang)
            const isMuse = isMuseActivity([topic.project_id, topic.cwd, topic.title])
            const items = buildProgressItems(stepsCache[sid] ?? [], lang, t)
            return (
              <div key={topic.topic_id} className="ind-panel flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="ind-badge">{agent}</span>
                  {isMuse && <span className="ind-badge" data-tone="muse">Muse</span>}
                  <strong className="min-w-0 flex-1 truncate text-13 font-semibold">
                    {singleLine(topic.title, 84) || t.common.sessionSuffix(agent)}
                  </strong>
                  <span className="ind-mono text-11 text-muted-foreground">
                    {topic.hosts.join('/')} · {formatRelativeTime(topic.last_event_ms, lang)}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {items.length > 0 ? (
                    items.slice(0, 8).map(item => (
                      item.type === 'fold' ? (
                        <span key={item.id} className="ind-badge">+{item.events.length}</span>
                      ) : (
                        <span key={item.id} className="ind-badge" data-tone={item.sem.tone === 'error' ? 'err' : undefined}>
                          {item.sem.label}：{singleLine(item.detail, 30)}
                        </span>
                      )
                    ))
                  ) : (
                    <span className="ind-badge">{t.liveness.states[topic.causal_state ?? 'idle']}</span>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </SlideDrawer>
  )
})
