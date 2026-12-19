import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Pause, Play, RefreshCw, Search, X } from 'lucide-react'
import { formatClock, formatDurationMs, formatTokens, formatUsd, singleLine } from '../lib/format'
import { yunnaApi, type TraceEventRow } from '../lib/stream-client'
import { VendorBadge } from './VendorMark'

interface EventStreamPageProps {
  liveEvents: TraceEventRow[]
  liveConnected: boolean
  knownHosts: string[]
}

export function EventStreamPage({ liveEvents, liveConnected, knownHosts }: EventStreamPageProps) {
  const [historyEvents, setHistoryEvents] = useState<TraceEventRow[]>([])
  const [loading, setLoading] = useState(false)
  const [paused, setPaused] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<TraceEventRow[] | null>(null)
  const [filterTool, setFilterTool] = useState('')
  const [filterHost, setFilterHost] = useState('')
  const [filterStatus, setFilterStatus] = useState('')
  const [expandedId, setExpandedId] = useState<string | null>(null)

  const loadHistory = async () => {
    setLoading(true)
    try {
      const res = await yunnaApi.getEvents({
        limit: 200,
        source_app: filterTool || undefined,
        origin_host: filterHost || undefined,
        status: filterStatus || undefined,
      })
      setHistoryEvents(res.events)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadHistory()
  }, [filterTool, filterHost, filterStatus])

  const runSearch = async (e: React.FormEvent) => {
    e.preventDefault()
    const q = searchQuery.trim()
    if (!q) {
      setSearchResults(null)
      return
    }
    setLoading(true)
    try {
      const res = await yunnaApi.searchEvents(q, 150)
      setSearchResults(res.events)
    } finally {
      setLoading(false)
    }
  }

  const displayedEvents = useMemo(() => {
    if (searchResults !== null) return searchResults
    const byId = new Map<string, TraceEventRow>()
    if (!paused) {
      for (const ev of liveEvents) {
        if (filterTool && ev.source_app !== filterTool) continue
        if (filterHost && ev.origin_host !== filterHost) continue
        if (filterStatus && ev.status !== filterStatus) continue
        byId.set(ev.event_id, ev)
      }
    }
    for (const ev of historyEvents) {
      if (!byId.has(ev.event_id)) byId.set(ev.event_id, ev)
    }
    return [...byId.values()].sort((a, b) => (b.ts_ms || 0) - (a.ts_ms || 0)).slice(0, 300)
  }, [searchResults, paused, liveEvents, historyEvents, filterTool, filterHost, filterStatus])

  const toolOptions = useMemo(() => {
    const set = new Set<string>(['claude_code', 'codex_cli', 'kimi_cli', 'antigravity'])
    for (const ev of historyEvents) {
      if (ev.source_app) set.add(ev.source_app)
    }
    return [...set]
  }, [historyEvents])

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-20 font-semibold text-foreground">实时与历史事件流</h1>
          <p className="mt-0.5 text-12 text-muted-foreground">
            SSE 实时状态：{liveConnected ? '已连接' : '重连中'} · 支持 FTS5 全文检索与跨设备溯源
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setPaused(p => !p)}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-12 font-medium text-foreground hover:bg-secondary"
          >
            {paused ? <Play className="h-3.5 w-3.5 text-ok" /> : <Pause className="h-3.5 w-3.5 text-primary" />}
            <span>{paused ? '继续实时推流' : '暂停推流'}</span>
          </button>
          <button
            onClick={loadHistory}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-12 font-medium text-foreground hover:bg-secondary"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {/* Filters & FTS Search */}
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-3">
        <form onSubmit={runSearch} className="relative flex-1 min-w-[220px]">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
          <input
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            placeholder="FTS 全文检索事件摘要 / 模型 / 工具名（回车搜索）…"
            className="w-full rounded-md border border-border bg-background py-1.5 pl-8 pr-8 text-12 text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
          />
          {searchResults !== null && (
            <button
              type="button"
              onClick={() => { setSearchQuery(''); setSearchResults(null) }}
              className="absolute right-2 top-1.5 text-muted-foreground hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </form>

        <select
          value={filterTool}
          onChange={e => setFilterTool(e.target.value)}
          className="rounded-md border border-border bg-background px-2.5 py-1.5 text-12 text-foreground"
        >
          <option value="">全部工具</option>
          {toolOptions.map(t => (
            <option key={t} value={t}>{t}</option>
          ))}
        </select>

        <select
          value={filterHost}
          onChange={e => setFilterHost(e.target.value)}
          className="rounded-md border border-border bg-background px-2.5 py-1.5 text-12 text-foreground"
        >
          <option value="">全部设备</option>
          {knownHosts.map(h => (
            <option key={h} value={h}>{h}</option>
          ))}
        </select>

        <select
          value={filterStatus}
          onChange={e => setFilterStatus(e.target.value)}
          className="rounded-md border border-border bg-background px-2.5 py-1.5 text-12 text-foreground"
        >
          <option value="">全部状态</option>
          <option value="ok">ok</option>
          <option value="error">error</option>
        </select>
      </div>

      {/* Events Table */}
      <div className="overflow-hidden rounded-lg border border-border bg-card">
        {displayedEvents.length === 0 ? (
          <div className="px-6 py-10 text-center text-13 text-muted-foreground">
            {searchResults !== null ? '未命中匹配的历史事件。' : '当前筛选条件下暂无事件。'}
          </div>
        ) : (
          <div className="divide-y divide-border">
            {displayedEvents.map(ev => {
              const isOpen = expandedId === ev.event_id
              return (
                <div key={ev.event_id} className="transition-colors hover:bg-secondary/35">
                  <button
                    onClick={() => setExpandedId(isOpen ? null : ev.event_id)}
                    className="flex w-full items-center gap-3 px-3.5 py-2.5 text-left text-12"
                  >
                    {isOpen ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="w-16 shrink-0 font-mono text-11 text-muted-foreground">
                      {formatClock(ev.ts_ms)}
                    </span>
                    <VendorBadge sourceApp={ev.source_app} compact />
                    <span className="w-24 shrink-0 truncate font-mono text-11 text-muted-foreground">
                      {ev.origin_host || 'local'}
                    </span>
                    <span className={`w-16 shrink-0 font-mono text-11 ${ev.status === 'error' ? 'text-destructive' : 'text-ok'}`}>
                      {ev.kind}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      {singleLine(ev.summary_text || ev.model || ev.event_id, 110)}
                    </span>
                    <span className="hidden w-24 shrink-0 text-right font-mono text-11 text-muted-foreground md:inline">
                      {ev.tokens_cache_rd ? `缓存 ${formatTokens(ev.tokens_cache_rd)}` : formatTokens(ev.tokens_in)}
                    </span>
                    <span className="w-16 shrink-0 text-right font-mono text-11 text-foreground">
                      {formatUsd(ev.cost_usd)}
                    </span>
                  </button>

                  {isOpen && (
                    <div className="border-t border-border/60 bg-background/60 px-6 py-3 text-11">
                      <div className="grid grid-cols-2 gap-2 font-mono sm:grid-cols-4">
                        <div>模型：{ev.model || '—'}</div>
                        <div>计费来源：{ev.billing_source || '—'}</div>
                        <div>耗时：{formatDurationMs(ev.duration_ms)}</div>
                        <div>项目：{ev.project_id || '—'}</div>
                        <div>净输入：{formatTokens(ev.tokens_in)}</div>
                        <div>缓存读：{formatTokens(ev.tokens_cache_rd)}</div>
                        <div>缓存写：{formatTokens(ev.tokens_cache_wr)}</div>
                        <div>输出/推理：{formatTokens(ev.tokens_out)} / {formatTokens(ev.tokens_reasoning)}</div>
                      </div>
                      <div className="mt-2 font-mono text-muted-foreground">
                        trace_id: {ev.trace_id} · span_id: {ev.span_id} · session: {ev.session_id || '—'}
                      </div>
                      {ev.attrs_json && (
                        <pre className="mt-2 max-h-40 overflow-auto rounded bg-secondary/70 p-2 font-mono text-10 text-foreground">
                          {ev.attrs_json}
                        </pre>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
