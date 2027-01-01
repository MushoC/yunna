import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, DatabaseZap, FolderGit2, Info, RefreshCw } from 'lucide-react'
import { formatPercent, formatTokens, formatUsd } from '../lib/format'
import { displayProject, useI18n } from '../lib/i18n'
import { yunnaApi, type CacheBucketMetrics, type UsageCacheResponse } from '../lib/stream-client'
import { VendorBadge } from './VendorMark'

const DAY_CHOICES = [7, 30, 90] as const

type LineMetricId = 'hit' | 'tokens' | 'savings'
type DayRow = CacheBucketMetrics & { day: string }

const TOP_FAMILIES_LIMIT = 6
const MIN_CHART_WIDTH = 440

function DailyLineChart({ rows, metric }: { rows: DayRow[]; metric: LineMetricId }) {
  const { t } = useI18n()
  const [activeIdx, setActiveIdx] = useState<number | null>(null)

  const container = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(MIN_CHART_WIDTH)

  // Only the plot spans the available width. Text, markers and strokes stay in CSS pixels.
  useEffect(() => {
    if (!container.current) return
    const observer = new ResizeObserver(([entry]) => {
      setWidth(Math.max(MIN_CHART_WIDTH, Math.floor(entry.contentRect.width)))
    })
    observer.observe(container.current)
    return () => observer.disconnect()
  }, [])

  const valueOf = (r: DayRow): number => {
    if (metric === 'hit') return r.cache_hit_rate !== null ? r.cache_hit_rate * 100 : 0
    if (metric === 'tokens') return r.total_input_tokens
    return Math.max(0, r.net_savings_usd ?? 0)
  }

  const formatTick = (val: number): string => {
    if (metric === 'hit') return `${val.toFixed(0)}%`
    if (metric === 'tokens') return formatTokens(val)
    return val === 0 ? '$0' : formatUsd(val, { allowZero: true })
  }

  const chart = useMemo(() => {
    const W = width
    const H = 196
    const padR = 20
    const padT = 16
    const padB = 30
    const plotH = H - padT - padB

    const rawValues = rows.map(valueOf)
    const rawMin = Math.min(...rawValues)
    const rawMax = Math.max(...rawValues)
    const minV = metric === 'hit' ? Math.max(0, Math.floor((rawMin - 4) / 5) * 5) : 0
    const maxV = metric === 'hit'
      ? Math.min(100, Math.max(minV + 5, Math.ceil((rawMax + 1) / 5) * 5))
      : Math.max(1, rawMax * 1.1)
    const spanV = Math.max(0.0001, maxV - minV)
    const padL = Math.max(58, formatTick(maxV).length * 7 + 10)
    const plotW = W - padL - padR

    const pts = rows.map((row, i) => {
      const ratioX = rows.length <= 1 ? 0.5 : i / (rows.length - 1)
      const val = rawValues[i] ?? 0
      const ratioY = Math.max(0, Math.min(1, (val - minV) / spanV))
      return {
        row,
        val,
        x: padL + ratioX * plotW,
        y: padT + (1 - ratioY) * plotH,
      }
    })

    const lineD = pts
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
      .join(' ')
    const first = pts[0]
    const last = pts[pts.length - 1]
    const areaD = first && last
      ? `${lineD} L ${last.x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${first.x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
      : ''

    const ticks = [0, 0.5, 1].map(t => ({
      val: minV + t * spanV,
      y: padT + (1 - t) * plotH,
    }))

    return { W, H, padL, padR, padT, padB, plotH, pts, lineD, areaD, ticks }
  }, [rows, metric, width])

  const current = chart.pts[activeIdx ?? chart.pts.length - 1] ?? null
  const strokeColor = metric === 'tokens' ? 'hsl(var(--primary))' : 'hsl(var(--ok))'

  return (
    <div className="space-y-2">
      {current && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-secondary/45 px-3 py-1.5 font-mono text-11">
          <span className="font-medium text-foreground">{current.row.day}</span>
          <div className="flex flex-wrap items-center gap-3 text-muted-foreground">
            <span>{t.usage.dayHit} <b className="text-foreground">{formatPercent(current.row.cache_hit_rate)}</b></span>
            <span>{t.usage.dayTotalIn} <b className="text-foreground">{formatTokens(current.row.total_input_tokens)}</b></span>
            <span>{t.usage.cacheRd} {formatTokens(current.row.tokens_cache_rd)}</span>
            {current.row.net_savings_usd !== null && (
              <span className="text-ok">{t.usage.saved(formatUsd(current.row.net_savings_usd))}</span>
            )}
            {current.row.sub_cost_usd > 0 && (
              <span className="text-ledger-sub">{t.usage.dayEqv} ≈{formatUsd(current.row.sub_cost_usd)}</span>
            )}
          </div>
        </div>
      )}

      <div ref={container} className="min-w-0 overflow-x-auto">
        <svg
          width={chart.W}
          height={chart.H}
          className="block select-none"
          role="img"
          aria-label={t.usage.chartAria}
          onMouseLeave={() => setActiveIdx(null)}
        >
          <defs>
            <linearGradient id={`yunna-trend-fill-${metric}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={strokeColor} stopOpacity="0.26" />
              <stop offset="100%" stopColor={strokeColor} stopOpacity="0.01" />
            </linearGradient>
          </defs>

          {chart.ticks.map((tk, i) => (
            <g key={i}>
              <line
                x1={chart.padL}
                x2={chart.W - chart.padR}
                y1={tk.y}
                y2={tk.y}
                stroke="hsl(var(--border))"
                strokeDasharray={i === 0 ? undefined : '3 3'}
                strokeWidth="1"
              />
              <text
                x={chart.padL - 8}
                y={tk.y + 4}
                textAnchor="end"
                fill="hsl(var(--muted-foreground))"
                fontSize="11"
                fontFamily="JetBrains Mono, monospace"
              >
                {formatTick(tk.val)}
              </text>
            </g>
          ))}

          {chart.areaD && <path d={chart.areaD} fill={`url(#yunna-trend-fill-${metric})`} />}
          {chart.lineD && (
            <path
              d={chart.lineD}
              fill="none"
              stroke={strokeColor}
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}

          {current && (
            <line
              x1={current.x}
              x2={current.x}
              y1={chart.padT}
              y2={chart.padT + chart.plotH}
              stroke={strokeColor}
              strokeOpacity="0.35"
              strokeDasharray="2 2"
            />
          )}

          {chart.pts.map((p, i) => {
            // Reserve space for the final MM-DD label at the 440px minimum.
            const last = chart.pts.length - 1
            const showLabel = i === last || ((last < 8 || i % 2 === 0) && chart.pts[last].x - p.x >= 38)
            const isSelected = (activeIdx ?? chart.pts.length - 1) === i
            return (
              <g
                key={p.row.day}
                className="cursor-pointer"
                onMouseEnter={() => setActiveIdx(i)}
                onClick={() => setActiveIdx(i)}
              >
                <rect
                  x={p.x - 16}
                  y={chart.padT}
                  width="32"
                  height={chart.plotH + 24}
                  fill="transparent"
                />
                <circle
                  cx={p.x}
                  cy={p.y}
                  r={isSelected ? 4.5 : 3}
                  fill={isSelected ? strokeColor : 'hsl(var(--card))'}
                  stroke={strokeColor}
                  strokeWidth="2"
                />
                {showLabel && (
                  <text
                    x={p.x}
                    y={chart.H - 8}
                    textAnchor="middle"
                    fill={isSelected ? 'hsl(var(--foreground))' : 'hsl(var(--muted-foreground))'}
                    fontSize="11"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {p.row.day.slice(5)}
                  </text>
                )}
              </g>
            )
          })}
        </svg>
      </div>
    </div>
  )
}

export const UsageCachePage = memo(function UsageCachePage() {
  const { lang, t } = useI18n()
  const [days, setDays] = useState(30)
  const [data, setData] = useState<UsageCacheResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [refreshingPrice, setRefreshingPrice] = useState(false)
  const [trendMode, setTrendMode] = useState<'line' | 'bars'>('line')
  const [lineMetric, setLineMetric] = useState<LineMetricId>('hit')
  const [modelView, setModelView] = useState<'family' | 'raw'>('family')
  const [showAllModels, setShowAllModels] = useState(false)
  const [expandedFamilies, setExpandedFamilies] = useState<Record<string, boolean>>({})

  const load = async (targetDays = days, targetLang = lang) => {
    setLoading(true)
    try {
      const res = await yunnaApi.getUsageSummary(targetDays, undefined, targetLang)
      setData(res)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load(days, lang)
  }, [days, lang])

  const handleRefreshPricing = async () => {
    setRefreshingPrice(true)
    try {
      await yunnaApi.refreshPricing()
      await load(days, lang)
    } finally {
      setRefreshingPrice(false)
    }
  }

  const lineMetrics: ReadonlyArray<{ id: LineMetricId; label: string }> = [
    { id: 'hit', label: t.usage.metricHit },
    { id: 'tokens', label: t.usage.metricTokens },
    { id: 'savings', label: t.usage.metricSavings },
  ]

  const totals = data?.totals
  const families = data?.by_model_family ?? []
  const rawModels = data?.by_model ?? []
  const recentDays = useMemo(() => (data?.by_day ?? []).slice(-14), [data])
  const maxProjSpend = useMemo(
    () => Math.max(0.01, ...(data?.by_project ?? []).map(p => Math.max(p.api_cost_usd, p.sub_cost_usd))),
    [data],
  )

  const visibleFamilies = showAllModels ? families : families.slice(0, TOP_FAMILIES_LIMIT)
  const hiddenFamilyCount = Math.max(0, families.length - TOP_FAMILIES_LIMIT)
  const visibleRaw = showAllModels ? rawModels : rawModels.slice(0, 8)
  const hiddenRawCount = Math.max(0, rawModels.length - 8)

  return (
    <div className="space-y-5">
      {/* Clean Header (Zero Lecture Subtitle) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-20 font-semibold tracking-tight text-foreground">{t.usage.title}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-md border border-border bg-card p-0.5">
            {DAY_CHOICES.map(d => (
              <button
                key={d}
                onClick={() => setDays(d)}
                className={`rounded px-2.5 py-1 text-12 transition-colors ${
                  days === d
                    ? 'bg-secondary font-medium text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {t.usage.days(d)}
              </button>
            ))}
          </div>
          <button
            onClick={() => void handleRefreshPricing()}
            disabled={refreshingPrice}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-12 font-medium text-foreground hover:bg-secondary"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshingPrice ? 'animate-spin' : ''}`} />
            <span>{t.usage.refreshPrices}</span>
          </button>
        </div>
      </div>

      {/* Concise 3-Card Summary */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-lg border border-border bg-card px-4 py-3.5">
          <div className="flex items-center gap-2 text-12 font-medium text-ledger-api">
            <span className="inline-block h-2.5 w-2.5 rounded-sm bg-ledger-api" />
            <span>{t.common.apiPaid}</span>
          </div>
          <div className="mt-1.5 font-mono text-20 font-semibold tabular-nums text-ledger-api">
            {formatUsd(totals?.api_cost_usd)}
          </div>
        </div>

        <div className="rounded-lg border border-border bg-card px-4 py-3.5">
          <div className="flex items-center gap-2 text-12 font-medium text-ledger-sub">
            <span className="inline-block h-2.5 w-2.5 rounded-sm border-2 border-ledger-sub bg-transparent" />
            <span>{t.common.subEqv}</span>
          </div>
          <div className="mt-1.5 font-mono text-20 font-semibold tabular-nums text-ledger-sub">
            {totals?.sub_cost_usd ? `≈${formatUsd(totals.sub_cost_usd)}` : '—'}
          </div>
        </div>

        <div className="rounded-lg border border-border bg-card px-4 py-3.5">
          <div className="flex items-center gap-1.5 text-12 font-medium text-ok">
            <DatabaseZap className="h-3.5 w-3.5" />
            <span>{t.usage.cacheHit}</span>
          </div>
          <div className="mt-1.5 flex flex-wrap items-baseline gap-2.5 font-mono tabular-nums">
            <span className="text-20 font-semibold text-foreground">
              {formatPercent(totals?.cache_hit_rate)}
            </span>
            {totals?.net_savings_usd != null && (
              <span className="whitespace-nowrap text-13 font-medium text-ok">
                {t.usage.saved(formatUsd(totals.net_savings_usd))}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Insights Strip */}
      {data?.insights && data.insights.length > 0 && (
        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
          {data.insights.map((ins, i) => (
            <div key={i} className="flex items-start gap-2.5 rounded-lg border border-border bg-card/80 px-3.5 py-2.5 text-12">
              {ins.kind === 'warn' ? (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-quota-warn" />
              ) : ins.kind === 'savings' ? (
                <DatabaseZap className="mt-0.5 h-4 w-4 shrink-0 text-ok" />
              ) : (
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-info" />
              )}
              <div className="min-w-0">
                <div className="font-medium text-foreground">{ins.title}</div>
                <div className="mt-0.5 font-mono text-11 tabular-nums text-muted-foreground">{ins.detail}</div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Daily Trend: Line Chart / Stacked Bars Toggle */}
      <div className="rounded-lg border border-border bg-card p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-13 font-semibold text-foreground">{t.usage.dailyTrend}</h2>
            {trendMode === 'bars' ? (
              <div className="flex flex-wrap items-center gap-3 text-11 text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-sm bg-ok" /> {t.usage.cacheRd} {formatTokens(totals?.tokens_cache_rd)}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-sm bg-primary" /> {t.usage.cacheWr} {formatTokens(totals?.tokens_cache_wr)}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-sm bg-muted-foreground/50" /> {t.usage.miss} {formatTokens(totals?.tokens_in)}
                </span>
              </div>
            ) : (
              <div className="inline-flex rounded-md border border-border bg-background p-0.5 text-11">
                {lineMetrics.map(m => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setLineMetric(m.id)}
                    className={`rounded px-2 py-0.5 ${
                      lineMetric === m.id ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="inline-flex rounded-md border border-border bg-background p-0.5 text-11" role="group" aria-label={t.usage.chartViewAria}>
            <button
              type="button"
              onClick={() => setTrendMode('line')}
              aria-pressed={trendMode === 'line'}
              className={`rounded px-2.5 py-1 ${trendMode === 'line' ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
            >
              {t.usage.chartLine}
            </button>
            <button
              type="button"
              onClick={() => setTrendMode('bars')}
              aria-pressed={trendMode === 'bars'}
              className={`rounded px-2.5 py-1 ${trendMode === 'bars' ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
            >
              {t.usage.chartBars}
            </button>
          </div>
        </div>

        {loading && !data ? (
          <div className="py-8 text-center text-12 text-muted-foreground">{t.usage.loading}</div>
        ) : !recentDays.length ? (
          <div className="py-8 text-center text-12 text-muted-foreground">{t.usage.noData}</div>
        ) : trendMode === 'line' ? (
          <DailyLineChart rows={recentDays} metric={lineMetric} />
        ) : (
          <div className="space-y-2">
            {recentDays.map(row => {
              const total = Math.max(1, row.total_input_tokens)
              const rdPct = (row.tokens_cache_rd / total) * 100
              const wrPct = (row.tokens_cache_wr / total) * 100
              const inPct = (row.tokens_in / total) * 100
              return (
                <div key={row.day} className="grid grid-cols-[84px_minmax(0,1fr)_56px] items-center gap-3 font-mono text-11 tabular-nums sm:grid-cols-[88px_minmax(0,1fr)_58px_88px]">
                  <span className="text-muted-foreground">{row.day}</span>
                  <div className="flex h-3.5 overflow-hidden rounded bg-secondary">
                    {rdPct > 0 && <div className="bg-ok/85" style={{ width: `${rdPct}%` }} title={`${t.usage.cacheRd} ${formatTokens(row.tokens_cache_rd)}`} />}
                    {wrPct > 0 && <div className="bg-primary/80" style={{ width: `${wrPct}%` }} title={`${t.usage.cacheWr} ${formatTokens(row.tokens_cache_wr)}`} />}
                    {inPct > 0 && <div className="bg-muted-foreground/45" style={{ width: `${inPct}%` }} title={`${t.usage.miss} ${formatTokens(row.tokens_in)}`} />}
                  </div>
                  <span className="text-right font-medium text-foreground">{formatPercent(row.cache_hit_rate)}</span>
                  <span className="hidden whitespace-nowrap text-right text-ok sm:inline">
                    {row.net_savings_usd != null ? t.usage.savedCompact(formatUsd(row.net_savings_usd)) : '—'}
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Strictly Grid-Aligned Model Breakdown (Zero Crooked Numbers) */}
      <div className="rounded-lg border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <h2 className="text-13 font-semibold text-foreground">{t.usage.modelBreakdown}</h2>
          <div className="inline-flex rounded-md border border-border bg-background p-0.5 text-11">
            <button
              type="button"
              onClick={() => setModelView('family')}
              className={`rounded px-2.5 py-1 ${modelView === 'family' ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
            >
              {t.usage.byFamily(families.length)}
            </button>
            <button
              type="button"
              onClick={() => setModelView('raw')}
              className={`rounded px-2.5 py-1 ${modelView === 'raw' ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
            >
              {t.usage.allModels(rawModels.length)}
            </button>
          </div>
        </div>

        {modelView === 'family' ? (
          <div className="overflow-x-auto">
            <div className="min-w-[680px] divide-y divide-border">
              <div className="usage-model-grid bg-secondary/35 px-4 py-2 text-11 font-medium text-muted-foreground">
                <span>{t.usage.colModel}</span>
                <span>{t.usage.colCacheShare}</span>
                <span className="text-right">{t.usage.colHitRate}</span>
                <span className="text-right">{t.usage.colCalls}</span>
                <span className="text-right">{t.usage.colInput}</span>
                <span className="text-right text-ok">{t.usage.colSaved}</span>
                <span className="text-right text-ledger-api">{t.usage.colApi}</span>
                <span className="text-right text-ledger-sub">{t.usage.colSub}</span>
              </div>

              {visibleFamilies.length === 0 ? (
                <div className="px-4 py-6 text-center text-12 text-muted-foreground">{t.usage.noModelData}</div>
              ) : (
                visibleFamilies.map(fam => {
                  const expanded = Boolean(expandedFamilies[fam.family])
                  const canExpand = fam.variant_count > 1
                  const hitPct = fam.cache_hit_rate !== null ? Math.round(fam.cache_hit_rate * 100) : 0
                  return (
                    <div key={fam.family} className="hover:bg-secondary/20">
                      <div className="usage-model-grid px-4 py-2.5 font-mono text-12 tabular-nums">
                        <button
                          type="button"
                          disabled={!canExpand}
                          onClick={() =>
                            canExpand && setExpandedFamilies(prev => ({ ...prev, [fam.family]: !prev[fam.family] }))
                          }
                          className={`flex min-w-0 items-center gap-1.5 text-left ${canExpand ? 'cursor-pointer' : 'cursor-default'}`}
                        >
                          {canExpand ? (
                            expanded ? (
                              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                            )
                          ) : (
                            <span className="inline-block w-3.5 shrink-0" />
                          )}
                          <span className="truncate font-semibold text-foreground" title={fam.family}>{fam.family}</span>
                          {canExpand && (
                            <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-10 text-muted-foreground">
                              {fam.variant_count}
                            </span>
                          )}
                        </button>

                        <div className="h-2 w-full overflow-hidden rounded-full bg-secondary">
                          <div
                            className="h-full rounded-full bg-ok/85"
                            style={{ width: `${fam.cache_hit_rate !== null ? hitPct : 0}%` }}
                          />
                        </div>

                        <span className="whitespace-nowrap text-right font-semibold text-foreground">
                          {formatPercent(fam.cache_hit_rate)}
                        </span>
                        <span className="whitespace-nowrap text-right text-11 text-muted-foreground">
                          {t.usage.callsValue(fam.calls.toLocaleString())}
                        </span>
                        <span className="whitespace-nowrap text-right text-11 text-muted-foreground">
                          {formatTokens(fam.total_input_tokens)}
                        </span>
                        <span className="whitespace-nowrap text-right text-11 text-ok">
                          {fam.net_savings_usd != null ? t.usage.savedCompact(formatUsd(fam.net_savings_usd)) : '—'}
                        </span>
                        <span className="whitespace-nowrap text-right text-11 text-ledger-api">
                          {formatUsd(fam.api_cost_usd)}
                        </span>
                        <span className="whitespace-nowrap text-right text-11 text-ledger-sub">
                          {fam.sub_cost_usd > 0 ? `≈${formatUsd(fam.sub_cost_usd)}` : '—'}
                        </span>
                      </div>

                      {expanded && fam.variants.length > 1 && (
                        <div className="divide-y divide-border/50 border-t border-border/50 bg-background/45">
                          {fam.variants.map(v => {
                            const vHit = v.cache_hit_rate !== null ? Math.round(v.cache_hit_rate * 100) : 0
                            return (
                              <div key={v.model} className="usage-model-grid px-4 py-2 font-mono text-11 tabular-nums text-muted-foreground">
                                <span className="truncate pl-6 text-foreground/90" title={v.model}>{v.model}</span>
                                <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary/80">
                                  <div className="h-full rounded-full bg-ok/65" style={{ width: `${v.cache_hit_rate !== null ? vHit : 0}%` }} />
                                </div>
                                <span className="whitespace-nowrap text-right text-foreground">{formatPercent(v.cache_hit_rate)}</span>
                                <span className="whitespace-nowrap text-right">{t.usage.callsValue(v.calls.toLocaleString())}</span>
                                <span className="whitespace-nowrap text-right">{formatTokens(v.total_input_tokens)}</span>
                                <span className="whitespace-nowrap text-right text-ok">
                                  {v.net_savings_usd != null ? t.usage.savedCompact(formatUsd(v.net_savings_usd)) : '—'}
                                </span>
                                <span className="whitespace-nowrap text-right text-ledger-api">{formatUsd(v.api_cost_usd)}</span>
                                <span className="whitespace-nowrap text-right text-ledger-sub">
                                  {v.sub_cost_usd > 0 ? `≈${formatUsd(v.sub_cost_usd)}` : '—'}
                                </span>
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )
                })
              )}
            </div>

            {hiddenFamilyCount > 0 && (
              <div className="border-t border-border px-4 py-2.5 text-center">
                <button
                  type="button"
                  onClick={() => setShowAllModels(s => !s)}
                  className="text-12 font-medium text-primary hover:underline"
                >
                  {showAllModels ? t.common.collapse : t.usage.showMore(hiddenFamilyCount)}
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] text-left text-12">
              <thead className="border-b border-border bg-secondary/35 text-11 text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">{t.usage.colRawModel}</th>
                  <th className="px-3 py-2 text-right font-medium">{t.usage.colCalls}</th>
                  <th className="px-3 py-2 text-right font-medium">{t.usage.colInput}</th>
                  <th className="px-3 py-2 text-right font-medium">{t.usage.colHitRate}</th>
                  <th className="px-3 py-2 text-right font-medium text-ok">{t.usage.colSaved}</th>
                  <th className="px-3 py-2 text-right font-medium text-ledger-api">{t.usage.colApi}</th>
                  <th className="px-4 py-2 text-right font-medium text-ledger-sub">{t.usage.colSub}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border font-mono tabular-nums">
                {visibleRaw.map(m => (
                  <tr key={m.model} className="hover:bg-secondary/30">
                    <td className="px-4 py-2 font-medium text-foreground">{m.model}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right text-muted-foreground">{t.usage.callsValue(m.calls.toLocaleString())}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right text-muted-foreground">{formatTokens(m.total_input_tokens)}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right font-semibold text-foreground">{formatPercent(m.cache_hit_rate)}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right text-ok">
                      {m.net_savings_usd != null ? t.usage.savedCompact(formatUsd(m.net_savings_usd)) : '—'}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right text-ledger-api">{formatUsd(m.api_cost_usd)}</td>
                    <td className="whitespace-nowrap px-4 py-2 text-right text-ledger-sub">
                      {m.sub_cost_usd > 0 ? `≈${formatUsd(m.sub_cost_usd)}` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {hiddenRawCount > 0 && (
              <div className="border-t border-border px-4 py-2.5 text-center">
                <button
                  type="button"
                  onClick={() => setShowAllModels(s => !s)}
                  className="text-12 font-medium text-primary hover:underline"
                >
                  {showAllModels ? t.common.collapse : t.usage.showMore(hiddenRawCount)}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Bottom 2-Column Split: By Project + By Tool */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-lg border border-border bg-card p-4">
          <h2 className="mb-3 text-13 font-semibold text-foreground">{t.usage.byProject}</h2>
          {(data?.by_project ?? []).length === 0 ? (
            <div className="py-4 text-12 text-muted-foreground">{t.usage.noProjectData}</div>
          ) : (
            <div className="space-y-3">
              {(data?.by_project ?? []).slice(0, 8).map(p => (
                <div key={p.project} className="space-y-1 text-12">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                      <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">{displayProject(p.project, lang)}</span>
                    </span>
                    <div className="flex shrink-0 items-center gap-3 font-mono text-11 tabular-nums">
                      <span className="whitespace-nowrap text-muted-foreground">{formatPercent(p.cache_hit_rate)}</span>
                      <span className="w-16 whitespace-nowrap text-right text-ledger-api">{formatUsd(p.api_cost_usd)}</span>
                      <span className="w-20 whitespace-nowrap text-right text-ledger-sub">{p.sub_cost_usd > 0 ? `≈${formatUsd(p.sub_cost_usd)}` : '—'}</span>
                    </div>
                  </div>
                  <div className="flex h-1.5 gap-1">
                    <div className="h-full flex-1 overflow-hidden rounded bg-secondary">
                      <div
                        className="h-full rounded bg-ledger-api"
                        style={{ width: `${Math.min(100, (p.api_cost_usd / maxProjSpend) * 100)}%` }}
                      />
                    </div>
                    <div className="h-full flex-1 overflow-hidden rounded bg-secondary">
                      <div
                        className="h-full rounded border border-ledger-sub bg-transparent"
                        style={{ width: `${Math.min(100, (p.sub_cost_usd / maxProjSpend) * 100)}%` }}
                      />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-border bg-card p-4">
          <h2 className="mb-3 text-13 font-semibold text-foreground">{t.usage.byTool}</h2>
          <div className="space-y-2.5">
            {(data?.by_tool ?? []).map(item => (
              <div key={item.source_app} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-secondary/40 px-3 py-2 text-12">
                <VendorBadge sourceApp={item.source_app} />
                <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 font-mono text-11 tabular-nums">
                  <span className="whitespace-nowrap text-muted-foreground">{t.usage.callsValue(item.calls.toLocaleString())}</span>
                  <span className="whitespace-nowrap text-right font-semibold text-foreground">{formatPercent(item.cache_hit_rate)}</span>
                  <span className="whitespace-nowrap text-right text-ok">{item.net_savings_usd != null ? t.usage.savedCompact(formatUsd(item.net_savings_usd)) : '—'}</span>
                  <span className="whitespace-nowrap text-right text-ledger-api">{formatUsd(item.api_cost_usd)}</span>
                  <span className="whitespace-nowrap text-right text-ledger-sub">{item.sub_cost_usd > 0 ? `≈${formatUsd(item.sub_cost_usd)}` : '—'}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
})
