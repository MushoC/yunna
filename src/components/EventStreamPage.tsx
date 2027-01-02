import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Pause, Play, RefreshCw, Search, X } from 'lucide-react'
import {
  buildProgressItems,
  classifyStep,
  formatFoldSummary,
  humanizeStep,
  isMuseActivity,
  parseEventAttrs,
} from '../lib/event-noise'
import {
  formatClock,
  formatDurationMs,
  formatPercent,
  formatRelativeTime,
  formatTokens,
  formatToolLabel,
  formatUsd,
  singleLine,
} from '../lib/format'
import { displayProject, useI18n } from '../lib/i18n'
import { yunnaApi, type EventFocus, type TraceEventRow } from '../lib/stream-client'

interface EventStreamPageProps {
  liveEvents: TraceEventRow[]
  liveConnected: boolean
  knownHosts: string[]
  focus: EventFocus | null
  onFocus: (focus: EventFocus | null) => void
  resyncTick?: number
}

interface AttributedGroup {
  key: string
  title: string
  project: string | null
  sourceApp: string
  isMuse: boolean
  primaryModel: string | null
  hosts: string[]
  latestTsMs: number
  errorCount: number
  stepsChrono: TraceEventRow[]
  cacheHitRate: number | null
  apiCostUsd: number
  estSubCostUsd: number
}

export function EventStreamPage({
  liveEvents,
  liveConnected,
  knownHosts,
  focus,
  onFocus,
  resyncTick = 0,
}: EventStreamPageProps) {
  const { lang, t } = useI18n()
  const [viewMode, setViewMode] = useState<'progress' | 'raw'>('progress')
  const [historyEvents, setHistoryEvents] = useState<TraceEventRow[]>([])
  const [loading, setLoading] = useState(false)
  const [frozen, setFrozen] = useState<TraceEventRow[] | null>(null)
  const paused = frozen !== null
  const live = frozen ?? liveEvents

  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<TraceEventRow[] | null>(null)
  const [filterTool, setFilterTool] = useState('')
  const [filterHost, setFilterHost] = useState('')
  const [filterStatus, setFilterStatus] = useState('')
  const [museOnly, setMuseOnly] = useState(false)

  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})
  const [expandedFolds, setExpandedFolds] = useState<Record<string, boolean>>({})
  const [olderCursor, setOlderCursor] = useState<string | null>(null)
  const loadGenRef = useRef(0)

  useEffect(() => {
    if (!focus) return
    setSearchQuery('')
    setSearchResults(null)
    setFilterTool('')
    setFilterHost('')
    setFilterStatus('')
    setMuseOnly(false)
  }, [focus?.session_id, focus?.until_ms])

  const readEvents = (cursor: string | null) =>
    yunnaApi.getEvents({
      limit: 250,
      cursor,
      session_id: focus?.session_id,
      source_app: focus ? undefined : filterTool || undefined,
      origin_host: focus ? undefined : filterHost || undefined,
      status: focus ? undefined : filterStatus || undefined,
    })

  const loadHistory = async () => {
    const gen = ++loadGenRef.current
    setLoading(true)
    try {
      const res = await readEvents(null)
      if (gen !== loadGenRef.current) return
      setHistoryEvents(res.events)
      setOlderCursor(res.next_cursor)
    } catch (err) {
      console.warn('[yunna-events] failed to load history:', err)
    } finally {
      if (gen === loadGenRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    void loadHistory()
  }, [filterTool, filterHost, filterStatus, focus?.session_id, focus?.until_ms, resyncTick])

  useEffect(() => {
    const q = searchQuery.trim()
    if (!q) {
      setSearchResults(null)
      return
    }
    const timer = window.setTimeout(async () => {
      try {
        const res = await yunnaApi.searchEvents(q, 150)
        setSearchResults(res.events)
      } catch (err) {
        console.warn('[yunna-events] search failed:', err)
      }
    }, 220)
    return () => window.clearTimeout(timer)
  }, [searchQuery])

  const loadOlder = async () => {
    if (!olderCursor || loading) return
    setLoading(true)
    try {
      const res = await readEvents(olderCursor)
      setHistoryEvents(prev => {
        const seen = new Set(prev.map(e => e.event_id))
        return [...prev, ...res.events.filter(e => !seen.has(e.event_id))]
      })
      setOlderCursor(res.next_cursor)
    } catch (err) {
      console.warn('[yunna-events] load older failed:', err)
    } finally {
      setLoading(false)
    }
  }

  const mergedEvents = useMemo(() => {
    if (searchResults !== null) return searchResults
    const map = new Map<string, TraceEventRow>()
    for (const ev of historyEvents) map.set(ev.event_id, ev)
    for (const ev of live) {
      if (focus && ev.session_id !== focus.session_id && ev.root_session_id !== focus.session_id) continue
      if (!focus && filterTool && ev.source_app !== filterTool) continue
      if (!focus && filterHost && ev.origin_host !== filterHost) continue
      if (!focus && filterStatus && ev.status !== filterStatus) continue
      map.set(ev.event_id, ev)
    }
    const rows = [...map.values()]
    const untilMs = focus?.until_ms ?? null
    if (untilMs !== null) {
      return rows.filter(r => r.ts_ms <= untilMs).sort((a, b) => b.ts_ms - a.ts_ms)
    }
    return rows.sort((a, b) => b.ts_ms - a.ts_ms)
  }, [searchResults, historyEvents, live, focus, filterTool, filterHost, filterStatus])

  const groups = useMemo<AttributedGroup[]>(() => {
    const byKey = new Map<string, TraceEventRow[]>()
    for (const ev of mergedEvents) {
      const key = ev.root_session_id || ev.session_id || ev.trace_id || ev.event_id
      const bucket = byKey.get(key)
      if (bucket) bucket.push(ev)
      else byKey.set(key, [ev])
    }

    const list: AttributedGroup[] = []
    for (const [key, rows] of byKey.entries()) {
      const chrono = rows.slice().sort((a, b) => a.ts_ms - b.ts_ms)
      const latest = chrono[chrono.length - 1]
      const hostSet = new Set<string>()
      let errorCount = 0
      let totalIn = 0
      let totalCacheRd = 0
      let totalCacheWr = 0
      let apiCostUsd = 0
      let estSubCostUsd = 0
      let title = ''
      let project: string | null = null
      let model: string | null = null
      let cwd: string | null = null

      for (const r of chrono) {
        if (r.origin_host) hostSet.add(r.origin_host)
        if (r.status === 'error') errorCount += 1
        if (r.tokens_in) totalIn += r.tokens_in
        if (r.tokens_cache_rd) totalCacheRd += r.tokens_cache_rd
        if (r.tokens_cache_wr) totalCacheWr += r.tokens_cache_wr
        if (r.billing_source === 'api' && r.cost_usd) apiCostUsd += r.cost_usd
        else if (r.est_cost_usd) estSubCostUsd += r.est_cost_usd
        if (!title && r.session_title) title = r.session_title
        if (!project && (r.resolved_project || r.project_id)) project = r.resolved_project || r.project_id
        if (r.model || r.session_model) model = r.model || r.session_model || model
        if (!cwd) cwd = parseEventAttrs(r.attrs_json).cwd
      }

      if (!title) {
        const firstHuman = chrono.find(r => r.summary_text && r.summary_text.trim().length > 0)
        title = singleLine(firstHuman?.summary_text || '', 96) || t.common.sessionSuffix(formatToolLabel(latest.source_app, lang))
      }

      const denom = totalIn + totalCacheRd + totalCacheWr
      const isMuse = isMuseActivity([project, cwd, title])
      if (museOnly && !isMuse) continue

      list.push({
        key,
        title,
        project,
        sourceApp: latest.source_app,
        isMuse,
        primaryModel: model,
        hosts: [...hostSet],
        latestTsMs: latest.ts_ms,
        errorCount,
        stepsChrono: chrono,
        cacheHitRate: denom > 0 ? totalCacheRd / denom : null,
        apiCostUsd,
        estSubCostUsd,
      })
    }

    return list.sort((a, b) => b.latestTsMs - a.latestTsMs)
  }, [mergedEvents, museOnly, lang, t])

  // Auto-expand first group (and any errored group) when focus changes or on first load
  useEffect(() => {
    if (groups.length === 0) return
    setExpandedGroups(prev => {
      if (Object.keys(prev).length > 0 && !focus) return prev
      const next: Record<string, boolean> = {}
      next[groups[0].key] = true
      const errGroup = groups.find(g => g.errorCount > 0)
      if (errGroup) next[errGroup.key] = true
      return next
    })
  }, [groups.length, focus?.session_id])

  const toolOptions = useMemo(() => {
    const s = new Set<string>(['claude_code', 'codex_cli', 'antigravity', 'kimi_cli', 'grok_cli'])
    for (const ev of mergedEvents) if (ev.source_app) s.add(ev.source_app)
    return [...s]
  }, [mergedEvents])

  return (
    <div className="ind-subpage">
      {/* Header & Mode Switch */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-20 font-semibold tracking-tight">{t.events.title}</h1>
          <span className="ind-badge" data-tone={paused ? 'warn' : liveConnected ? 'ok' : 'dim'}>
            {paused ? t.events.paused : liveConnected ? t.events.live : t.events.reconnecting}
          </span>
          <span className="ind-mono text-11 text-muted-foreground">
            {t.events.groupedCount(groups.length, mergedEvents.length, Boolean(olderCursor))}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="ind-filters" role="group" aria-label={t.events.viewAria}>
            <button
              type="button"
              className="ind-chip"
              aria-pressed={viewMode === 'progress'}
              onClick={() => setViewMode('progress')}
            >
              {t.events.viewProgress}
            </button>
            <button
              type="button"
              className="ind-chip"
              aria-pressed={viewMode === 'raw'}
              onClick={() => setViewMode('raw')}
            >
              {t.events.viewRaw}
            </button>
          </div>
          <button
            type="button"
            className="ind-btn"
            onClick={() => setFrozen(cur => (cur ? null : liveEvents))}
          >
            {paused ? <Play size={12} /> : <Pause size={12} />}
            <span>{paused ? t.events.resume : t.events.pause}</span>
          </button>
          <button type="button" className="ind-btn" onClick={() => void loadHistory()}>
            <RefreshCw size={12} className={loading ? 'motion-safe:animate-spin' : ''} />
            <span>{t.common.refresh}</span>
          </button>
        </div>
      </div>

      {/* Focused session banner */}
      {focus && (
        <div className="ind-panel flex flex-wrap items-center justify-between gap-2 py-2.5">
          <span className="ind-mono text-12">
            {t.events.singleSession} · {singleLine(focus.title, 80)}
          </span>
          <button type="button" className="ind-btn" onClick={() => onFocus(null)}>
            <X size={12} />
            <span>{t.events.showAllSessions}</span>
          </button>
        </div>
      )}

      {/* Search & Filter Bar */}
      <div className="ind-panel flex flex-wrap items-center gap-2.5 py-2.5">
        <label className="flex h-[32px] min-w-[200px] flex-1 items-center gap-2 rounded-[8px] border bg-background px-2.5 focus-within:border-[var(--ind-sig)]">
          <Search size={13} className="shrink-0 text-muted-foreground" />
          <input
            type="search"
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            placeholder={t.events.searchPlaceholder}
            aria-label={t.events.searchAria}
            className="min-w-0 flex-1 bg-transparent text-12"
          />
        </label>

        <div className="ind-filters">
          <button type="button" className="ind-chip" aria-pressed={!filterTool && !museOnly} onClick={() => { setFilterTool(''); setMuseOnly(false) }}>
            {t.events.allTools}
          </button>
          {toolOptions.slice(0, 6).map(tool => (
            <button
              key={tool}
              type="button"
              className="ind-chip"
              aria-pressed={filterTool === tool && !museOnly}
              onClick={() => { setMuseOnly(false); setFilterTool(cur => (cur === tool ? '' : tool)) }}
            >
              {formatToolLabel(tool, lang)}
            </button>
          ))}
          <button type="button" className="ind-chip" aria-pressed={museOnly} onClick={() => { setFilterTool(''); setMuseOnly(v => !v) }}>
            Muse
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <select
            aria-label={t.events.filterHost}
            value={filterHost}
            onChange={e => setFilterHost(e.target.value)}
            className="ind-select"
          >
            <option value="">{t.events.allHosts}</option>
            {knownHosts.map(h => <option key={h} value={h}>{h}</option>)}
          </select>

          <select
            aria-label={t.events.filterStatus}
            value={filterStatus}
            onChange={e => setFilterStatus(e.target.value)}
            className="ind-select"
          >
            <option value="">{t.events.allStatus}</option>
            <option value="ok">{t.events.statusOk}</option>
            <option value="error">{t.events.statusError}</option>
          </select>
        </div>
      </div>

      {/* Conversation Progress Groups */}
      {groups.length === 0 ? (
        <div className="ind-panel ind-mono py-12 text-center text-12 text-muted-foreground">
          {searchQuery.trim() ? t.events.noSearchHits : t.events.noEvents}
        </div>
      ) : (
        <div className="flex flex-col gap-3" aria-label={t.events.groupsAria}>
          {groups.map(group => {
            const open = Boolean(expandedGroups[group.key])
            const agent = formatToolLabel(group.sourceApp, lang)
            const progressItems = open && viewMode === 'progress'
              ? buildProgressItems(group.stepsChrono, lang, t)
              : []

            return (
              <section key={group.key} className="ev-card">
                <button
                  type="button"
                  className="ev-head"
                  aria-expanded={open}
                  onClick={() => setExpandedGroups(prev => ({ ...prev, [group.key]: !prev[group.key] }))}
                >
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    {open ? <ChevronDown size={14} className="shrink-0 text-muted-foreground" /> : <ChevronRight size={14} className="shrink-0 text-muted-foreground" />}
                    <span className="ind-badge">{agent}</span>
                    {group.isMuse && <span className="ind-badge" data-tone="muse">Muse</span>}
                    {group.errorCount > 0 && <span className="ind-badge" data-tone="err">{t.events.errorSteps(group.errorCount)}</span>}
                    <strong className="truncate text-13 font-semibold">{group.title}</strong>
                  </span>
                  <span className="ind-mono flex flex-wrap items-center gap-2 text-11 text-muted-foreground">
                    {group.project && <span>{displayProject(group.project, lang, true)}</span>}
                    {group.hosts.length > 0 && <span>· {group.hosts.join('/')}</span>}
                    {group.primaryModel && <span>· {group.primaryModel}</span>}
                    {group.cacheHitRate !== null && <span>· {t.events.hit} {formatPercent(group.cacheHitRate)}</span>}
                    <span>· {formatRelativeTime(group.latestTsMs, lang)}</span>
                  </span>
                </button>

                {open && (
                  <div className="ev-body">
                    {viewMode === 'progress' ? (
                      progressItems.map(item => {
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
                                  {item.events.map(ev => {
                                    const attrs = parseEventAttrs(ev.attrs_json)
                                    return (
                                      <div key={ev.event_id}>
                                        {formatClock(ev.ts_ms)} · {ev.kind} · {humanizeStep(ev, attrs, lang, t, true)}
                                      </div>
                                    )
                                  })}
                                </div>
                              )}
                            </div>
                          )
                        }
                        return (
                          <div key={item.id} className="step-item" data-tone={item.sem.tone}>
                            <div className="step-top">
                              <span>
                                {item.sem.label}
                                {item.modelSwitchedFrom ? ` · ${item.modelSwitchedFrom} → ${item.event.model}` : ''}
                              </span>
                              <span>
                                {formatClock(item.event.ts_ms)}
                                {item.event.duration_ms ? ` · ${formatDurationMs(item.event.duration_ms)}` : ''}
                              </span>
                            </div>
                            <div className="step-detail">{item.detail}</div>
                          </div>
                        )
                      })
                    ) : (
                      group.stepsChrono.map(ev => {
                        const attrs = parseEventAttrs(ev.attrs_json)
                        const sem = classifyStep(ev, attrs, lang, t)
                        return (
                          <div key={ev.event_id} className="step-item" data-tone={sem.tone}>
                            <div className="step-top">
                              <span>{ev.kind} · {sem.label}{ev.model ? ` · ${ev.model}` : ''}</span>
                              <span>
                                {formatClock(ev.ts_ms)}
                                {ev.tokens_in != null ? ` · ${t.events.netIn} ${formatTokens(ev.tokens_in)}` : ''}
                                {ev.tokens_cache_rd ? ` · ${t.events.cacheRd} ${formatTokens(ev.tokens_cache_rd)}` : ''}
                                {ev.cost_usd ? ` · ${formatUsd(ev.cost_usd)}` : ''}
                              </span>
                            </div>
                            <div className="step-detail ind-mono text-11.5">{humanizeStep(ev, attrs, lang, t, true)}</div>
                          </div>
                        )
                      })
                    )}
                  </div>
                )}
              </section>
            )
          })}
        </div>
      )}

      {olderCursor && (
        <div className="text-center">
          <button type="button" className="ind-btn" disabled={loading} onClick={() => void loadOlder()}>
            {t.events.showOlder}
          </button>
        </div>
      )}
    </div>
  )
}
