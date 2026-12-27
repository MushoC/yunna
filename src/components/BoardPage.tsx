import { useEffect, useMemo, useRef, useState } from 'react'
import { Activity, ArrowUpRight, ChevronDown, ChevronRight, FolderGit2, Laptop, Link2, RefreshCw, Search, Unlink } from 'lucide-react'
import {
  formatClock,
  formatPercent,
  formatRelativeTime,
  formatTokens,
  formatToolLabel,
  formatUsd,
  routeColorVar,
  singleLine,
} from '../lib/format'
import { yunnaApi, type BoardSummary, type BoardTopic, type FleetSnapshot, type TopicCandidate, type TopicSlice, type TraceEventRow, type Workload } from '../lib/stream-client'
import { FleetPanel } from './FleetPanel'
import { TopicTransitMap } from './TopicTransitMap'
import { LedgerPair, VendorBadge } from './VendorMark'

interface BoardPageProps {
  board: BoardSummary | null
  loading: boolean
  error: string | null
  windowHours: number
  onChangeWindowHours: (hours: number) => void
  onRefresh: () => void
  liveEvents: TraceEventRow[]
  liveConnected: boolean
  onShowEvents: () => void
}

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

export function BoardPage({
  board,
  loading,
  error,
  windowHours,
  onChangeWindowHours,
  onRefresh,
  liveEvents,
  liveConnected,
  onShowEvents,
}: BoardPageProps) {
  const [fleet, setFleet] = useState<FleetSnapshot | null>(null)
  const [workload, setWorkload] = useState<Workload>('blender_3d')
  const [fleetLoading, setFleetLoading] = useState(true)
  const [fleetFailed, setFleetFailed] = useState(false)
  const [history, setHistory] = useState<TraceEventRow[]>([])
  const [historyFailed, setHistoryFailed] = useState(false)
  const request = useRef(0)
  const loadFleet = async (job: Workload, refresh = false) => {
    const id = ++request.current
    setWorkload(job)
    setFleetLoading(true)
    setFleetFailed(false)
    try {
      const result = await yunnaApi.getFleet(job, refresh)
      if (request.current === id) setFleet(result)
    } catch {
      if (request.current === id) setFleetFailed(true)
    } finally {
      if (request.current === id) setFleetLoading(false)
    }
  }
  useEffect(() => {
    void loadFleet('blender_3d')
    void yunnaApi.getEvents({ limit: 2 }).then(res => setHistory(res.events), () => setHistoryFailed(true))
    return () => { request.current++ }
  }, [])
  const latest = [...new Map([...history, ...liveEvents.slice(0, 2)].map(ev => [ev.event_id, ev])).values()]
    .sort((a, b) => b.ts_ms - a.ts_ms).slice(0, 2)
  const [selectedProject, setSelectedProject] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [selectedTopicId, setSelectedTopicId] = useState<string | null>(null)
  const [showSingletons, setShowSingletons] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [candidatesBySession, setCandidatesBySession] = useState<Record<string, TopicCandidate[]>>({})
  const [busySession, setBusySession] = useState<string | null>(null)

  const maxWave = useMemo(() => {
    if (!board?.waveform?.length) return 1
    return Math.max(1, ...board.waveform.map(b => b.total))
  }, [board])

  const filteredTopics = useMemo(() => {
    const list = board?.topics ?? []
    const q = search.trim().toLowerCase()
    return list.filter(t => {
      const projName = t.project_id || '临时 / 未归类'
      if (selectedProject && projName !== selectedProject) return false
      if (!q) return true
      return (
        t.title.toLowerCase().includes(q) ||
        projName.toLowerCase().includes(q) ||
        t.hosts.some(h => h.toLowerCase().includes(q)) ||
        t.tools.some(tl => tl.toLowerCase().includes(q))
      )
    })
  }, [board, selectedProject, search])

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
    for (const t of effectiveMain) {
      const proj = t.project_id || '临时 / 未归类'
      const arr = map.get(proj) ?? []
      arr.push(t)
      map.set(proj, arr)
    }
    const groups = [...map.entries()].sort((a, b) => {
      if (a[0] === '临时 / 未归类') return 1
      if (b[0] === '临时 / 未归类') return -1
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
    <div className="board-page space-y-4">
      <div className="board-header">
        <h1 className="text-20 font-semibold tracking-tight text-foreground">追溯看板</h1>
        <LedgerPair apiUsd={board?.totals.api_cost_usd} subUsd={board?.totals.sub_cost_usd} tokens={board?.totals.total_tokens} />
        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-md border border-border bg-card p-0.5 text-12">
            {[
              { h: 24, label: '近 24h' },
              { h: 168, label: '近 7 天' },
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
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-12 font-medium text-foreground hover:bg-secondary disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading || fleetLoading ? 'animate-spin' : ''}`} />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-13 text-destructive">
          加载看板失败：{error}
        </div>
      )}

      <FleetPanel fleet={fleet} workload={workload} onChange={job => void loadFleet(job)}
        loading={fleetLoading} failed={fleetFailed} />

      <div className="board-pulse">
        <div className="min-w-0">
          <div className="flex items-center justify-between gap-2 text-11 text-muted-foreground">
            <h2 className="text-13 font-semibold text-foreground">24 小时活跃声波</h2>
            <span>缓存命中 {formatPercent(board?.totals.cache_hit_rate)}
              {board?.totals.net_savings_usd != null && (
                <span className="ml-2 text-ok">约省 {formatUsd(board.totals.net_savings_usd)}</span>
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
                  title={`${new Date(bucket.start_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${bucket.total} 条事件`}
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
          <button className="flex w-full items-center gap-2 text-13 font-semibold hover:text-primary" onClick={onShowEvents}>
            <Activity size={15} className={liveConnected ? 'text-ok' : 'text-muted-foreground'} />
            实时事件流
            <ArrowUpRight size={15} className="ml-auto" />
          </button>
          <div className="mt-2 space-y-1 text-12">
            {!latest.length && <span className="text-muted-foreground">{historyFailed ? '历史事件加载失败' : '暂无事件'}</span>}
            {latest.map(ev => (
              <div key={ev.event_id} className="flex min-w-0 items-center gap-2">
                <time className="font-mono text-11 text-muted-foreground">{formatClock(ev.ts_ms)}</time>
                <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: routeColorVar(ev.source_app) }} />
                <span className="max-w-[25%] shrink-0 truncate text-muted-foreground">{ev.origin_host || formatToolLabel(ev.source_app)}</span>
                <span className="truncate" title={ev.summary_text ?? undefined}>{ev.summary_text || ev.model || ev.kind}</span>
              </div>
            ))}
          </div>
        </section>
      </div>

      <div className="flex flex-wrap items-baseline gap-3 pt-1">
        <h2 className="text-14 font-semibold">话题追溯</h2>
        <span className="text-12 text-muted-foreground">{board?.totals.active_sessions ?? 0} 个活跃会话 · {board?.totals.cross_device_topics ?? 0} 个跨设备话题</span>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            onClick={() => setSelectedProject(null)}
            className={`rounded-full border px-2.5 py-1 text-11 transition-colors ${
              selectedProject === null
                ? 'border-primary bg-primary/15 font-medium text-foreground'
                : 'border-border bg-card text-muted-foreground hover:text-foreground'
            }`}
          >
            全部项目 ({board?.totals.topics ?? 0})
          </button>
          {(board?.projects ?? []).slice(0, 10).map(proj => (
            <button
              key={proj.name}
              onClick={() => setSelectedProject(prev => (prev === proj.name ? null : proj.name))}
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-11 transition-colors ${
                selectedProject === proj.name
                  ? 'border-primary bg-primary/15 font-medium text-foreground'
                  : 'border-border bg-card text-muted-foreground hover:text-foreground'
              }`}
            >
              <FolderGit2 className="h-3 w-3 opacity-70" />
              <span>{proj.name}</span>
              <span className="font-mono opacity-70">({proj.session_count})</span>
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-56">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="过滤主题 / 设备 / 工具…"
            className="w-full rounded-md border border-border bg-card py-1.5 pl-8 pr-3 text-12 text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
          />
        </div>
      </div>

      {/* A7 Master-Detail Dual-Pane Workspace */}
      {filteredTopics.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-card/50 px-6 py-12 text-center text-13 text-muted-foreground">
          暂无匹配话题
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(310px,34%)_minmax(0,1fr)]">
          {/* Left Pane: Project-Grouped Topic List */}
          <div className="min-w-0 max-h-[38vh] space-y-3 overflow-y-auto pr-1 lg:max-h-[calc(100vh-220px)]">
            {groupedMain.map(([projName, topics]) => {
              const collapsed = Boolean(collapsedGroups[projName])
              return (
                <section key={projName} className="space-y-1">
                  <button
                    type="button"
                    onClick={() => setCollapsedGroups(prev => ({ ...prev, [projName]: !prev[projName] }))}
                    className="flex w-full items-center justify-between px-1.5 py-1 text-11 font-medium text-muted-foreground hover:text-foreground"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                      <FolderGit2 className="h-3.5 w-3.5" />
                      <span>{projName}</span>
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
                              <span className="line-clamp-1 text-13 font-medium text-foreground">
                                {singleLine(topic.title, 64)}
                              </span>
                              <span className="shrink-0 font-mono text-10 text-muted-foreground">
                                {formatRelativeTime(topic.last_event_ms)}
                              </span>
                            </div>

                            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-11 text-muted-foreground">
                              <span className="inline-flex items-center gap-1">
                                {topic.tools.map(tl => (
                                  <span
                                    key={tl}
                                    title={formatToolLabel(tl)}
                                    className="inline-block h-2 w-2 rounded-full"
                                    style={{ backgroundColor: routeColorVar(tl) }}
                                  />
                                ))}
                              </span>
                              <span>{topic.session_count} 段</span>
                              {topic.cross_device && <span className="text-info">· 跨设备</span>}
                              {topic.cross_tool && <span className="text-primary">· 换乘</span>}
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
                    <span>零散会话</span>
                  </span>
                  <span className="font-mono">{singletons.length}</span>
                </button>
                {showSingletons && (
                  <div className="mt-1 space-y-1">
                    {singletons.slice(0, 40).map(topic => {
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
                            <span className="truncate text-foreground">{singleLine(topic.title, 44)}</span>
                          </span>
                          <span className="shrink-0 font-mono text-10 text-muted-foreground">
                            {topic.project_id || '临时'}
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
              <div className="space-y-2 border-b border-border pb-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-11 text-muted-foreground">
                      <span className="inline-flex items-center gap-1 rounded bg-secondary px-2 py-0.5 font-medium text-foreground">
                        <FolderGit2 className="h-3 w-3" /> {selectedTopic.project_id || '临时 / 未归类'}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <Laptop className="h-3 w-3" /> {selectedTopic.hosts.join(' / ')}
                      </span>
                      {selectedTopic.cross_device && (
                        <span className="rounded-full bg-info/15 px-2 py-0.5 font-medium text-info">跨设备同话题</span>
                      )}
                      {selectedTopic.cross_tool && (
                        <span className="rounded-full bg-primary/15 px-2 py-0.5 font-medium text-primary">跨产品换乘</span>
                      )}
                    </div>
                    <h2 className="mt-2 text-14 font-semibold leading-snug text-foreground">
                      {selectedTopic.title}
                    </h2>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {selectedTopic.tools.map(tl => (
                      <VendorBadge key={tl} sourceApp={tl} />
                    ))}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <TopicLedger item={selectedTopic} />
                  <div className="flex items-center gap-3 font-mono text-11 text-muted-foreground">
                    <span>
                      总输入 {formatTokens(selectedTopic.tokens_in + selectedTopic.tokens_cache_rd + selectedTopic.tokens_cache_wr)}
                    </span>
                    <span>输出 {formatTokens(selectedTopic.tokens_out)}</span>
                    <span className="font-medium text-foreground">
                      缓存命中 {formatPercent(selectedTopic.cache_hit_rate)}
                    </span>
                  </div>
                </div>
              </div>

              {/* True SVG Multi-Track Transfer Map */}
              <TopicTransitMap topic={selectedTopic} />

              {/* Chronological Slices & Topic Merging */}
              <div className="space-y-2 border-t border-border pt-4">
                <div className="flex items-center justify-between text-12 font-medium text-foreground">
                  <span>会话切片 ({selectedTopic.slices.length})</span>
                </div>

                <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                  {selectedTopic.slices.map((slice, idx) => {
                    const cands = candidatesBySession[slice.session_id]
                    return (
                      <div key={`${slice.session_id}-${idx}`} className="rounded-lg border border-border/70 bg-background/50 p-3 text-12">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <span className="font-mono text-11 text-muted-foreground">#{idx + 1}</span>
                            <VendorBadge sourceApp={slice.source_app} compact />
                            <span className="font-mono text-11 text-muted-foreground">{slice.origin_host}</span>
                            <span className="font-mono text-11 text-muted-foreground">
                              {formatClock(slice.first_event_ms)}–{formatClock(slice.last_event_ms)}
                            </span>
                          </div>

                          <div className="flex items-center gap-2">
                            <span className="font-mono text-11 text-muted-foreground">
                              命中 {formatPercent(slice.cache_hit_rate)}
                            </span>
                            {slice.manually_linked ? (
                              <button
                                onClick={() => linkTopic(slice.session_id, null)}
                                disabled={busySession === slice.session_id}
                                className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-11 text-muted-foreground hover:text-foreground"
                              >
                                <Unlink className="h-3 w-3" /> 撤销归并
                              </button>
                            ) : (
                              <button
                                onClick={() => loadCandidates(slice.session_id)}
                                disabled={busySession === slice.session_id}
                                className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-11 text-muted-foreground hover:text-foreground"
                              >
                                <Link2 className="h-3 w-3" /> 查找归并
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                          <span className="truncate text-12 text-foreground">{singleLine(slice.title, 80)}</span>
                          <TopicLedger item={slice} />
                        </div>

                        {cands && (
                          <div className="mt-2 space-y-1.5 border-t border-border/60 pt-2">
                            {cands.length === 0 ? (
                              <div className="text-11 text-muted-foreground">未找到相近的前后脚候选会话。</div>
                            ) : (
                              cands.map(c => (
                                <div key={c.session_id} className="flex flex-wrap items-center justify-between gap-2 text-11">
                                  <div className="flex min-w-0 items-center gap-2">
                                    {c.is_strong && (
                                      <span className="shrink-0 rounded bg-primary/20 px-1.5 py-0.5 font-medium text-primary">
                                        很可能同话题
                                      </span>
                                    )}
                                    <span className="truncate text-foreground">{singleLine(c.title, 54)}</span>
                                    <span className="shrink-0 font-mono text-muted-foreground">
                                      {formatToolLabel(c.source_app)} · {c.origin_host} · {c.score.toFixed(1)}
                                    </span>
                                  </div>
                                  <button
                                    onClick={() => linkTopic(slice.session_id, c.session_id)}
                                    className="shrink-0 rounded bg-primary px-2 py-0.5 font-medium text-primary-foreground hover:opacity-90"
                                  >
                                    归入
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
}
