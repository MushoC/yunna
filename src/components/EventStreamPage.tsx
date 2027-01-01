import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, FolderGit2, Laptop, Pause, Play, RefreshCw, Search, X } from 'lucide-react'
import {
  formatClock,
  formatDurationMs,
  formatPercent,
  formatStepKind,
  formatTokens,
  formatToolLabel,
  formatUsd,
  inferVendorLabel,
  singleLine,
} from '../lib/format'
import { useI18n, type Locale, type Messages } from '../lib/i18n'
import { dayClock } from '../lib/project-flow'
import { yunnaApi, type TraceEventRow } from '../lib/stream-client'
import type { EventFocus } from './ProjectFlow'
import { SelectPopover } from './SelectPopover'
import { VendorBadge } from './VendorMark'

interface EventStreamPageProps {
  liveEvents: TraceEventRow[]
  liveConnected: boolean
  knownHosts: string[]
  focus: EventFocus | null
  onFocus: (focus: EventFocus | null) => void
  resyncTick?: number
}

interface ParsedAttrs {
  toolName: string | null
  command: string | null
  filePath: string | null
  cwd: string | null
  gitBranch: string | null
  promptPreview: string | null
}

function parseEventAttrs(raw: string | null): ParsedAttrs {
  const empty: ParsedAttrs = {
    toolName: null,
    command: null,
    filePath: null,
    cwd: null,
    gitBranch: null,
    promptPreview: null,
  }
  if (!raw || raw === '{}') return empty
  try {
    const o: unknown = JSON.parse(raw)
    if (!o || typeof o !== 'object' || Array.isArray(o)) return empty
    const rec: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(o)) rec[k] = v
    const str = (key: string) => (typeof rec[key] === 'string' && String(rec[key]).trim() ? String(rec[key]).trim() : null)
    return {
      toolName: str('tool_name') ?? str('tool') ?? str('name'),
      command: str('command') ?? str('cmd'),
      filePath: str('file_path') ?? str('path') ?? str('target_file'),
      cwd: str('cwd'),
      gitBranch: str('git_branch') ?? str('branch'),
      promptPreview: str('prompt') ?? str('text') ?? str('message') ?? str('task_title'),
    }
  } catch (err) {
    void err
    return empty
  }
}

const ULID_LIKE_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/i
const INLINE_TOOL_RE = /^\[tool:([^\]]+)\]$/i

interface StepSemantics {
  label: string
  tone: 'prompt' | 'llm' | 'tool' | 'plumbing' | 'error'
  inlineTools: string | null
}

function classifyStepSemantics(ev: TraceEventRow, attrs: ParsedAttrs, lang: Locale, t: Messages): StepSemantics {
  const sum = (ev.summary_text || '').trim()
  const hasHumanSum = Boolean(sum && !ULID_LIKE_RE.test(sum))
  const toolMatch = INLINE_TOOL_RE.exec(sum)
  const inlineTools = toolMatch ? toolMatch[1].trim() : null

  if (ev.status === 'error') {
    return { label: formatStepKind(ev.kind, lang), tone: 'error', inlineTools }
  }
  if (ev.kind === 'turn.user') {
    if (hasHumanSum || attrs.promptPreview) {
      return { label: t.events.sem.prompt, tone: 'prompt', inlineTools: null }
    }
    return { label: t.events.sem.toolReturn, tone: 'plumbing', inlineTools: null }
  }
  if (ev.kind === 'turn.assistant') {
    if (inlineTools || attrs.toolName) {
      return { label: t.events.sem.toolCall, tone: 'tool', inlineTools }
    }
    if (hasHumanSum) {
      return { label: t.events.sem.assistant, tone: 'llm', inlineTools: null }
    }
    return { label: t.events.sem.thinking, tone: 'plumbing', inlineTools: null }
  }
  if (ev.kind === 'llm.call') {
    return { label: t.events.sem.llmCall, tone: 'llm', inlineTools: null }
  }
  if (ev.kind.startsWith('tool.')) {
    return { label: formatStepKind(ev.kind, lang), tone: 'tool', inlineTools }
  }
  return { label: formatStepKind(ev.kind, lang), tone: 'plumbing', inlineTools }
}

function humanizeStepDetail(ev: TraceEventRow, attrs: ParsedAttrs, lang: Locale, t: Messages, insideGroup = false): string {
  const sum = (ev.summary_text || '').trim()
  const sem = classifyStepSemantics(ev, attrs, lang, t)
  if (sem.inlineTools) {
    const target = attrs.command ?? attrs.filePath ?? ''
    return singleLine(target ? `${sem.inlineTools} · ${target}` : t.events.sem.callTool(sem.inlineTools), 180)
  }
  if (sum && !ULID_LIKE_RE.test(sum)) {
    const parts: string[] = [sum]
    if (attrs.command && !sum.includes(attrs.command)) parts.push(attrs.command)
    else if (attrs.filePath && !sum.includes(attrs.filePath)) parts.push(attrs.filePath)
    return singleLine(parts.join(' · '), 180)
  }
  if (attrs.toolName) {
    const target = attrs.command ?? attrs.filePath ?? ''
    return singleLine(target ? `${attrs.toolName} · ${target}` : t.events.sem.callTool(attrs.toolName), 180)
  }
  if (attrs.promptPreview) return singleLine(attrs.promptPreview, 180)
  if (ev.kind === 'llm.call' && (ev.model || ev.session_model)) {
    const tokIn = (ev.tokens_in ?? 0) + (ev.tokens_cache_rd ?? 0) + (ev.tokens_cache_wr ?? 0)
    return singleLine(t.events.sem.modelTokens(ev.model || ev.session_model || '', formatTokens(tokIn), formatTokens(ev.tokens_out)), 180)
  }
  if (ev.kind === 'turn.user') return t.events.sem.toolContextReturn
  if (ev.kind === 'turn.assistant') return t.events.sem.internalThinking
  if (!insideGroup && ev.session_title) return singleLine(`${sem.label} · ${ev.session_title}`, 180)
  return sem.label
}

interface AttributedGroup {
  key: string
  project: string | null
  title: string
  sourceApp: string
  vendor: string
  primaryModel: string | null
  models: string[]
  hosts: string[]
  gitBranch: string | null
  cwd: string | null
  sessionId: string | null
  latestTsMs: number
  firstTsMs: number
  errorCount: number
  steps: TraceEventRow[]
  totalTokensIn: number
  totalTokensOut: number
  totalCacheRd: number
  totalCacheWr: number
  cacheHitRate: number | null
  apiCostUsd: number
  estSubCostUsd: number
  totalDurationMs: number
  flowSummary: string
}

const GROUP_STEP_PAGE = 50

function buildFlowSummary(steps: TraceEventRow[], t: Messages): string {
  let prompts = 0
  let llmCalls = 0
  let toolCalls = 0
  for (const s of steps) {
    if (s.kind === 'llm.call') {
      llmCalls += 1
    } else if (s.kind === 'turn.user') {
      const sum = (s.summary_text || '').trim()
      if (sum && !ULID_LIKE_RE.test(sum)) prompts += 1
    } else if (s.kind.startsWith('tool.') || (s.summary_text && s.summary_text.includes('[tool:'))) {
      toolCalls += 1
    }
  }
  const parts: string[] = []
  if (prompts > 0) parts.push(t.events.flowSummary.prompts(prompts))
  if (llmCalls > 0) parts.push(t.events.flowSummary.llm(llmCalls))
  if (toolCalls > 0) parts.push(t.events.flowSummary.tools(toolCalls))
  if (parts.length === 0) parts.push(t.events.flowSummary.steps(steps.length))
  return parts.join(' · ')
}

export function EventStreamPage({ liveEvents, liveConnected, knownHosts, focus, onFocus, resyncTick = 0 }: EventStreamPageProps) {
  const { lang, t } = useI18n()
  const [viewMode, setViewMode] = useState<'grouped' | 'timeline'>('grouped')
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
  const [expandedGroupKey, setExpandedGroupKey] = useState<string | null>(null)
  const [expandedStepId, setExpandedStepId] = useState<string | null>(null)
  const [groupStepLimits, setGroupStepLimits] = useState<Record<string, number>>({})
  const [older, setOlder] = useState<string | null>(null) // the steps before those that are loaded
  const loadGenRef = useRef(0)

  // Explicit jump to a focused session clears any stale search results or conflicting tool/host filters.
  useEffect(() => {
    if (!focus) return
    setSearchQuery('')
    setSearchResults(null)
    setFilterTool('')
    setFilterHost('')
    setFilterStatus('')
  }, [focus?.session_id, focus?.until_ms])

  const readEvents = (cursor: string | null) => yunnaApi.getEvents({
    limit: 250, cursor,
    source_app: focus ? undefined : (filterTool || undefined),
    origin_host: focus ? undefined : (filterHost || undefined),
    status: focus ? undefined : (filterStatus || undefined),
    session_id: focus?.session_id,
  })
  const loadHistory = async () => {
    const gen = ++loadGenRef.current
    setLoading(true)
    try {
      // A session that was opened from a run stands at the end of that run
      const res = await readEvents(focus?.until_ms ? `${focus.until_ms}:${Number.MAX_SAFE_INTEGER}` : null)
      if (gen !== loadGenRef.current) return
      setHistoryEvents(res.events)
      setOlder(res.next_cursor)
      const first = focus && res.events[0]
      if (first) setExpandedGroupKey(`sess:${first.root_session_id || first.session_id}`)
    } finally {
      if (gen === loadGenRef.current) setLoading(false)
    }
  }

  const loadOlder = async () => {
    const gen = ++loadGenRef.current
    const res = await readEvents(older)
    if (gen !== loadGenRef.current) return
    setHistoryEvents(prev => [...prev, ...res.events])
    setOlder(res.next_cursor)
  }

  useEffect(() => {
    void loadHistory()
  }, [filterTool, filterHost, filterStatus, focus, resyncTick])

  const runSearch = async (e: React.FormEvent) => {
    e.preventDefault()
    const q = searchQuery.trim()
    if (!q) {
      setSearchResults(null)
      return
    }
    const gen = ++loadGenRef.current
    onFocus(null) // a search covers all sessions
    setLoading(true)
    try {
      const res = await yunnaApi.searchEvents(q, 180)
      if (gen === loadGenRef.current) setSearchResults(res.events)
    } finally {
      if (gen === loadGenRef.current) setLoading(false)
    }
  }

  const displayedEvents = useMemo(() => {
    if (searchResults !== null) return searchResults
    const byId = new Map<string, TraceEventRow>()
    for (const ev of live) {
      if (filterTool && ev.source_app !== filterTool) continue
      if (filterHost && ev.origin_host !== filterHost) continue
      if (filterStatus && ev.status !== filterStatus) continue
      if (focus && (ev.session_id !== focus.session_id || (focus.until_ms && ev.ts_ms > focus.until_ms))) continue
      byId.set(ev.event_id, ev)
    }
    for (const ev of historyEvents) {
      if (!byId.has(ev.event_id)) byId.set(ev.event_id, ev)
    }
    return [...byId.values()].sort((a, b) => (b.ts_ms || 0) - (a.ts_ms || 0)).slice(0, focus ? undefined : 320)
  }, [searchResults, live, historyEvents, filterTool, filterHost, filterStatus, focus])

  const groups = useMemo((): AttributedGroup[] => {
    if (viewMode !== 'grouped') return []
    const map = new Map<string, {
      key: string
      steps: TraceEventRow[]
      explicitTitle: string | null
      fallbackTitle: string | null
      project: string | null
      sourceApp: string
      modelCounts: Map<string, number>
      provider: string | null
      hosts: Set<string>
      gitBranch: string | null
      cwd: string | null
      sessionId: string | null
    }>()

    for (const ev of displayedEvents) {
      const rootSid = ev.root_session_id && ev.root_session_id !== 'default'
        ? ev.root_session_id
        : (ev.session_id && ev.session_id !== 'default' ? ev.session_id : null)
      const proj = ev.resolved_project ?? ev.project_id ?? null
      const key = rootSid
        ? `sess:${rootSid}`
        : ev.session_id === 'default' && proj
          ? `def:${proj}:${ev.source_app}`
          : `trace:${ev.trace_id}`

      let bucket = map.get(key)
      if (!bucket) {
        bucket = {
          key,
          steps: [],
          explicitTitle: null,
          fallbackTitle: null,
          project: null,
          sourceApp: ev.source_app,
          modelCounts: new Map(),
          provider: ev.provider,
          hosts: new Set(),
          gitBranch: null,
          cwd: null,
          sessionId: rootSid ?? ev.session_id,
        }
        map.set(key, bucket)
      }

      bucket.steps.push(ev)
      if (!bucket.project && proj) bucket.project = proj
      if (!bucket.explicitTitle && ev.session_title) bucket.explicitTitle = ev.session_title
      const sum = (ev.summary_text || '').trim()
      if (!bucket.fallbackTitle && sum && !ULID_LIKE_RE.test(sum) && !sum.startsWith('[tool:')) {
        bucket.fallbackTitle = sum
      }
      const m = ev.model || ev.session_model
      if (m && m !== 'unknown') bucket.modelCounts.set(m, (bucket.modelCounts.get(m) ?? 0) + 1)
      if (!bucket.provider && ev.provider) bucket.provider = ev.provider
      if (ev.origin_host) bucket.hosts.add(ev.origin_host)

      if (!bucket.gitBranch || !bucket.cwd) {
        const attrs = parseEventAttrs(ev.attrs_json)
        if (!bucket.gitBranch && attrs.gitBranch) bucket.gitBranch = attrs.gitBranch
        if (!bucket.cwd && attrs.cwd) bucket.cwd = attrs.cwd
      }
    }

    const out: AttributedGroup[] = []
    for (const b of map.values()) {
      const chronological = [...b.steps].sort((a, c) => (a.ts_ms || 0) - (c.ts_ms || 0))
      const sortedModels = [...b.modelCounts.entries()].sort((a, c) => c[1] - a[1]).map(([m]) => m)
      const primaryModel = sortedModels[0] ?? null
      const vendor = inferVendorLabel(b.provider, primaryModel, b.sourceApp, lang)

      let tokIn = 0
      let tokOut = 0
      let cacheRd = 0
      let cacheWr = 0
      let apiUsd = 0
      let estSubUsd = 0
      let durMs = 0
      let errCnt = 0

      for (const s of chronological) {
        if (s.status === 'error') errCnt += 1
        if (s.billing_source !== 'proxied_dedup') {
          tokIn += s.tokens_in ?? 0
          tokOut += s.tokens_out ?? 0
          cacheRd += s.tokens_cache_rd ?? 0
          cacheWr += s.tokens_cache_wr ?? 0
          if (typeof s.cost_usd === 'number' && s.cost_usd > 0) {
            if (s.billing_source === 'subscription') estSubUsd += s.cost_usd
            else apiUsd += s.cost_usd
          } else if (typeof s.est_cost_usd === 'number' && s.est_cost_usd > 0) {
            if (s.billing_source === 'subscription') estSubUsd += s.est_cost_usd
            else apiUsd += s.est_cost_usd
          }
        }
        if (typeof s.duration_ms === 'number' && s.duration_ms > 0) durMs += s.duration_ms
      }

      const totalInput = tokIn + cacheRd + cacheWr
      const hitRate = totalInput > 0 && (cacheRd > 0 || cacheWr > 0) ? cacheRd / totalInput : null
      const firstStep = chronological[0]
      const lastStep = chronological[chronological.length - 1]
      const sessionLabel = t.common.sessionSuffix(formatToolLabel(b.sourceApp, lang))
      const title = singleLine(
        focus?.title
          || b.explicitTitle
          || b.fallbackTitle
          || (b.project ? `${b.project} · ${sessionLabel}` : sessionLabel),
        110,
      )

      out.push({
        key: b.key,
        project: b.project,
        title,
        sourceApp: b.sourceApp,
        vendor,
        primaryModel,
        models: sortedModels,
        hosts: [...b.hosts],
        gitBranch: b.gitBranch,
        cwd: b.cwd,
        sessionId: b.sessionId,
        firstTsMs: firstStep?.ts_ms ?? 0,
        latestTsMs: lastStep?.ts_ms ?? 0,
        errorCount: errCnt,
        steps: chronological,
        totalTokensIn: totalInput,
        totalTokensOut: tokOut,
        totalCacheRd: cacheRd,
        totalCacheWr: cacheWr,
        cacheHitRate: hitRate,
        apiCostUsd: apiUsd,
        estSubCostUsd: estSubUsd,
        totalDurationMs: durMs,
        flowSummary: buildFlowSummary(chronological, t),
      })
    }

    return out.sort((a, c) => c.latestTsMs - a.latestTsMs)
  }, [displayedEvents, viewMode, focus, lang, t])

  const toolOptions = useMemo(() => {
    const set = new Set<string>(['claude_code', 'codex_cli', 'kimi_cli', 'pi_cli', 'antigravity'])
    for (const ev of historyEvents) {
      if (ev.source_app) set.add(ev.source_app)
    }
    return [...set]
  }, [historyEvents])

  return (
    <div className="events-page min-w-0 space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <h1 className="shrink-0 text-20 font-semibold tracking-tight text-foreground">{t.events.title}</h1>
          <span className="font-mono text-11 text-muted-foreground">
            {paused ? t.events.paused : liveConnected ? t.events.live : t.events.reconnecting}
            {' · '}
            {viewMode === 'grouped' ? t.events.groupedCount(groups.length, displayedEvents.length, Boolean(focus && older)) : t.events.timelineCount(displayedEvents.length)}
          </span>
          {focus && <button type="button" onClick={() => onFocus(null)} aria-label={t.events.showAllSessions} title={singleLine(focus.title, 200)}
            className="inline-flex min-w-0 max-w-xs items-center gap-1.5 self-center rounded-full border border-primary/40 bg-primary/10 px-2.5 py-0.5 text-11 text-foreground hover:bg-primary/20">
            <span className="truncate">{singleLine(focus.title, 60) || t.events.singleSession}</span>
            {focus.until_ms !== null && <span className="shrink-0 font-mono text-muted-foreground">{t.events.untilClock(dayClock(focus.until_ms, Date.now(), undefined, lang))}</span>}
            <X className="h-3 w-3 shrink-0" />
          </button>}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-md border border-border bg-card p-0.5 text-12" role="group" aria-label={t.events.viewAria}>
            <button
              type="button"
              aria-pressed={viewMode === 'grouped'}
              onClick={() => setViewMode('grouped')}
              className={`rounded px-2.5 py-1 transition-colors ${
                viewMode === 'grouped' ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {t.events.viewGrouped}
            </button>
            <button
              type="button"
              aria-pressed={viewMode === 'timeline'}
              onClick={() => setViewMode('timeline')}
              className={`rounded px-2.5 py-1 transition-colors ${
                viewMode === 'timeline' ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {t.events.viewTimeline}
            </button>
          </div>

          <button
            type="button"
            onClick={() => setFrozen(paused ? null : liveEvents)}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-12 font-medium text-foreground hover:bg-secondary"
          >
            {paused ? <Play className="h-3.5 w-3.5 text-ok" /> : <Pause className="h-3.5 w-3.5 text-primary" />}
            <span>{paused ? t.events.resume : t.events.pause}</span>
          </button>
          <button
            type="button"
            onClick={() => void loadHistory()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-12 font-medium text-foreground hover:bg-secondary"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>{t.common.refresh}</span>
          </button>
        </div>
      </div>

      {/* Filters & FTS Search */}
      <div className="event-filters grid min-w-0 items-center gap-2 rounded-lg border border-border bg-card p-3">
        <form onSubmit={runSearch} className="relative min-w-0">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
          <input
            value={searchQuery}
            onChange={e => {
              setSearchQuery(e.target.value)
              if (!e.target.value.trim()) setSearchResults(null)
            }}
            aria-label={t.events.searchAria}
            placeholder={t.events.searchPlaceholder}
            className="w-full rounded-md border border-border bg-background py-1.5 pl-8 pr-8 text-12 text-foreground placeholder:text-muted-foreground focus:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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

        <SelectPopover
          ariaLabel={t.events.filterTool}
          value={filterTool}
          onChange={setFilterTool}
          options={[
            { value: '', label: t.events.allTools },
            ...toolOptions.map(tl => ({ value: tl, label: singleLine(formatToolLabel(tl, lang), 32) })),
          ]}
        />

        <SelectPopover
          ariaLabel={t.events.filterHost}
          value={filterHost}
          onChange={setFilterHost}
          options={[
            { value: '', label: t.events.allHosts },
            ...knownHosts.map(h => ({ value: h, label: singleLine(h, 32) })),
          ]}
        />

        <SelectPopover
          ariaLabel={t.events.filterStatus}
          value={filterStatus}
          onChange={setFilterStatus}
          alignRight
          options={[
            { value: '', label: t.events.allStatus },
            { value: 'ok', label: t.events.statusOk },
            { value: 'error', label: t.events.statusError },
          ]}
        />
      </div>

      {/* Main Content: Grouped Attribution Cards vs Raw Timeline */}
      {displayedEvents.length === 0 ? (
        <div className="rounded-lg border border-border bg-card px-6 py-10 text-center text-13 text-muted-foreground">
          {searchResults !== null ? t.events.noSearchHits : t.events.noEvents}
        </div>
      ) : viewMode === 'grouped' ? (
        <div className="space-y-2.5" role="list" aria-label={t.events.groupsAria}>
          {groups.map(group => {
            const open = expandedGroupKey === group.key
            const limit = groupStepLimits[group.key] ?? GROUP_STEP_PAGE
            const hiddenCount = Math.max(0, group.steps.length - limit)
            const visibleSteps = hiddenCount > 0 ? group.steps.slice(hiddenCount) : group.steps
            const hasErr = group.errorCount > 0

            return (
              <div key={group.key} role="listitem" className="overflow-hidden rounded-xl border border-border bg-card">
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setExpandedGroupKey(cur => (cur === group.key ? null : group.key))}
                  className="flex w-full min-w-0 flex-col gap-1.5 px-4 py-3 text-left transition-colors hover:bg-secondary/35"
                >
                  {/* Top Attribution Line: Title + Project + Vendor + Model + Cost/Time */}
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      {open ? (
                        <ChevronDown size={14} className="shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronRight size={14} className="shrink-0 text-muted-foreground" />
                      )}
                      <span className={`shrink-0 text-12 ${hasErr ? 'text-destructive' : 'text-ok'}`} aria-hidden="true">
                        {hasErr ? '✕' : '✓'}
                      </span>
                      {group.project && (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded bg-secondary px-2 py-0.5 text-11 font-medium text-foreground">
                          <FolderGit2 className="h-3 w-3 text-muted-foreground" />
                          {singleLine(group.project, 28)}
                        </span>
                      )}
                      <span className="min-w-0 flex-1 truncate text-13 font-semibold text-foreground" title={group.title}>
                        {group.title}
                      </span>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <span className="rounded bg-secondary/75 px-2 py-0.5 text-11 font-medium text-muted-foreground">
                        {group.vendor}
                      </span>
                      <VendorBadge sourceApp={group.sourceApp} compact />
                      {group.primaryModel && (
                        <span
                          className="max-w-[190px] truncate rounded border border-border bg-background/70 px-2 py-0.5 font-mono text-11 text-foreground"
                          title={group.models.join(' · ')}
                        >
                          {group.primaryModel}
                          {group.models.length > 1 ? ` +${group.models.length - 1}` : ''}
                        </span>
                      )}
                      <time className="font-mono text-11 tabular-nums text-muted-foreground">
                        {formatClock(group.latestTsMs)}
                      </time>
                    </div>
                  </div>

                  {/* Second Metadata Line: Steps + Flow + Host + Cache + Spend/Tokens */}
                  <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 pl-6 text-11 text-muted-foreground">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-foreground/85">{t.events.stepsCount(group.steps.length, Boolean(focus && older))}</span>
                      <span>·</span>
                      <span>{group.flowSummary}</span>
                      {hasErr && <span className="text-destructive">· {t.events.errorSteps(group.errorCount)}</span>}
                      {group.hosts.length > 0 && (
                        <span className="inline-flex items-center gap-1 rounded bg-secondary/65 px-1.5 py-0.5 font-mono">
                          <Laptop className="h-3 w-3" />
                          {group.hosts.join(' / ')}
                        </span>
                      )}
                      {group.gitBranch && (
                        <span className="rounded bg-secondary/65 px-1.5 py-0.5 font-mono">{singleLine(group.gitBranch, 28)}</span>
                      )}
                    </div>

                    <div className="flex items-center gap-3 font-mono tabular-nums">
                      {group.cacheHitRate !== null && (
                        <span>{t.events.hit} <b className="text-foreground">{formatPercent(group.cacheHitRate)}</b></span>
                      )}
                      {group.totalTokensIn + group.totalTokensOut > 0 && (
                        <span>{formatTokens(group.totalTokensIn + group.totalTokensOut)} {t.common.tokenUnit}</span>
                      )}
                      {group.apiCostUsd > 0 && (
                        <span className="text-ledger-api">{formatUsd(group.apiCostUsd)}</span>
                      )}
                      {group.estSubCostUsd > 0 && (
                        <span className="text-ledger-sub">≈{formatUsd(group.estSubCostUsd)}</span>
                      )}
                    </div>
                  </div>
                </button>

                {/* Detailed Chronological Step Breakdown */}
                {open && (
                  <div className="border-t border-border bg-background/55 px-4 py-3 space-y-3">
                    {/* Group Attribution Summary Header */}
                    <div className="grid grid-cols-2 gap-2 rounded-lg border border-border/70 bg-card/80 px-3.5 py-2.5 font-mono text-11 tabular-nums sm:grid-cols-4">
                      <div>
                        <span className="text-muted-foreground">{t.events.timeSpan} </span>
                        <span className="text-foreground">{formatClock(group.firstTsMs)} – {formatClock(group.latestTsMs)}</span>
                      </div>
                      <div>
                        <span className="text-muted-foreground">{t.events.models} </span>
                        <span className="text-foreground">{group.models.join(', ') || '—'}</span>
                      </div>
                      <div>
                        <span className="text-muted-foreground">{t.events.inCacheRd} </span>
                        <span className="text-foreground">{formatTokens(group.totalTokensIn)} / {formatTokens(group.totalCacheRd)}</span>
                      </div>
                      <div>
                        <span className="text-muted-foreground">{t.events.outDur} </span>
                        <span className="text-foreground">{formatTokens(group.totalTokensOut)} / {group.totalDurationMs > 0 ? formatDurationMs(group.totalDurationMs) : '—'}</span>
                      </div>
                      {group.cwd && (
                        <div className="col-span-2 truncate text-muted-foreground sm:col-span-4" title={group.cwd}>
                          {t.events.cwd} <span className="text-foreground/90">{group.cwd}</span>
                        </div>
                      )}
                    </div>

                    {(hiddenCount > 0 || (focus && older)) && (
                      <button
                        type="button"
                        onClick={() => {
                          setGroupStepLimits(prev => ({ ...prev, [group.key]: limit + GROUP_STEP_PAGE }))
                          if (focus && older && hiddenCount <= GROUP_STEP_PAGE) void loadOlder()
                        }}
                        className="w-full rounded-md border border-border bg-card py-1.5 text-center text-12 text-muted-foreground hover:bg-secondary hover:text-foreground"
                      >
                        {focus && older ? t.events.showOlder : t.events.showOlderCount(Math.min(GROUP_STEP_PAGE, hiddenCount), hiddenCount)}
                      </button>
                    )}

                    <div className="divide-y divide-border/60 border-t border-border/60">
                      {visibleSteps.map((step, idx) => (
                        <DetailedStepCard
                          key={step.event_id}
                          ev={step}
                          stepNumber={hiddenCount + idx + 1}
                          totalSteps={group.steps.length}
                          groupPrimaryModel={group.primaryModel}
                          groupPrimaryHost={group.hosts.length === 1 ? group.hosts[0] : null}
                          open={expandedStepId === step.event_id}
                          onToggle={setExpandedStepId}
                        />
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border border-border bg-card divide-y divide-border">
          {displayedEvents.map(ev => (
            <EventRow key={ev.event_id} ev={ev} open={expandedStepId === ev.event_id} toggle={setExpandedStepId} />
          ))}
        </div>
      )}
    </div>
  )
}

const DetailedStepCard = memo(function DetailedStepCard({
  ev,
  stepNumber,
  totalSteps,
  groupPrimaryModel = null,
  groupPrimaryHost = null,
  open,
  onToggle,
}: {
  ev: TraceEventRow
  stepNumber: number
  totalSteps: number
  groupPrimaryModel?: string | null
  groupPrimaryHost?: string | null
  open: boolean
  onToggle: (id: string | null) => void
}) {
  const { lang, t } = useI18n()
  const attrs = useMemo(() => parseEventAttrs(ev.attrs_json), [ev.attrs_json])
  const sem = useMemo(() => classifyStepSemantics(ev, attrs, lang, t), [ev, attrs, lang, t])
  const detail = useMemo(() => humanizeStepDetail(ev, attrs, lang, t, true), [ev, attrs, lang, t])
  const model = ev.model || ev.session_model
  const vendor = inferVendorLabel(ev.provider, model, ev.source_app, lang)
  const showStepModel = Boolean(model && model !== groupPrimaryModel)
  const showStepHost = Boolean(ev.origin_host && ev.origin_host !== groupPrimaryHost)
  const cost = (typeof ev.cost_usd === 'number' && ev.cost_usd > 0) ? ev.cost_usd : (ev.est_cost_usd ?? null)
  const isSub = ev.billing_source === 'subscription'
  const hasUsage = Boolean(ev.tokens_in || ev.tokens_out || ev.tokens_cache_rd || ev.tokens_cache_wr || ev.duration_ms || cost)
  const badgeTool = attrs.toolName || sem.inlineTools
  const toneClass = sem.tone === 'error'
    ? 'text-destructive'
    : sem.tone === 'prompt'
      ? 'text-primary'
      : sem.tone === 'llm'
        ? 'text-ok'
        : sem.tone === 'tool'
          ? 'text-foreground'
          : 'text-muted-foreground'

  return (
    <div className={`transition-colors ${open ? 'bg-card/85' : 'hover:bg-card/55'}`}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onToggle(open ? null : ev.event_id)}
        className="flex w-full min-w-0 flex-col gap-1 px-2 py-2.5 text-left text-12"
      >
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {open ? <ChevronDown size={13} className="shrink-0 text-muted-foreground" /> : <ChevronRight size={13} className="shrink-0 text-muted-foreground" />}
            <span className="shrink-0 font-mono text-11 tabular-nums text-muted-foreground">
              #{stepNumber}/{totalSteps}
            </span>
            <time className="shrink-0 font-mono text-11 tabular-nums text-muted-foreground">{formatClock(ev.ts_ms)}</time>
            <span className={`shrink-0 text-11 font-semibold ${toneClass}`}>
              {sem.label}
            </span>
            <span className="shrink-0 font-mono text-10 text-muted-foreground">{ev.kind}</span>
            {badgeTool && (
              <span className="rounded bg-primary/15 px-1.5 py-0.5 font-mono text-10 font-medium text-primary">
                {singleLine(badgeTool, 36)}
              </span>
            )}
          </div>

          {(showStepModel || showStepHost) && (
            <div className="flex shrink-0 flex-wrap items-center gap-2 font-mono text-11 tabular-nums text-muted-foreground">
              {showStepModel && <span>{vendor}</span>}
              {showStepModel && model && <span className="text-foreground/90">{singleLine(model, 36)}</span>}
              {showStepHost && ev.origin_host && <span className="rounded bg-secondary px-1.5 py-0.5 text-10">{ev.origin_host}</span>}
            </div>
          )}
        </div>

        <div className="min-w-0 truncate pl-5 text-12 text-foreground" title={detail}>
          {detail}
        </div>

        {hasUsage && (
          <div className="flex flex-wrap items-center gap-3 pl-5 font-mono text-11 tabular-nums text-muted-foreground">
            {ev.duration_ms != null && <span>{t.events.dur} {formatDurationMs(ev.duration_ms)}</span>}
            {ev.tokens_in != null && <span>{t.events.netIn} {formatTokens(ev.tokens_in)}</span>}
            {ev.tokens_cache_rd != null && ev.tokens_cache_rd > 0 && (
              <span className="text-ok">{t.events.cacheRd} {formatTokens(ev.tokens_cache_rd)}</span>
            )}
            {ev.tokens_cache_wr != null && ev.tokens_cache_wr > 0 && (
              <span>{t.events.cacheWr} {formatTokens(ev.tokens_cache_wr)}</span>
            )}
            {ev.tokens_out != null && (
              <span>
                {t.events.out} {formatTokens(ev.tokens_out)}
                {ev.tokens_reasoning ? ` (${t.events.reasoning(formatTokens(ev.tokens_reasoning))})` : ''}
              </span>
            )}
            {cost !== null && (
              <span className={isSub ? 'text-ledger-sub' : 'text-ledger-api'}>
                {isSub ? `≈${formatUsd(cost)}` : formatUsd(cost)}
              </span>
            )}
          </div>
        )}
      </button>

      {open && <RawEventPayload ev={ev} />}
    </div>
  )
})

function RawEventPayload({ ev }: { ev: TraceEventRow }) {
  const { lang, t } = useI18n()
  const formattedJson = useMemo(() => {
    if (!ev.attrs_json || ev.attrs_json === '{}') return null
    try {
      return JSON.stringify(JSON.parse(ev.attrs_json), null, 2)
    } catch (err) {
      void err
      return ev.attrs_json.replace(/\r\n?/g, '\n')
    }
  }, [ev.attrs_json])

  return (
    <div className="event-detail min-w-0 border-t border-border/60 bg-background/70 px-4 py-3 font-mono text-11">
      <div className="event-fields grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-4">
        <div>{t.events.vendor} {inferVendorLabel(ev.provider, ev.model || ev.session_model, ev.source_app, lang)}</div>
        <div>{t.events.model} {singleLine(ev.model || ev.session_model, 120) || '—'}</div>
        <div>{t.events.billing} {ev.billing_source === 'subscription' ? t.common.subEqv : ev.billing_source === 'api' ? t.common.apiPaid : (singleLine(ev.billing_source, 48) || '—')}</div>
        <div>{t.events.project} {singleLine(ev.resolved_project || ev.project_id, 120) || '—'}</div>
        <div>{t.events.netInFull} {formatTokens(ev.tokens_in)}</div>
        <div>{t.events.cacheRd} {formatTokens(ev.tokens_cache_rd)}</div>
        <div>{t.events.cacheWr} {formatTokens(ev.tokens_cache_wr)}</div>
        <div>{t.events.outReasoning} {formatTokens(ev.tokens_out)} / {formatTokens(ev.tokens_reasoning)}</div>
      </div>
      <dl className="event-ids mt-3 grid min-w-0 gap-x-3 gap-y-1 text-muted-foreground">
        {(['trace_id', 'span_id', 'parent_span_id', 'session_id'] as const).map(field => (
          <div key={field} className="contents">
            <dt>{field}</dt>
            <dd>{singleLine(ev[field], 320) || '—'}</dd>
          </div>
        ))}
      </dl>
      {formattedJson && (
        <pre className="event-attrs mt-3 min-w-0 rounded bg-secondary/70 p-3 font-mono text-10 text-foreground">
          {formattedJson}
        </pre>
      )}
    </div>
  )
}

const EventRow = memo(function EventRow({ ev, open, toggle }: {
  ev: TraceEventRow; open: boolean; toggle: (id: string | null) => void
}) {
  const { lang, t } = useI18n()
  const attrs = useMemo(() => parseEventAttrs(ev.attrs_json), [ev.attrs_json])
  const sem = useMemo(() => classifyStepSemantics(ev, attrs, lang, t), [ev, attrs, lang, t])
  const detail = useMemo(() => humanizeStepDetail(ev, attrs, lang, t, false), [ev, attrs, lang, t])
  const titlePrefix = ev.session_title ? `${singleLine(ev.session_title, 42)} · ` : ''
  const summary = singleLine(`${titlePrefix}${detail}`, 180)
  const kindLabel = sem.label
  const cost = (typeof ev.cost_usd === 'number' && ev.cost_usd > 0) ? ev.cost_usd : (ev.est_cost_usd ?? null)
  return (
    <div className="min-w-0 transition-colors hover:bg-secondary/35">
      <button className="event-row text-left text-12" type="button" aria-expanded={open}
        onClick={() => toggle(open ? null : ev.event_id)}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <time className="font-mono text-11 tabular-nums text-muted-foreground">{formatClock(ev.ts_ms)}</time>
        <VendorBadge sourceApp={ev.source_app} compact />
        <span className="truncate font-mono text-11 text-muted-foreground">{singleLine(ev.origin_host || 'local', 48)}</span>
        <span title={ev.kind} className={`event-kind truncate text-11 font-medium ${ev.status === 'error' ? 'text-destructive' : 'text-ok'}`}>
          {kindLabel}
        </span>
        <span className="event-summary truncate" title={summary}>{summary}</span>
        <span className="event-ledger font-mono text-11 tabular-nums">
          <span className="truncate text-muted-foreground">
            {ev.tokens_cache_rd ? `${t.events.cacheShort} ${formatTokens(ev.tokens_cache_rd)}` : formatTokens(ev.tokens_in)}
          </span>
          <span className="truncate">{cost !== null ? (ev.billing_source === 'subscription' ? `≈${formatUsd(cost)}` : formatUsd(cost)) : '—'}</span>
        </span>
      </button>

      {open && <RawEventPayload ev={ev} />}
    </div>
  )
})
