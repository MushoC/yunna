import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, FolderGit2, Info, RefreshCw, Sparkles } from 'lucide-react'
import { formatPercent, formatTokens, formatToolLabel, formatUsd } from '../lib/format'
import { yunnaApi, type UsageCacheResponse } from '../lib/stream-client'
import { VendorBadge } from './VendorMark'

const DAY_OPTIONS = [
  { label: '近 7 天', days: 7 },
  { label: '近 30 天', days: 30 },
  { label: '近 90 天', days: 90 },
]

const TOP_FAMILIES_LIMIT = 6

export function UsageCachePage() {
  const [days, setDays] = useState(30)
  const [data, setData] = useState<UsageCacheResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [refreshingPrice, setRefreshingPrice] = useState(false)
  const [modelView, setModelView] = useState<'family' | 'raw'>('family')
  const [showAllModels, setShowAllModels] = useState(false)
  const [expandedFamilies, setExpandedFamilies] = useState<Record<string, boolean>>({})

  const load = async (targetDays = days) => {
    setLoading(true)
    try {
      const res = await yunnaApi.getUsageSummary(targetDays)
      setData(res)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load(days)
  }, [days])

  const handleRefreshPricing = async () => {
    setRefreshingPrice(true)
    try {
      await yunnaApi.refreshPricing()
      await load(days)
    } finally {
      setRefreshingPrice(false)
    }
  }

  const totals = data?.totals
  const families = data?.by_model_family ?? []
  const rawModels = data?.by_model ?? []
  const maxFamilyTokens = useMemo(
    () => Math.max(1, ...families.map(f => f.total_input_tokens)),
    [families],
  )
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
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-20 font-semibold text-foreground">花费两本账与缓存效能</h1>
          <p className="mt-0.5 text-12 text-muted-foreground">
            API 实付与订阅折算严格分列、绝不混加；全口径命中率 = cache_read / (net_in + cache_read + cache_write)
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-md border border-border bg-card p-0.5">
            {DAY_OPTIONS.map(opt => (
              <button
                key={opt.days}
                onClick={() => setDays(opt.days)}
                className={`rounded px-2.5 py-1 text-12 transition-colors ${
                  days === opt.days
                    ? 'bg-secondary font-medium text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <button
            onClick={handleRefreshPricing}
            disabled={refreshingPrice}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-12 font-medium text-foreground hover:bg-secondary"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshingPrice ? 'animate-spin' : ''}`} />
            <span>同步共识价目</span>
          </button>
        </div>
      </div>

      {/* Strictly Separated Two Ledgers + Cache Efficiency Hero */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center gap-2 text-12 font-medium text-ledger-api">
            <span className="inline-block h-2.5 w-2.5 rounded-sm bg-ledger-api" />
            <span>账本一：API 实付（Paid API）</span>
          </div>
          <div className="mt-2 font-mono text-20 font-semibold text-ledger-api">
            {formatUsd(totals?.api_cost_usd)}
          </div>
          <p className="mt-1.5 text-11 text-muted-foreground">
            来自 OTLP 直连 API 上报或 API Key 记录；真实账单支出。
          </p>
        </div>

        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center gap-2 text-12 font-medium text-ledger-sub">
            <span className="inline-block h-2.5 w-2.5 rounded-sm border-2 border-ledger-sub bg-transparent" />
            <span>账本二：订阅折算参考（Subscription Est）</span>
          </div>
          <div className="mt-2 font-mono text-20 font-semibold text-ledger-sub">
            {totals?.sub_cost_usd ? `≈${formatUsd(totals.sub_cost_usd)}` : '—'}
          </div>
          <p className="mt-1.5 text-11 text-muted-foreground">
            按公开 API 单价折算的参考值，用于评估订阅回本率，绝不计入 API 实付。
          </p>
        </div>

        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center gap-1.5 text-12 font-medium text-ok">
            <Sparkles className="h-3.5 w-3.5" />
            <span>全口径 Prompt 缓存命中率与净省</span>
          </div>
          <div className="mt-2 flex items-baseline gap-3 font-mono">
            <span className="text-20 font-semibold text-foreground">
              {formatPercent(totals?.cache_hit_rate)}
            </span>
            <span className="text-13 font-medium text-ok">
              {totals?.net_savings_usd != null ? `净省 ${formatUsd(totals.net_savings_usd)} est` : '净省 —'}
            </span>
          </div>
          <p className="mt-1.5 text-11 text-muted-foreground">
            {totals?.has_write_cost
              ? 'est · 已扣减缓存写入溢价；缺单价或未上报缓存字段标「—」'
              : 'est · 依据公开参考价目估算；缺单价或未上报字段诚实标「—」'}
          </p>
        </div>
      </div>

      {/* Crisp Human Insights Strip */}
      {data?.insights && data.insights.length > 0 && (
        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
          {data.insights.map((ins, i) => (
            <div key={i} className="flex items-start gap-2.5 rounded-lg border border-border bg-card/80 px-3.5 py-2.5 text-12">
              {ins.kind === 'warn' ? (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-quota-warn" />
              ) : ins.kind === 'savings' ? (
                <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-ok" />
              ) : (
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-info" />
              )}
              <div className="min-w-0">
                <div className="font-medium text-foreground">{ins.title}</div>
                <div className="mt-0.5 text-11 text-muted-foreground">{ins.detail}</div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Daily Cache Hit Trend */}
      <div className="rounded-lg border border-border bg-card p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-13 font-medium text-foreground">每日缓存命中率与输入构成趋势（近 14 日）</h2>
          <div className="flex flex-wrap items-center gap-3 text-11 text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-sm bg-ok" /> 缓存读 ({formatTokens(totals?.tokens_cache_rd)})
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-sm bg-primary" /> 缓存写 ({formatTokens(totals?.tokens_cache_wr)})
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-sm bg-muted-foreground/50" /> 净未命中 ({formatTokens(totals?.tokens_in)})
            </span>
          </div>
        </div>

        {loading && !data ? (
          <div className="py-8 text-center text-12 text-muted-foreground">正在聚合缓存与费用数据…</div>
        ) : !data?.by_day?.length ? (
          <div className="py-8 text-center text-12 text-muted-foreground">所选时间窗口内暂无带用量的模型调用。</div>
        ) : (
          <div className="space-y-2">
            {data.by_day.slice(-14).map(row => {
              const total = Math.max(1, row.total_input_tokens)
              const rdPct = (row.tokens_cache_rd / total) * 100
              const wrPct = (row.tokens_cache_wr / total) * 100
              const inPct = (row.tokens_in / total) * 100
              return (
                <div key={row.day} className="flex items-center gap-3 text-11">
                  <span className="w-20 shrink-0 font-mono text-muted-foreground">{row.day}</span>
                  <div className="flex h-3.5 flex-1 overflow-hidden rounded bg-secondary">
                    {rdPct > 0 && <div className="bg-ok/85" style={{ width: `${rdPct}%` }} title={`缓存读 ${formatTokens(row.tokens_cache_rd)}`} />}
                    {wrPct > 0 && <div className="bg-primary/80" style={{ width: `${wrPct}%` }} title={`缓存写 ${formatTokens(row.tokens_cache_wr)}`} />}
                    {inPct > 0 && <div className="bg-muted-foreground/45" style={{ width: `${inPct}%` }} title={`净未命中 ${formatTokens(row.tokens_in)}`} />}
                  </div>
                  <span className="w-14 shrink-0 text-right font-mono font-medium text-foreground">
                    {formatPercent(row.cache_hit_rate)}
                  </span>
                  <span className="hidden w-24 shrink-0 text-right font-mono text-ok sm:inline">
                    {row.net_savings_usd != null ? `${formatUsd(row.net_savings_usd)} est` : '—'}
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Upgraded Compact Model Breakdown (Family Summary vs Raw Variants) */}
      <div className="rounded-lg border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div>
            <h2 className="text-13 font-medium text-foreground">
              按模型家族汇总（共 {families.length} 个家族 / {rawModels.length} 个变体）
            </h2>
            <p className="text-11 text-muted-foreground">
              自动合并思考档与日期快照，默认显示 Top {TOP_FAMILIES_LIMIT}，点击家族可展开细分变体
            </p>
          </div>
          <div className="inline-flex rounded-md border border-border bg-background p-0.5 text-11">
            <button
              onClick={() => setModelView('family')}
              className={`rounded px-2.5 py-1 ${modelView === 'family' ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground'}`}
            >
              按家族汇总
            </button>
            <button
              onClick={() => setModelView('raw')}
              className={`rounded px-2.5 py-1 ${modelView === 'raw' ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground'}`}
            >
              全部变体 ({rawModels.length})
            </button>
          </div>
        </div>

        {modelView === 'family' ? (
          <div className="divide-y divide-border">
            {visibleFamilies.length === 0 ? (
              <div className="px-4 py-6 text-center text-12 text-muted-foreground">暂无模型数据</div>
            ) : (
              visibleFamilies.map(fam => {
                const expanded = Boolean(expandedFamilies[fam.family])
                const volPct = Math.max(4, (fam.total_input_tokens / maxFamilyTokens) * 100)
                const hitPct = fam.cache_hit_rate !== null ? Math.round(fam.cache_hit_rate * 100) : 0
                return (
                  <div key={fam.family} className="px-4 py-3 hover:bg-secondary/25">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <button
                        type="button"
                        onClick={() =>
                          fam.variant_count > 1 &&
                          setExpandedFamilies(prev => ({ ...prev, [fam.family]: !prev[fam.family] }))
                        }
                        className="flex min-w-[200px] items-center gap-1.5 text-left"
                      >
                        {fam.variant_count > 1 ? (
                          expanded ? (
                            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          )
                        ) : (
                          <span className="inline-block w-3.5" />
                        )}
                        <span className="font-mono text-13 font-semibold text-foreground">{fam.family}</span>
                        {fam.variant_count > 1 && (
                          <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-10 text-muted-foreground">
                            {fam.variant_count} 档
                          </span>
                        )}
                      </button>

                      {/* Visual hit-rate & volume bar */}
                      <div className="flex flex-1 min-w-[160px] max-w-xs items-center gap-2">
                        <div className="h-2 flex-1 overflow-hidden rounded-full bg-secondary">
                          <div
                            className="h-full rounded-full bg-ok/80"
                            style={{ width: `${fam.cache_hit_rate !== null ? hitPct : 0}%` }}
                          />
                        </div>
                        <span className="w-12 text-right font-mono text-12 font-semibold text-foreground">
                          {formatPercent(fam.cache_hit_rate)}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-4 font-mono text-11">
                        <span className="text-muted-foreground" title={`总输入占比 ${volPct.toFixed(0)}%`}>
                          {fam.calls.toLocaleString()} 次 · {formatTokens(fam.total_input_tokens)}
                        </span>
                        <span className="w-24 text-right text-ok">
                          {fam.net_savings_usd != null ? `省 ${formatUsd(fam.net_savings_usd)} est` : '省 —'}
                        </span>
                        <span className="w-20 text-right text-ledger-api" title="API 实付">
                          {formatUsd(fam.api_cost_usd)}
                        </span>
                        <span className="w-20 text-right text-ledger-sub" title="订阅折算参考">
                          {fam.sub_cost_usd > 0 ? `≈${formatUsd(fam.sub_cost_usd)}` : '—'}
                        </span>
                      </div>
                    </div>

                    {expanded && fam.variants.length > 1 && (
                      <div className="mt-2.5 ml-5 space-y-1.5 border-l-2 border-border pl-3">
                        {fam.variants.map(v => (
                          <div key={v.model} className="flex flex-wrap items-center justify-between gap-2 font-mono text-11 text-muted-foreground">
                            <span className="text-foreground">{v.model}</span>
                            <div className="flex items-center gap-4">
                              <span>{v.calls.toLocaleString()} 次</span>
                              <span>输入 {formatTokens(v.total_input_tokens)}</span>
                              <span className="w-12 text-right text-foreground">{formatPercent(v.cache_hit_rate)}</span>
                              <span className="w-20 text-right text-ok">
                                {v.net_savings_usd != null ? `${formatUsd(v.net_savings_usd)} est` : '—'}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })
            )}

            {hiddenFamilyCount > 0 && (
              <div className="px-4 py-2.5 text-center">
                <button
                  type="button"
                  onClick={() => setShowAllModels(s => !s)}
                  className="text-12 font-medium text-primary hover:underline"
                >
                  {showAllModels ? '收起长尾模型' : `展开其余 ${hiddenFamilyCount} 个长尾模型家族`}
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-12">
              <thead className="border-b border-border bg-secondary/40 text-11 text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">原始型号</th>
                  <th className="px-3 py-2 text-right font-medium">调用</th>
                  <th className="px-3 py-2 text-right font-medium">总输入</th>
                  <th className="px-3 py-2 text-right font-medium">命中率</th>
                  <th className="px-3 py-2 text-right font-medium text-ok">估算净省</th>
                  <th className="px-3 py-2 text-right font-medium text-ledger-api">API 实付</th>
                  <th className="px-4 py-2 text-right font-medium text-ledger-sub">订阅折算</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border font-mono">
                {visibleRaw.map(m => (
                  <tr key={m.model} className="hover:bg-secondary/30">
                    <td className="px-4 py-2 font-medium text-foreground">{m.model}</td>
                    <td className="px-3 py-2 text-right text-muted-foreground">{m.calls.toLocaleString()}</td>
                    <td className="px-3 py-2 text-right">{formatTokens(m.total_input_tokens)}</td>
                    <td className="px-3 py-2 text-right font-semibold text-foreground">{formatPercent(m.cache_hit_rate)}</td>
                    <td className="px-3 py-2 text-right text-ok">
                      {m.net_savings_usd != null ? `${formatUsd(m.net_savings_usd)} est` : '—'}
                    </td>
                    <td className="px-3 py-2 text-right text-ledger-api">{formatUsd(m.api_cost_usd)}</td>
                    <td className="px-4 py-2 text-right text-ledger-sub">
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
                  {showAllModels ? '收起' : `查看其余 ${hiddenRawCount} 个原始型号`}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Bottom 2-Column Split: By Project + By Tool */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-lg border border-border bg-card p-4">
          <h2 className="mb-3 text-13 font-medium text-foreground">按项目花费与缓存（Top 8）</h2>
          {(data?.by_project ?? []).length === 0 ? (
            <div className="py-4 text-12 text-muted-foreground">暂无项目数据</div>
          ) : (
            <div className="space-y-3">
              {(data?.by_project ?? []).slice(0, 8).map(p => (
                <div key={p.project} className="space-y-1 text-12">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                      <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">{p.project}</span>
                    </span>
                    <div className="flex shrink-0 items-center gap-3 font-mono text-11">
                      <span className="text-muted-foreground">命中 {formatPercent(p.cache_hit_rate)}</span>
                      <span className="text-ledger-api">{formatUsd(p.api_cost_usd)}</span>
                      <span className="text-ledger-sub">{p.sub_cost_usd > 0 ? `≈${formatUsd(p.sub_cost_usd)}` : '—'}</span>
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
          <h2 className="mb-3 text-13 font-medium text-foreground">按工具 / Collector 拆解</h2>
          <div className="space-y-2.5">
            {(data?.by_tool ?? []).map(t => (
              <div key={t.source_app} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-secondary/40 px-3 py-2 text-12">
                <div className="flex items-center gap-2">
                  <VendorBadge sourceApp={t.source_app} />
                  <span className="text-11 text-muted-foreground">{formatToolLabel(t.source_app)}</span>
                </div>
                <div className="flex items-center gap-3 font-mono text-11">
                  <span className="text-muted-foreground">{t.calls.toLocaleString()} 次</span>
                  <span className="font-semibold text-foreground">{formatPercent(t.cache_hit_rate)}</span>
                  <span className="text-ok">{t.net_savings_usd != null ? `省 ${formatUsd(t.net_savings_usd)}` : '—'}</span>
                  <span className="text-ledger-api" title="API 实付">{formatUsd(t.api_cost_usd)}</span>
                  <span className="text-ledger-sub" title="订阅折算参考">{t.sub_cost_usd > 0 ? `≈${formatUsd(t.sub_cost_usd)}` : '—'}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
