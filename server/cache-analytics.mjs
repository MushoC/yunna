// Prompt Cache Hit Rate & Net Cache Savings Analytics (full-denominator definition).
//
// Invariant:
//   - All ingested events store `tokens_in` as NET uncached input tokens.
//   - Total input denominator = tokens_in + tokens_cache_rd + (tokens_cache_wr ?? 0).
//   - Hit rate = tokens_cache_rd / total_input over calls that REPORT cache fields only
//     (null if that denominator <= 0 or no event reported cache fields). Calls without cache telemetry stay in
//     calls / tokens / ledgers, but never enter the hit-rate denominator (that would fabricate a 0% hit for them).
//   - Net savings (est USD):
//       gross = (cache_rd / 1e6) * (price.input - price.cache_read)
//       write_premium = cache_wr > 0 && price.cache_create != null
//         ? (cache_wr / 1e6) * (price.cache_create - price.input)
//         : 0
//       net = gross - write_premium
//     Missing prices stay null (honest "—", never fabricated as $0).

import { CLAUDE_MESSAGE, CLAUDE_REQUEST, CLAUDE_USAGE_PREDICATE, UNCOSTED_CALL } from './core-db/schema.mjs'
import { normalizeOtlpCacheTokens } from './lib/trace-ids.mjs'

const MTOKEN = 1_000_000
const HIT_RATE_FORMULA = 'cache_read / (uncached_input + cache_read + cache_write), over calls reporting cache fields'

const THINKING_SUFFIX_RE = /(?:-tiered)?-(?:low|medium|high|xhigh)$/i
const DATE_SUFFIX_RE = /-(\d{4}-\d{2}-\d{2}|\d{8})$/
const CHANNEL_PREFIX_RE = /^(?:kimi-code|openai|anthropic|google|deepseek|moonshot|openrouter)\//i
// 单价只认非负有限数（与 pricing-calc isUnitPrice / priceUsage 同口径）：NaN / Infinity / 负数 / 字符串一律按未配价
const isUnitPrice = value => typeof value === 'number' && Number.isFinite(value) && value >= 0
// 与 host-db 用量投影（claudeCallHeads）同一首块规则：同一 Claude 回复（message_id + request_id）只有最早
// (ts_ms, event_id) 的 llm.call 计用量，其余无状态解析落库的分块是重复，不得再进命中率与两本账
const CLAUDE_DUPLICATE_CHUNK_SQL = `${CLAUDE_USAGE_PREDICATE}
  AND json_extract(te.attrs_json, '$.message_id') <> '' AND json_extract(te.attrs_json, '$.request_id') <> ''
  AND EXISTS (
    SELECT 1 FROM trace_events WHERE ${CLAUDE_USAGE_PREDICATE}
      AND ${CLAUDE_MESSAGE} = json_extract(te.attrs_json, '$.message_id')
      AND ${CLAUDE_REQUEST} = json_extract(te.attrs_json, '$.request_id')
      AND (ts_ms < te.ts_ms OR (ts_ms = te.ts_ms AND event_id < te.event_id))
  )`

// Antigravity forks copy the same agy_db "<conversation>#<step hash>". Rank once across
// all sessions, before applying a report window. "step:<index>" is local to a conversation.
export const AGY_DUPLICATE_STEP_SQL = `te.seq IN (
  WITH refs AS (
    SELECT seq, ts_ms, event_id, CASE WHEN json_valid(raw_ref_json) THEN raw_ref_json ->> '$.agy_db' END AS ref
    FROM trace_events
    WHERE source_app = 'antigravity' AND kind = 'llm.call' AND billing_source IS NOT 'proxied_dedup'
      AND COALESCE(tokens_in, tokens_out, tokens_cache_rd, tokens_cache_wr, cost_usd) IS NOT NULL
  ), steps AS (
    SELECT seq, ts_ms, event_id, substr(ref, instr(ref, '#') + 1) AS hash FROM refs WHERE instr(ref, '#') > 0
  )
  SELECT seq FROM (
    SELECT seq, row_number() OVER (PARTITION BY hash ORDER BY ts_ms, event_id) AS n
    FROM steps WHERE trim(hash) <> '' AND hash NOT GLOB 'step:*' AND instr(hash, '#') = 0
  ) WHERE n > 1
)`
export { UNCOSTED_CALL }
export const DISTINCT_USAGE_SQL = `billing_source IS NOT 'proxied_dedup'
  AND NOT (${CLAUDE_DUPLICATE_CHUNK_SQL})
  AND NOT (te.source_app = 'antigravity' AND ${AGY_DUPLICATE_STEP_SQL})`

/**
 * Group model variants (thinking tiers, date snapshots, channel prefixes) into clean model families
 * so the Usage & Cache view summarizes cleanly instead of sprawling across 20+ variant rows.
 */
export function canonicalModelFamily(model) {
  if (!model || typeof model !== 'string') return 'unknown'
  let s = model.trim()
  if (!s) return 'unknown'
  s = s.replace(CHANNEL_PREFIX_RE, '')
  s = s.replace(THINKING_SUFFIX_RE, '')
  s = s.replace(DATE_SUFFIX_RE, '')
  s = s.replace(THINKING_SUFFIX_RE, '')
  return s || model.trim()
}

export { normalizeOtlpCacheTokens }

export function computeCacheHitRate({ tokens_in = 0, tokens_cache_rd = 0, tokens_cache_wr = 0, hasCacheTelemetry = true } = {}) {
  if (!hasCacheTelemetry) return null
  // 非有限 / 负数 token 计 0：Infinity 进分子分母会得 NaN，值域必须守在 [0, 1] 或 null
  const tokens = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0 }
  const uncached = tokens(tokens_in)
  const rd = tokens(tokens_cache_rd)
  const wr = tokens(tokens_cache_wr)
  const totalInput = uncached + rd + wr
  if (totalInput <= 0) return null
  return rd / totalInput
}

export function computeCacheSavingsUsd({ tokens_cache_rd = 0, tokens_cache_wr = 0, priceSpec = null } = {}) {
  const rd = Math.max(0, Number(tokens_cache_rd) || 0)
  const wr = Math.max(0, Number(tokens_cache_wr) || 0)
  if (rd === 0 && wr === 0) {
    return { gross_usd: null, write_premium_usd: null, net_usd: null, has_write_cost: false, reason: 'no_cache_activity' }
  }
  if (!priceSpec || !isUnitPrice(priceSpec.input) || !isUnitPrice(priceSpec.cache_read)) {
    return { gross_usd: null, write_premium_usd: null, net_usd: null, has_write_cost: wr > 0, reason: 'missing_price' }
  }
  if (wr > 0 && !isUnitPrice(priceSpec.cache_create)) {
    return { gross_usd: null, write_premium_usd: null, net_usd: null, has_write_cost: true, reason: 'missing_cache_write_price' }
  }
  const gross = (rd / MTOKEN) * (priceSpec.input - priceSpec.cache_read)
  const writePremium = wr > 0 ? (wr / MTOKEN) * (priceSpec.cache_create - priceSpec.input) : 0
  return {
    gross_usd: gross,
    write_premium_usd: writePremium,
    net_usd: gross - writePremium,
    has_write_cost: wr > 0,
    reason: null,
  }
}

function makeAccumulator() {
  return {
    calls: 0,
    cache_reported_calls: 0,
    cache_covered_tokens_in: 0,
    tokens_in: 0,
    tokens_out: 0,
    tokens_cache_rd: 0,
    tokens_cache_wr: 0,
    tokens_reasoning: 0,
    api_cost_usd: 0,
    sub_cost_usd: 0,
    savings_net_usd: 0,
    savings_gross_usd: 0,
    savings_write_premium_usd: 0,
    savings_priced_calls: 0,
    savings_unpriced_calls: 0,
    has_write_cost: false,
  }
}

function finalizeBucket(acc) {
  const hasCache = acc.cache_reported_calls > 0
  const hitRate = computeCacheHitRate({
    tokens_in: acc.cache_covered_tokens_in,
    tokens_cache_rd: acc.tokens_cache_rd,
    tokens_cache_wr: acc.tokens_cache_wr,
    hasCacheTelemetry: hasCache,
  })
  const hasSavings = acc.savings_priced_calls > 0
  return {
    calls: acc.calls,
    cache_reported_calls: acc.cache_reported_calls,
    tokens_in: acc.tokens_in,
    tokens_out: acc.tokens_out,
    tokens_cache_rd: acc.tokens_cache_rd,
    tokens_cache_wr: acc.tokens_cache_wr,
    tokens_reasoning: acc.tokens_reasoning,
    total_input_tokens: acc.tokens_in + acc.tokens_cache_rd + acc.tokens_cache_wr,
    // 命中率分母：只含上报了缓存字段的调用（cache_rd / cache_wr 只可能来自这些调用）
    cache_covered_input_tokens: acc.cache_covered_tokens_in + acc.tokens_cache_rd + acc.tokens_cache_wr,
    cache_hit_rate: hitRate,
    api_cost_usd: acc.api_cost_usd,
    sub_cost_usd: acc.sub_cost_usd,
    net_savings_usd: hasSavings ? acc.savings_net_usd : null,
    gross_savings_usd: hasSavings ? acc.savings_gross_usd : null,
    write_premium_usd: hasSavings ? acc.savings_write_premium_usd : null,
    has_write_cost: acc.has_write_cost,
    savings_coverage: (acc.savings_priced_calls + acc.savings_unpriced_calls) > 0
      ? acc.savings_priced_calls / (acc.savings_priced_calls + acc.savings_unpriced_calls)
      : null,
  }
}

function localDayOf(tsMs) {
  const d = new Date(tsMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** Tokens of the calls stored without a cost, per session and model. The session rollup holds the tokens but not their value. */
export function queryUncostedUsage(hostDb) {
  const bySession = new Map()
  for (const row of hostDb.db.prepare(`
    SELECT session_id, model, billing_source, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out,
           SUM(tokens_cache_rd) AS tokens_cache_rd, SUM(tokens_cache_wr) AS tokens_cache_wr
    FROM trace_events te
    WHERE session_id IS NOT NULL AND ${UNCOSTED_CALL}
      AND ${DISTINCT_USAGE_SQL}
    GROUP BY session_id, model, billing_source
  `).all()) {
    bySession.set(row.session_id, [...(bySession.get(row.session_id) ?? []), row])
  }
  return bySession
}

export function queryCacheAnalytics(
  hostDb,
  pricingService,
  { sinceMs = null, untilMs = null, projectId = null, sourceApp = null, resolveProject = null, lang = 'zh' } = {},
) {
  const db = hostDb?.db
  if (!db) {
    return {
      formula: HIT_RATE_FORMULA,
      savings_note: 'est · net of cache write premium where applicable',
      totals: finalizeBucket(makeAccumulator()),
      by_day: [],
      by_model: [],
      by_model_family: [],
      by_tool: [],
      by_project: [],
      insights: [],
    }
  }

  const where = [
    DISTINCT_USAGE_SQL,
    '(tokens_in IS NOT NULL OR tokens_out IS NOT NULL OR tokens_cache_rd IS NOT NULL OR tokens_cache_wr IS NOT NULL OR cost_usd IS NOT NULL)',
  ]
  const params = []
  if (Number.isFinite(sinceMs)) { where.push('ts_ms >= ?'); params.push(Math.trunc(sinceMs)) }
  if (Number.isFinite(untilMs)) { where.push('ts_ms <= ?'); params.push(Math.trunc(untilMs)) }
  // project_id 与 by_project / board / sessions 同口径：有解析器时按「解析后的项目名」过滤（在行循环里），否则按原始列
  if (projectId && !resolveProject) { where.push('project_id = ?'); params.push(projectId) }
  if (sourceApp) { where.push('source_app = ?'); params.push(sourceApp) }

  const sql = `
    SELECT ts_ms, source_app, project_id, session_id, provider, model, billing_source,
           tokens_in, tokens_out, tokens_cache_rd, tokens_cache_wr, tokens_reasoning, cost_usd,
           CASE WHEN json_valid(attrs_json) THEN attrs_json ->> '$.cwd' END AS cwd
    FROM trace_events te
    WHERE ${where.join(' AND ')}
    ORDER BY ts_ms ASC
  `
  // 逐行读：一周有两万多次调用，整批读进数组会把堆顶到 200 MB 且不还给系统
  const rows = db.prepare(sql).iterate(...params)

  // Map session_id -> resolved project so events lacking per-row cwd inherit their session's workspace
  const sessionProjCache = new Map()
  if (resolveProject) {
    try {
      for (const s of hostDb.querySessionsView({ limit: 2000 })) {
        const p = resolveProject(s.project_id, s.cwd)
        if (p) sessionProjCache.set(s.session_id, p)
      }
    } catch (err) {
      if (typeof console?.warn === 'function') {
        console.warn(`[yunna-cache] session project lookup skipped: ${err?.message || err}`)
      }
    }
  }

  const totals = makeAccumulator()
  const byDayMap = new Map()
  const byModelMap = new Map()
  const byFamilyMap = new Map()
  const familyVariants = new Map()
  const byToolMap = new Map()
  const byProjectMap = new Map()

  const getOrCreate = (map, key) => {
    let acc = map.get(key)
    if (!acc) { acc = makeAccumulator(); map.set(key, acc) }
    return acc
  }

  for (const r of rows) {
    const day = localDayOf(r.ts_ms)
    const model = r.model || 'unknown'
    const family = canonicalModelFamily(model)
    const tool = r.source_app || 'unknown'
    const resolvedProj = resolveProject
      ? (resolveProject(r.project_id, r.cwd || null) || (r.session_id ? sessionProjCache.get(r.session_id) : null) || '临时 / 未归类')
      : (r.project_id || '临时 / 未归类')
    if (projectId && resolveProject && resolvedProj !== projectId) continue

    const hasCacheFields = r.tokens_cache_rd !== null || r.tokens_cache_wr !== null
    const priceSpec = r.model ? pricingService?.getPriceSpec?.(r.model) ?? null : null
    const savings = hasCacheFields
      ? computeCacheSavingsUsd({
          tokens_cache_rd: r.tokens_cache_rd ?? 0,
          tokens_cache_wr: r.tokens_cache_wr ?? 0,
          priceSpec,
        })
      : null

    let cost = typeof r.cost_usd === 'number' && Number.isFinite(r.cost_usd) && r.cost_usd > 0 ? r.cost_usd : null
    if (cost === null && r.model && pricingService?.priceUsage) {
      const priced = pricingService.priceUsage(r.model, r)
      if (priced.priced) cost = priced.usd
    }
    const isSub = r.billing_source === 'subscription'

    if (!familyVariants.has(family)) familyVariants.set(family, new Map())
    const variantAcc = getOrCreate(familyVariants.get(family), model)

    const targets = [
      totals,
      getOrCreate(byDayMap, day),
      getOrCreate(byModelMap, model),
      getOrCreate(byFamilyMap, family),
      variantAcc,
      getOrCreate(byToolMap, tool),
      getOrCreate(byProjectMap, resolvedProj),
    ]
    for (const acc of targets) {
      acc.calls += 1
      if (hasCacheFields) {
        acc.cache_reported_calls += 1
        acc.cache_covered_tokens_in += r.tokens_in ?? 0
      }
      acc.tokens_in += r.tokens_in ?? 0
      acc.tokens_out += r.tokens_out ?? 0
      acc.tokens_cache_rd += r.tokens_cache_rd ?? 0
      acc.tokens_cache_wr += r.tokens_cache_wr ?? 0
      acc.tokens_reasoning += r.tokens_reasoning ?? 0
      if (cost !== null) {
        if (isSub) acc.sub_cost_usd += cost
        else acc.api_cost_usd += cost
      }
      if (savings && savings.reason !== 'no_cache_activity') {
        if (savings.net_usd !== null) {
          acc.savings_net_usd += savings.net_usd
          acc.savings_gross_usd += savings.gross_usd ?? 0
          acc.savings_write_premium_usd += savings.write_premium_usd ?? 0
          acc.savings_priced_calls += 1
          if (savings.has_write_cost) acc.has_write_cost = true
        } else {
          acc.savings_unpriced_calls += 1
        }
      }
    }
  }

  const finalTotals = finalizeBucket(totals)
  const byModel = [...byModelMap.entries()]
    .map(([model, acc]) => ({ model, family: canonicalModelFamily(model), ...finalizeBucket(acc) }))
    .sort((a, b) => b.total_input_tokens - a.total_input_tokens)

  const byModelFamily = [...byFamilyMap.entries()]
    .map(([family, acc]) => {
      const vars = [...(familyVariants.get(family)?.entries() ?? [])]
        .map(([model, vAcc]) => ({ model, ...finalizeBucket(vAcc) }))
        .sort((a, b) => b.total_input_tokens - a.total_input_tokens)
      return {
        family,
        variant_count: vars.length,
        variants: vars,
        ...finalizeBucket(acc),
      }
    })
    .sort((a, b) => b.total_input_tokens - a.total_input_tokens)

  const byTool = [...byToolMap.entries()]
    .map(([source_app, acc]) => ({ source_app, ...finalizeBucket(acc) }))
    .sort((a, b) => b.total_input_tokens - a.total_input_tokens)

  const byProject = [...byProjectMap.entries()]
    .map(([project, acc]) => ({ project, ...finalizeBucket(acc) }))
    .sort((a, b) => (b.api_cost_usd + b.sub_cost_usd) - (a.api_cost_usd + a.sub_cost_usd) || b.total_input_tokens - a.total_input_tokens)

  const locale = lang === 'en' ? 'en' : 'zh'
  // Generate 3 crisp human-readable summary insights（null 命中率 / 净省诚实写「—」，绝不打印 0.0% 或 NaN）
  const pct = rate => (typeof rate === 'number' && Number.isFinite(rate) ? `${(rate * 100).toFixed(1)}%` : '—')
  const insights = []
  const topSavings = byModelFamily
    .filter(f => f.net_savings_usd !== null && f.net_savings_usd > 0)
    .sort((a, b) => (b.net_savings_usd ?? 0) - (a.net_savings_usd ?? 0))[0]
  if (topSavings) {
    insights.push(locale === 'en' ? {
      kind: 'savings',
      title: `Top saver · ${topSavings.family}`,
      detail: `Hit ${pct(topSavings.cache_hit_rate)} · Saved $${topSavings.net_savings_usd.toFixed(2)} · ${topSavings.calls.toLocaleString()} calls`,
    } : {
      kind: 'savings',
      title: `缓存省费主力 · ${topSavings.family}`,
      detail: `命中 ${pct(topSavings.cache_hit_rate)} · 省 $${topSavings.net_savings_usd.toFixed(2)} · ${topSavings.calls.toLocaleString()} 次`,
    })
  }
  const lowHitHeavy = byModelFamily
    .filter(f => f.calls >= 20 && f.cache_hit_rate !== null && f.cache_hit_rate < 0.7 && f.family !== 'unknown')
    .sort((a, b) => b.total_input_tokens - a.total_input_tokens)[0]
  if (lowHitHeavy) {
    insights.push(locale === 'en' ? {
      kind: 'warn',
      title: `Low hit rate · ${lowHitHeavy.family}`,
      detail: `Hit ${pct(lowHitHeavy.cache_hit_rate)} · ${lowHitHeavy.calls.toLocaleString()} calls`,
    } : {
      kind: 'warn',
      title: `命中偏低 · ${lowHitHeavy.family}`,
      detail: `命中 ${pct(lowHitHeavy.cache_hit_rate)} · ${lowHitHeavy.calls.toLocaleString()} 次调用`,
    })
  }
  const writeHeavy = byModelFamily
    .filter(f => f.write_premium_usd !== null && f.write_premium_usd > 0.5)
    .sort((a, b) => (b.write_premium_usd ?? 0) - (a.write_premium_usd ?? 0))[0]
  if (writeHeavy) {
    insights.push(locale === 'en' ? {
      kind: 'info',
      title: `Write cost · ${writeHeavy.family}`,
      detail: `Rd +$${(writeHeavy.gross_savings_usd ?? 0).toFixed(2)} · Wr -$${writeHeavy.write_premium_usd.toFixed(2)} · Net $${(writeHeavy.net_savings_usd ?? 0).toFixed(2)}`,
    } : {
      kind: 'info',
      title: `写入开销 · ${writeHeavy.family}`,
      detail: `读省 $${(writeHeavy.gross_savings_usd ?? 0).toFixed(2)} · 写扣 $${writeHeavy.write_premium_usd.toFixed(2)} · 净省 $${(writeHeavy.net_savings_usd ?? 0).toFixed(2)}`,
    })
  }

  return {
    formula: HIT_RATE_FORMULA,
    savings_note: 'est · net of cache write premium where applicable',
    totals: finalTotals,
    by_day: [...byDayMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, acc]) => ({ day, ...finalizeBucket(acc) })),
    by_model: byModel,
    by_model_family: byModelFamily,
    by_tool: byTool,
    by_project: byProject,
    insights,
  }
}
