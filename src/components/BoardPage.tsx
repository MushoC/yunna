import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Activity, ArrowUpRight, ChevronDown, ChevronRight, Earth, FolderGit2, Laptop, Link2, RefreshCw, Unlink } from 'lucide-react'
import {
  formatClock,
  formatPercent,
  formatRelativeTime,
  formatStepKind,
  formatTokens,
  formatToolLabel,
  formatUsd,
  routeColorVar,
  singleLine,
} from '../lib/format'
import { displayProject, useI18n, type Locale, type Messages } from '../lib/i18n'
import { yunnaApi, type BoardSummary, type BoardTopic, type FleetProject, type FleetSnapshot, type TopicCandidate, type TopicSlice, type TraceEventRow, type Workload } from '../lib/stream-client'
import { HandoffButton } from './HandoffButton'
import { FleetPanel } from './FleetPanel'
import { SubscriptionQuotaCard } from './SubscriptionQuotaCard'
import { CacheBustBadge, CausalLamp, LedgerRetentionBar, TeleportButton } from './LivenessControls'
import { filterTopics, projectIndex, resolveScope, UNASSIGNED, type Scope } from '../lib/topic-filters'
import { TopicFilters } from './TopicFilters'
import { ProjectFlow, type EventFocus } from './ProjectFlow'
import { LedgerPair, VendorBadge } from './VendorMark'

// Codex does not name its sessions
const titleOf = (title: string, app: string | undefined, max: number, lang: Locale, t: Messages) =>
  singleLine(title, max) || t.common.sessionSuffix(formatToolLabel(app, lang))

interface BoardPageProps {
  shown: boolean
  board: BoardSummary | null
  fleetRevision: number
  quotaRevision: number
  loading: boolean
  error: string | null
  windowHours: number
  onChangeWindowHours: (hours: number) => void
  onRefresh: () => void
  liveEvents: TraceEventRow[]
  liveConnected: boolean
  onShowEvents: (focus?: EventFocus) => void
  geek: boolean
  onGeek: (on: boolean) => void
  waterRipple: boolean
  onWaterRipple: (on: boolean) => void
}

const FLEET_REFRESH_MS = 60_000

function TopicLedger({ item }: { item: BoardTopic | TopicSlice }) {
  const tokens = (item.tokens_in ?? 0) + (item.tokens_cache_rd ?? 0) + (item.tokens_cache_wr ?? 0) + (item.tokens_out ?? 0)
  return <LedgerPair apiUsd={item.api_cost_usd} subUsd={item.sub_cost_usd} tokens={tokens} />
}

function MiniTopicWave({ topic }: { topic: BoardTopic }) {
  const minMs = topic.first_event_ms || 0
  const maxMs = Math.max(topic.last_event_ms || minMs + 1, minMs + 1)
  const span = Math.max(maxMs - minMs, 1)
  return (
    <span className="relative mt-1.5 block h-2 w-full overflow-hidden rounded-sm bg-secondary/70">
      {topic.slices.map((s, i) => {
        const left = Math.max(0, Math.min(94, ((s.first_event_ms - minMs) / span) * 100))
        const end = Math.max(left + 6, Math.min(100, ((Math.max(s.last_event_ms, s.first_event_ms + 1) - minMs) / span) * 100))
        return (
          <span
            key={`${s.session_id}-${i}`}
            className="absolute inset-y-0 rounded-sm opacity-90"
            style={{
              left: `${left}%`,
              width: `${Math.max(6, end - left)}%`,
              backgroundColor: routeColorVar(s.source_app),
            }}
          />
        )
      })}
    </span>
  )
}

// While it waits behind the event stream it takes no new data and asks for nothing
export const BoardPage = memo(function BoardPage({
  shown, board, fleetRevision, quotaRevision,
  loading,
  error,
  windowHours,
  onChangeWindowHours,
  onRefresh,
  liveEvents,
  liveConnected,
  onShowEvents,
  geek,
  onGeek,
  waterRipple,
  onWaterRipple,
}: BoardPageProps) {
  const { lang, t } = useI18n()
  const [fleet, setFleet] = useState<FleetSnapshot | null>(null)
  const [workload, setWorkload] = useState<Workload>('blender_3d')
  const [project, setProject] = useState<string | null>(null)
  const [fleetLoading, setFleetLoading] = useState(true)
  const [fleetFailed, setFleetFailed] = useState(false)
  const [history, setHistory] = useState<TraceEventRow[]>([])
  const [historyFailed, setHistoryFailed] = useState(false)
  const request = useRef(0)
  const loadFleet = async (job: Workload, refresh = false, quiet = false) => {
    const id = ++request.current
    if (!quiet) {
      setFleetLoading(true)
      setFleetFailed(false)
    }
    try {
      const result = await yunnaApi.getFleet(job, refresh, project, lang)
      if (request.current === id) {
        setFleet(result)
        setFleetFailed(false)
      }
    } catch {
      if (request.current === id) setFleetFailed(true)
    } finally {
      if (request.current === id) setFleetLoading(false)
    }
  }
  useEffect(() => {
    if (!shown) return
    void loadFleet(workload)
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadFleet(workload, false, true)
    }, FLEET_REFRESH_MS)
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void loadFleet(workload, false, true)
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
      request.current++
    }
  }, [fleetRevision, workload, project, shown, lang])
  useEffect(() => {
    void yunnaApi.getEvents({ limit: 2 }).then(res => setHistory(res.events), () => setHistoryFailed(true))
  }, [])
  const latest = [...new Map([...history, ...liveEvents.slice(0, 2)].map(ev => [ev.event_id, ev])).values()]
    .sort((a, b) => b.ts_ms - a.ts_ms).slice(0, 2)
  const maxWave = useMemo(() => {
    if (!board?.waveform?.length) return 1
    return Math.max(1, ...board.waveform.map(b => b.total))
  }, [board])

  return (
    <div className="board-page space-y-4">
      <div className="board-header">
        <span className="board-header-art" aria-hidden="true" />
        <h1 className="text-20 font-semibold tracking-tight text-foreground">{t.board.title}</h1>
        <LedgerPair apiUsd={board?.totals.api_cost_usd} subUsd={board?.totals.sub_cost_usd} tokens={board?.totals.total_tokens} />
        <div className="board-header-actions flex items-center gap-2">
          <div className="inline-flex rounded-md border border-border bg-card/85 p-0.5 text-12 backdrop-blur-sm">
            {[
              { h: 24, label: t.board.last24h },
              { h: 168, label: t.board.last7d },
            ].map(opt => (
              <button
                key={opt.h}
                onClick={() => onChangeWindowHours(opt.h)}
                className={`rounded px-2.5 py-1 transition-colors ${
                  windowHours === opt.h
                    ? 'bg-secondary font-medium text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <button
            onClick={() => { onRefresh(); void loadFleet(workload, true) }}
            disabled={loading || fleetLoading}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card/85 px-3 py-1.5 text-12 font-medium text-foreground backdrop-blur-sm hover:bg-secondary disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading || fleetLoading ? 'animate-spin' : ''}`} />
            <span>{t.common.refresh}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-13 text-destructive">
          {t.board.loadError(error)}
        </div>
      )}

      <SubscriptionQuotaCard shown={shown} revision={quotaRevision} />

      <FleetPanel fleet={fleet} workload={workload} onChange={setWorkload}
        loading={fleetLoading} failed={fleetFailed} projectName={project} />

      <LedgerRetentionBar variant="compact" onCompacted={onRefresh} />

      <div className="board-pulse">
        <div className="min-w-0">
          <div className="flex items-center justify-between gap-2 text-11 text-muted-foreground">
            <h2 className="text-13 font-semibold text-foreground">{t.board.waveTitle}</h2>
            <span>{t.board.hit} {formatPercent(board?.totals.cache_hit_rate)}
              {board?.totals.net_savings_usd != null && (
                <span className="ml-2 text-ok">{t.board.saved} {formatUsd(board.totals.net_savings_usd)}</span>
              )}
            </span>
          </div>
          <div className="mt-3 flex h-10 items-end gap-0.5">
            {(board?.waveform ?? []).map(bucket => {
              const entries = Object.entries(bucket.by_tool)
              const totalPct = Math.max(bucket.total > 0 ? 12 : 4, (bucket.total / maxWave) * 100)
              return (
                <div
                  key={bucket.index}
                  title={`${new Date(bucket.start_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${t.board.waveEvents(bucket.total)}`}
                  className="flex flex-1 flex-col justify-end overflow-hidden rounded-t-sm bg-secondary/40"
                  style={{ height: '100%' }}
                >
                  <div className="flex w-full flex-col justify-end" style={{ height: `${totalPct}%` }}>
                    {entries.length === 0 ? (
                      <div className="h-full w-full bg-border/40" />
                    ) : (
                      entries.map(([tool, cnt]) => (
                        <div
                          key={tool}
                          style={{
                            height: `${(cnt / bucket.total) * 100}%`,
                            backgroundColor: routeColorVar(tool),
                          }}
                        />
                      ))
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
        <section className="min-w-0">
          <button className="flex min-h-7 w-full items-center gap-2 py-1 text-13 font-semibold hover:text-primary" onClick={() => onShowEvents()}>
            <Activity size={15} className={liveConnected ? 'text-ok' : 'text-muted-foreground'} />
            {t.board.liveStream}
            <ArrowUpRight size={15} className="ml-auto" />
          </button>
          <div className="mt-2 space-y-1 text-12">
            {!latest.length && <span className="text-muted-foreground">{historyFailed ? t.board.historyFailed : t.board.noEvents}</span>}
            {latest.map(ev => {
              const headline = singleLine(
                ev.session_title
                  ? `${ev.session_title} · ${ev.summary_text || ev.model || formatStepKind(ev.kind, lang)}`
                  : (ev.summary_text || ev.model || formatStepKind(ev.kind, lang)),
                160,
              )
              return (
                <div key={ev.event_id} className="pulse-event flex min-w-0 items-center gap-2">
                  <time className="shrink-0 whitespace-nowrap font-mono text-11 tabular-nums text-muted-foreground">{formatClock(ev.ts_ms)}</time>
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: routeColorVar(ev.source_app) }} />
                  <span className="min-w-0 max-w-[25%] shrink-0 truncate text-muted-foreground">{singleLine(ev.origin_host || formatToolLabel(ev.source_app, lang), 48)}</span>
                  <span className="min-w-0 truncate" title={headline}>{headline}</span>
                </div>
              )
            })}
          </div>
        </section>
      </div>

      <TopicHistory board={board} onRefresh={onRefresh} fleet={fleet} onProject={setProject}
        geek={geek} onGeek={onGeek} waterRipple={waterRipple} onWaterRipple={onWaterRipple}
        onShowEvents={onShowEvents} pulseKey={liveEvents[0]?.event_id ?? null} />
    </div>
  )
}, (before, after) => !before.shown && !after.shown)

function ProjectBadges({ info }: { info?: FleetProject }) {
  if (!info?.code_port && !info?.domains.length) return null
  return <span className="project-badges">
    {info.code_port && <span className="project-port">{{ github:'GitHub', gitee:'Gitee', gitcode:'GitCode', gitlab:'GitLab', cnb:'CNB' }[info.code_port]}</span>}
    {info.domains.length > 0 && <span className="project-domain" title={info.domains.join(' · ')}>
      <Earth size={11} /><span className="truncate">{info.domains[0]}</span>
      {info.domains.length > 1 && '+' + (info.domains.length - 1)}
    </span>}
  </span>
}

const TopicHistory = memo(function TopicHistory({
  board, onRefresh, fleet, onProject, geek, onGeek, waterRipple, onWaterRipple, onShowEvents, pulseKey,
}: Pick<BoardPageProps, 'board' | 'onRefresh' | 'geek' | 'onGeek' | 'waterRipple' | 'onWaterRipple' | 'onShowEvents'> & {
  fleet: FleetSnapshot | null; onProject: (name: string | null) => void; pulseKey: string | null
}) {
  const { lang, t } = useI18n()
  const projects = fleet?.projects
  const lookup = useMemo(() => new Map(projects?.map(p => [p.project_id.toLowerCase(),p])), [projects])
  const info = (id: string | null) => lookup.get(id?.replace(/-wt(?:-.*)?$/i,'').toLowerCase() ?? '')
  // A project may have compute jobs before it has a conversation
  const index = useMemo(() => {
    const jobs = [...(fleet?.devices ?? []), ...(fleet?.pools ?? []), ...(fleet?.services ?? [])].flatMap(node => node.jobs ?? [])
    return projectIndex([...(board?.projects ?? []), ...jobs.filter(job => job.project_id).map(job => ({ project_id: job.project_id, hosts: [], active_count: 0 }))],
      board?.known_hosts ?? [])
  }, [board, fleet])
  const [scope, setScope] = useState<Scope>({ project: null, host: null })
  const current = useMemo(() => resolveScope(index, scope), [index, scope])
  useEffect(() => {
    if (scope.project !== current.project || scope.host !== current.host) setScope(current)
  }, [scope, current])
  const pickScope = useCallback((next: Scope) => setScope(resolveScope(index, next)), [index])
  const [search, setSearch] = useState('')
  const [selectedTopicId, setSelectedTopicId] = useState<string | null>(null)
  const [showSingletons, setShowSingletons] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [candidatesBySession, setCandidatesBySession] = useState<Record<string, TopicCandidate[]>>({})
  const [busySession, setBusySession] = useState<string | null>(null)

  const filteredTopics = useMemo(() => filterTopics(board?.topics ?? [], index, current, search),
    [board, index, current, search])

  // Split multi-slice / active / cross-tool topics (grouped by project) from single-shot sessions
  const { groupedMain, singletons } = useMemo(() => {
    const main: BoardTopic[] = []
    const ones: BoardTopic[] = []
    for (const t of filteredTopics) {
      if (t.session_count > 1 || t.state === 'active' || t.cross_device || t.cross_tool) {
        main.push(t)
      } else {
        ones.push(t)
      }
    }
    // If there are very few main topics, promote singletons so the list isn't empty
    const effectiveMain = main.length >= 3 ? main : [...main, ...ones.slice(0, 12)]
    const effectiveOnes = main.length >= 3 ? ones : ones.slice(12)

    const map = new Map<string, BoardTopic[]>()
    for (const topic of effectiveMain) {
      const proj = topic.project_id || UNASSIGNED
      const arr = map.get(proj) ?? []
      arr.push(topic)
      map.set(proj, arr)
    }
    const groups = [...map.entries()].sort((a, b) => {
      if (a[0] === UNASSIGNED) return 1
      if (b[0] === UNASSIGNED) return -1
      return (b[1][0]?.last_event_ms ?? 0) - (a[1][0]?.last_event_ms ?? 0)
    })
    return { groupedMain: groups, singletons: effectiveOnes }
  }, [filteredTopics])

  // Keep a valid topic selected at all times
  const selectedTopic = useMemo(() => {
    if (!filteredTopics.length) return null
    if (selectedTopicId) {
      const hit = filteredTopics.find(t => t.topic_id === selectedTopicId)
      if (hit) return hit
    }
    return groupedMain[0]?.[1]?.[0] ?? filteredTopics[0] ?? null
  }, [filteredTopics, selectedTopicId, groupedMain])

  useEffect(() => {
    if (selectedTopic && selectedTopic.topic_id !== selectedTopicId) {
      setSelectedTopicId(selectedTopic.topic_id)
    }
  }, [selectedTopic, selectedTopicId])

  const activeProject = selectedTopic?.project_id ?? null
  const name = info(activeProject)?.project_id ?? activeProject
  useEffect(() => {
    onProject(name && !/[\\/]/.test(name) ? name : null)
  }, [name, onProject])

  const loadCandidates = async (sessionId: string) => {
    setBusySession(sessionId)
    try {
      const res = await yunnaApi.getTopicCandidates(sessionId)
      setCandidatesBySession(prev => ({ ...prev, [sessionId]: res.candidates }))
    } finally {
      setBusySession(null)
    }
  }

  const linkTopic = async (sessionId: string, parentId: string | null) => {
    setBusySession(sessionId)
    try {
      await yunnaApi.linkSessionTopic(sessionId, parentId)
      onRefresh()
    } finally {
      setBusySession(null)
    }
  }

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-baseline gap-3 pt-1">
        <h2 className="text-14 font-semibold">{t.board.topicsTitle}</h2>
        {(board?.totals.cross_device_topics ?? 0) > 0 && <span className="text-12 text-muted-foreground">{t.board.crossDeviceCount(board?.totals.cross_device_topics ?? 0)}</span>}
      </div>
      <TopicFilters index={index} scope={current} onScope={pickScope} search={search} onSearch={setSearch} />
      {board && <ProjectFlow board={board} topics={filteredTopics} search={search} fleet={fleet} index={index} scope={current} onScope={pickScope}
        geek={geek} onGeek={onGeek} waterRipple={waterRipple} onWaterRipple={onWaterRipple}
        onTopic={setSelectedTopicId} onShowEvents={onShowEvents} pulseKey={pulseKey} />}

      {/* A7 Master-Detail Dual-Pane Workspace */}
      {filteredTopics.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-card/50 px-6 py-12 text-center text-13 text-muted-foreground">
          {t.board.noTopics}
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(310px,34%)_minmax(0,1fr)]">
          {/* Left Pane: Project-Grouped Topic List */}
          <div className="min-w-0 space-y-3 lg:max-h-[calc(100vh-220px)] lg:overflow-y-auto lg:pr-1">
            {groupedMain.map(([projName, topics]) => {
              const collapsed = Boolean(collapsedGroups[projName])
              const projLabel = displayProject(projName, lang)
              return (
                <section key={projName} className="space-y-1">
                  <button
                    type="button"
                    onClick={() => setCollapsedGroups(prev => ({ ...prev, [projName]: !prev[projName] }))}
                    className="flex w-full items-center justify-between px-1.5 py-1 text-11 font-medium text-muted-foreground hover:text-foreground"
                  >
                    <span className="project-heading">
                      {collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                      <FolderGit2 className="h-3.5 w-3.5" />
                      <span className="truncate" title={projLabel}>{projLabel}</span>
                      <ProjectBadges info={info(projName)} />
                    </span>
                    <span className="font-mono">{topics.length}</span>
                  </button>

                  {!collapsed && (
                    <div className="space-y-1">
                      {topics.map(topic => {
                        const isSelected = selectedTopic?.topic_id === topic.topic_id
                        return (
                          <button
                            key={topic.topic_id}
                            type="button"
                            onClick={() => setSelectedTopicId(topic.topic_id)}
                            className={`w-full rounded-lg border px-3 py-2.5 text-left transition-colors ${
                              isSelected
                                ? 'border-primary bg-secondary/80'
                                : 'border-border bg-card hover:bg-secondary/40'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <span className="inline-flex min-w-0 items-center gap-2">
                                <CausalLamp state={topic.causal_state} phi={topic.freshness_phi} />
                                <span className="min-w-0 truncate text-13 font-medium text-foreground">
                                  {titleOf(topic.title, topic.tools[0], 64, lang, t)}
                                </span>
                              </span>
                              <span className="shrink-0 font-mono text-10 text-muted-foreground">
                                {formatRelativeTime(topic.last_event_ms, lang)}
                              </span>
                            </div>

                            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-11 text-muted-foreground">
                              <span className="inline-flex items-center gap-1">
                                {topic.tools.map(tl => (
                                  <span
                                    key={tl}
                                    title={formatToolLabel(tl, lang)}
                                    className="inline-block h-2 w-2 rounded-[2px]"
                                    style={{ backgroundColor: routeColorVar(tl) }}
                                  />
                                ))}
                              </span>
                              <span>{t.board.segments(topic.session_count)}</span>
                              {topic.cross_device && <span className="text-info">· {t.board.crossDevice}</span>}
                              {topic.cross_tool && <span className="text-primary">· {t.board.multiTool}</span>}
                              <CacheBustBadge bust={topic.cache_bust} />
                              <span className="ml-auto font-mono">{formatPercent(topic.cache_hit_rate)}</span>
                            </div>

                            <div className="mt-2"><TopicLedger item={topic} /></div>
                            <MiniTopicWave topic={topic} />
                          </button>
                        )
                      })}
                    </div>
                  )}
                </section>
              )
            })}

            {/* Folded Single-Shot Sessions */}
            {singletons.length > 0 && (
              <section className="border-t border-border pt-2">
                <button
                  type="button"
                  onClick={() => setShowSingletons(s => !s)}
                  className="flex w-full items-center justify-between px-1.5 py-1 text-11 text-muted-foreground hover:text-foreground"
                >
                  <span className="inline-flex items-center gap-1.5">
                    {showSingletons ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    <span>{t.board.singletons}</span>
                  </span>
                  <span className="font-mono">{singletons.length}</span>
                </button>
                {showSingletons && (
                  <div className="mt-1 space-y-1">
                    {singletons.map(topic => {
                      const isSelected = selectedTopic?.topic_id === topic.topic_id
                      return (
                        <button
                          key={topic.topic_id}
                          type="button"
                          onClick={() => setSelectedTopicId(topic.topic_id)}
                          className={`flex w-full items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left text-12 transition-colors ${
                            isSelected
                              ? 'border-primary bg-secondary/80'
                              : 'border-border/70 bg-card/70 hover:bg-secondary/40'
                          }`}
                        >
                          <span className="inline-flex min-w-0 items-center gap-1.5">
                            <span
                              className="h-2 w-2 shrink-0 rounded-full"
                              style={{ backgroundColor: routeColorVar(topic.tools[0]) }}
                            />
                            <span className="truncate text-foreground">{titleOf(topic.title, topic.tools[0], 44, lang, t)}</span>
                          </span>
                          <span className="shrink-0 font-mono text-10 text-muted-foreground">
                            {displayProject(topic.project_id, lang, true)}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </section>
            )}
          </div>

          {/* Right Pane: Sticky Detail Workspace */}
          {selectedTopic && (
            <div className="min-w-0 space-y-4 rounded-xl border border-border bg-card p-3.5 sm:p-5 lg:sticky lg:top-4">
              {/* Topic Header */}
              <div className="space-y-2">
                <div className="topic-heading flex min-w-0 flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-[1_1_240px]">
                    <div className="flex min-w-0 flex-wrap items-center gap-2 text-11 text-muted-foreground">
                      <CausalLamp state={selectedTopic.causal_state} phi={selectedTopic.freshness_phi} showLabel />
                      <span className="inline-flex items-center gap-1 rounded bg-secondary px-2 py-0.5 font-medium text-foreground">
                        <FolderGit2 className="h-3 w-3" /> {displayProject(selectedTopic.project_id, lang)}
                      </span>
                      <ProjectBadges info={info(selectedTopic.project_id)} />
                      <span className="inline-flex min-w-0 max-w-full items-center gap-1">
                        <Laptop className="h-3 w-3 shrink-0" /> <span className="truncate">{singleLine(selectedTopic.hosts.join(' / '), 90)}</span>
                      </span>
                      {selectedTopic.cross_device && (
                        <span className="rounded bg-info/15 px-2 py-0.5 font-medium text-info">{t.board.crossDevice}</span>
                      )}
                      {selectedTopic.cross_tool && (
                        <span className="rounded bg-primary/15 px-2 py-0.5 font-medium text-primary">{t.board.multiToolRelay}</span>
                      )}
                      <CacheBustBadge bust={selectedTopic.cache_bust} />
                    </div>
                    <h2 className="topic-title mt-2 min-w-0 text-14 font-semibold leading-snug text-foreground">
                      {titleOf(selectedTopic.title, selectedTopic.tools[0], 240, lang, t)}
                    </h2>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <TeleportButton cmd={selectedTopic.teleport_cmd} />
                    {selectedTopic.tools.map(tl => (
                      <VendorBadge key={tl} sourceApp={tl} />
                    ))}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <TopicLedger item={selectedTopic} />
                  <div className="flex items-center gap-3 font-mono text-11 text-muted-foreground">
                    <span>
                      {t.board.totalIn} {formatTokens(selectedTopic.tokens_in + selectedTopic.tokens_cache_rd + selectedTopic.tokens_cache_wr)}
                    </span>
                    <span>{t.board.out} {formatTokens(selectedTopic.tokens_out)}</span>
                    <span className="font-medium text-foreground">
                      {t.board.cacheHit} {formatPercent(selectedTopic.cache_hit_rate)}
                    </span>
                  </div>
                </div>
              </div>

              {/* Chronological Slices & Topic Merging */}
              <div className="space-y-2 border-t border-border pt-4">
                <div className="flex items-center justify-between text-12 font-medium text-foreground">
                  <span>{t.board.slicesTitle(selectedTopic.slices.length)}</span>
                </div>

                <div className="max-h-72 divide-y divide-border/60 overflow-y-auto pr-1">
                  {selectedTopic.slices.map((slice, idx) => {
                    const cands = candidatesBySession[slice.session_id]
                    return (
                      <div key={`${slice.session_id}-${idx}`} className="py-2.5 text-12 first:pt-1 last:pb-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <CausalLamp state={slice.causal_state} phi={slice.freshness_phi} />
                            <span className="font-mono text-11 text-muted-foreground">#{idx + 1}</span>
                            <VendorBadge sourceApp={slice.source_app} compact />
                            <span className="font-mono text-11 text-muted-foreground">{slice.origin_host}</span>
                            <span className="font-mono text-11 text-muted-foreground">
                              {formatClock(slice.first_event_ms)}–{formatClock(slice.last_event_ms)}
                            </span>
                            <CacheBustBadge bust={slice.cache_bust} />
                          </div>

                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-11 text-muted-foreground">
                              {t.board.hit} {formatPercent(slice.cache_hit_rate)}
                            </span>
                            <TeleportButton cmd={slice.teleport_cmd} compact />
                            <HandoffButton sessionId={slice.session_id} />
                            {slice.manually_linked ? (
                              <button
                                onClick={() => linkTopic(slice.session_id, null)}
                                disabled={busySession === slice.session_id}
                                className="inline-flex min-h-6 items-center gap-1 rounded border border-border px-2 py-1 text-11 text-muted-foreground hover:text-foreground"
                              >
                                <Unlink className="h-3 w-3" /> {t.board.unlink}
                              </button>
                            ) : (
                              <button
                                onClick={() => loadCandidates(slice.session_id)}
                                disabled={busySession === slice.session_id}
                                className="inline-flex min-h-6 items-center gap-1 rounded border border-border px-2 py-1 text-11 text-muted-foreground hover:text-foreground"
                              >
                                <Link2 className="h-3 w-3" /> {t.board.findLink}
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                          <span className="truncate text-12 text-foreground">{titleOf(slice.title, slice.source_app, 80, lang, t)}</span>
                          <TopicLedger item={slice} />
                        </div>

                        {cands && (
                          <div className="mt-2 space-y-1.5 border-t border-border/60 pt-2">
                            {cands.length === 0 ? (
                              <div className="text-11 text-muted-foreground">{t.board.noCandidates}</div>
                            ) : (
                              cands.map(c => (
                                <div key={c.session_id} className="flex flex-wrap items-center justify-between gap-2 text-11">
                                  <div className="flex min-w-0 items-center gap-2">
                                    {c.is_strong && (
                                      <span className="shrink-0 rounded bg-primary/20 px-1.5 py-0.5 font-medium text-primary">
                                        {t.board.likelySame}
                                      </span>
                                    )}
                                    <span className="truncate text-foreground">{singleLine(c.title, 54)}</span>
                                    <span className="shrink-0 font-mono text-muted-foreground">
                                      {formatToolLabel(c.source_app, lang)} · {c.origin_host} · {c.score.toFixed(1)}
                                    </span>
                                  </div>
                                  <button
                                    onClick={() => linkTopic(slice.session_id, c.session_id)}
                                    className="shrink-0 rounded bg-primary px-2 py-0.5 font-medium text-primary-foreground hover:opacity-90"
                                  >
                                    {t.board.merge}
                                  </button>
                                </div>
                              ))
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
})
