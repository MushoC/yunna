import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, FolderGit2, Laptop, Link2, RefreshCw, Search, Unlink } from 'lucide-react'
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
import { yunnaApi, type BoardSummary, type BoardTopic, type TopicCandidate } from '../lib/stream-client'
import { TopicTransitMap } from './TopicTransitMap'
import { LedgerPair, VendorBadge } from './VendorMark'

interface BoardPageProps {
  board: BoardSummary | null
  loading: boolean
  error: string | null
  windowHours: number
  onChangeWindowHours: (hours: number) => void
  onRefresh: () => void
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
}: BoardPageProps) {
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
    <div className="space-y-4">
      {/* Compact Header & Scope Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-20 font-semibold tracking-tight text-foreground">多 AI 追溯看板</h1>
          <p className="mt-0.5 text-12 text-muted-foreground">
            {board?.known_hosts.length ?? 1} 台设备 · {board?.projects.length ?? 0} 个项目 · {board?.totals.topics ?? 0} 个主题 · 左选事单、右看多产品换乘图
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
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
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-12 font-medium text-foreground hover:bg-secondary disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-13 text-destructive">
          加载看板失败：{error}
        </div>
      )}

      {/* Compact Summary Strip + 24h Activity Waveform */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-[1.2fr_1.8fr]">
        <div className="grid grid-cols-2 gap-2.5 rounded-lg border border-border bg-card p-3.5">
          <div>
            <div className="text-11 text-muted-foreground">活跃 / 跨设备主题</div>
            <div className="mt-1 font-mono text-14 font-semibold text-foreground">
              <span className="text-ok">{board?.totals.active_sessions ?? 0}</span> 活跃 ·{' '}
              <span className="text-info">{board?.totals.cross_device_topics ?? 0}</span> 跨设备
            </div>
          </div>
          <div>
            <div className="text-11 text-muted-foreground">全口径缓存命中</div>
            <div className="mt-1 font-mono text-14 font-semibold text-foreground">
              {formatPercent(board?.totals.cache_hit_rate)}
              {board?.totals.net_savings_usd != null && (
                <span className="ml-1.5 text-11 font-normal text-ok">
                  省 {formatUsd(board.totals.net_savings_usd)} est
                </span>
              )}
            </div>
          </div>
          <div className="col-span-2 border-t border-border/70 pt-2">
            <LedgerPair apiUsd={board?.totals.api_cost_usd} subUsd={board?.totals.sub_cost_usd} />
          </div>
        </div>

        <div className="flex flex-col justify-between rounded-lg border border-border bg-card p-3.5">
          <div className="flex items-center justify-between text-11 text-muted-foreground">
            <span className="font-medium text-foreground">24 小时活跃声波（12 色按产品）</span>
            <span className="font-mono">48 槽 · 每柱 30 分钟</span>
          </div>
          <div className="mt-2 flex h-12 items-end gap-0.5">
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
      </div>

      {/* Filter Bar */}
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
          当前筛选下暂无主题。启动本机 AI 工具或通过 OTLP 发送调用后将自动汇总于此。
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(300px,380px)_minmax(0,1fr)]">
          {/* Left Pane: Project-Grouped Topic List */}
          <div className="max-h-[calc(100vh-290px)] space-y-3 overflow-y-auto pr-1">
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
                              <span className="ml-auto font-mono text-11">
                                {topic.api_cost_usd > 0
                                  ? formatUsd(topic.api_cost_usd)
                                  : topic.sub_cost_usd > 0
                                    ? `≈${formatUsd(topic.sub_cost_usd)}`
                                    : formatPercent(topic.cache_hit_rate)}
                              </span>
                            </div>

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
                    <span>零散单次会话（点击展开）</span>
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
            <div className="sticky top-4 space-y-4 rounded-xl border border-border bg-card p-5">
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
                  <LedgerPair apiUsd={selectedTopic.api_cost_usd} subUsd={selectedTopic.sub_cost_usd} />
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
                  <span>先后经过的会话切片 ({selectedTopic.slices.length})</span>
                  <span className="text-11 font-normal text-muted-foreground">支持手动归并前后脚或撤销</span>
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
                                <Link2 className="h-3 w-3" /> 查前后脚归并
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                          <span className="truncate text-12 text-foreground">{singleLine(slice.title, 80)}</span>
                          <LedgerPair apiUsd={slice.api_cost_usd} subUsd={slice.sub_cost_usd} />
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
