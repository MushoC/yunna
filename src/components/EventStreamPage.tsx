import { memo, useEffect, useMemo, useState } from 'react'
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
    <div className="events-page min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="text-20 font-semibold text-foreground">事件流</h1>
          <span className="text-11 text-muted-foreground">{paused ? '已暂停' : liveConnected ? '实时' : '重连中'}</span>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setPaused(p => !p)}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-12 font-medium text-foreground hover:bg-secondary"
          >
            {paused ? <Play className="h-3.5 w-3.5 text-ok" /> : <Pause className="h-3.5 w-3.5 text-primary" />}
            <span>{paused ? '继续推流' : '暂停推流'}</span>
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
      <div className="event-filters grid min-w-0 items-center gap-2 rounded-lg border border-border bg-card p-3">
        <form onSubmit={runSearch} className="relative min-w-0">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
          <input
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            aria-label="搜索事件" placeholder="搜索事件、模型或工具"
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
            <option key={t} value={t}>{singleLine(t, 32)}</option>
          ))}
        </select>

        <select
          value={filterHost}
          onChange={e => setFilterHost(e.target.value)}
          className="rounded-md border border-border bg-background px-2.5 py-1.5 text-12 text-foreground"
        >
          <option value="">全部设备</option>
          {knownHosts.map(h => (
            <option key={h} value={h}>{singleLine(h, 32)}</option>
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
            {displayedEvents.map(ev => (
              <EventRow key={ev.event_id} ev={ev} open={expandedId === ev.event_id} toggle={setExpandedId} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

const EventRow = memo(function EventRow({ ev, open, toggle }: {
  ev: TraceEventRow; open: boolean; toggle: (id: string | null) => void
}) {
  const summary = singleLine(ev.summary_text || ev.model || ev.event_id, 180)
  const kind = singleLine(ev.kind, 100)
  return (
    <div className="min-w-0 transition-colors hover:bg-secondary/35">
      <button className="event-row text-left text-12" type="button" aria-expanded={open}
        onClick={() => toggle(open ? null : ev.event_id)}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <time className="font-mono text-11 text-muted-foreground">{formatClock(ev.ts_ms)}</time>
        <VendorBadge sourceApp={ev.source_app} compact />
        <span className="truncate font-mono text-11 text-muted-foreground">{singleLine(ev.origin_host || 'local', 48)}</span>
        <span title={kind} className={`event-kind truncate font-mono text-11 ${ev.status === 'error' ? 'text-destructive' : 'text-ok'}`}>
          {kind}
        </span>
        <span className="event-summary truncate" title={summary}>{summary}</span>
        <span className="event-ledger font-mono text-11">
          <span className="truncate text-muted-foreground">
            {ev.tokens_cache_rd ? `缓存 ${formatTokens(ev.tokens_cache_rd)}` : formatTokens(ev.tokens_in)}
          </span>
          <span className="truncate">{formatUsd(ev.cost_usd)}</span>
        </span>
      </button>

      {open && (
        <div className="event-detail min-w-0 border-t border-border/60 bg-background/60 px-4 py-3 font-mono text-11">
          <div className="event-fields grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-4">
            <div>模型 {singleLine(ev.model, 120) || '—'}</div>
            <div>计费来源 {singleLine(ev.billing_source, 64) || '—'}</div>
            <div>耗时 {formatDurationMs(ev.duration_ms)}</div>
            <div>项目 {singleLine(ev.project_id, 120) || '—'}</div>
            <div>净输入 {formatTokens(ev.tokens_in)}</div>
            <div>缓存读 {formatTokens(ev.tokens_cache_rd)}</div>
            <div>缓存写 {formatTokens(ev.tokens_cache_wr)}</div>
            <div>输出/推理 {formatTokens(ev.tokens_out)} / {formatTokens(ev.tokens_reasoning)}</div>
          </div>
          <dl className="event-ids mt-3 grid min-w-0 gap-x-3 gap-y-1 text-muted-foreground">
            {(['trace_id', 'span_id', 'session_id'] as const).map(field => (
              <div key={field} className="contents">
                <dt>{field}</dt>
                <dd>{singleLine(ev[field], 320) || '—'}</dd>
              </div>
            ))}
          </dl>
          {ev.attrs_json && (
            <pre className="event-attrs mt-3 min-w-0 rounded bg-secondary/70 p-3 font-mono text-10 text-foreground">
              {ev.attrs_json.replace(/\r\n?/g, '\n')}
            </pre>
          )}
        </div>
      )}
    </div>
  )
})
