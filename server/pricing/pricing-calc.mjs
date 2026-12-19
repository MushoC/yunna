// Shared USD / 1M-token pricing helpers for local ledger cost estimation.
import fs from 'node:fs'

export const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const PRICE_LABELS = { input: '输入', output: '输出', cache_read: '缓存读取', cache_create: '缓存写入' }
const CORE_PRICE_FIELDS = ['input', 'output', 'cache_read']
// 单价只认非负有限数：pricing.json 里手填的字符串 / NaN / Infinity / 负数按未配价，est 不出 NaN 或负数假数
const isUnitPrice = value => typeof value === 'number' && Number.isFinite(value) && value >= 0

// 「已配价」的唯一判定：est 计算（estFor）、USD 预算配价门（model-catalog modelPriced）、价目徽章（pricing_status）、
// 提案估算（estimate.mjs）、参考价解析的本地层（pricing-resolver lookupLocal）都从这里取同一口径，免得门放行了、est 却恒为 null。
// 已配价 = 型号在价目表、条目带单价对象、input / output / cache_read 三项都是非负有限数；needsCacheCreate（usage 里
// cache_create 有数值的口径：Codex / Claude / Kimi）时 cache_create 也要是——DeepSeek 等没有该字段的口径不因它未配价失去 est。
// 返回 { priced, missing, reason }：missing 是缺的单价字段，reason 是给人看的原因（priced 时为 null）。
export function pricingCoverage(model, { pricing = undefined, needsCacheCreate = false } = {}) {
  const fields = needsCacheCreate ? [...CORE_PRICE_FIELDS, 'cache_create'] : CORE_PRICE_FIELDS
  const prices = isPlainObject(pricing?.prices) ? pricing.prices : {}
  const entry = typeof model === 'string' && Object.hasOwn(prices, model) ? prices[model] : null
  if (!entry) return { priced: false, missing: [...fields], reason: `型号 ${model} 不在价目表，暂时无法估算成本。` }
  const price = isPlainObject(entry) ? entry.price_per_mtoken : null
  // 价目条目没有单价对象（不经 readPricing 的调用方传进来的 pricing）：同「未配价」，不出 est 也不抛错
  if (!isPlainObject(price)) {
    return { priced: false, missing: [...fields], reason: `价格未配置（${model}）。请在「价目与参考价」中填写单价。` }
  }
  const missing = fields.filter(field => !isUnitPrice(price[field]))
  if (missing.length) {
    return { priced: false, missing, reason: `价格未配置（${model}：${missing.map(field => PRICE_LABELS[field]).join('、')}）。请在「价目与参考价」中补全单价。` }
  }
  return { priced: true, missing: [], reason: null }
}

// 返回 { est, reason }：任一相关单价缺失 → est null + reason（绝不出假数）。
// 正式 est 只用 pricing.json（Tier 1）；外部参考价永不进本函数。
export function estFor(model, usage, pricing, billing = null) {
  if (billing?.unit === 'credit') {
    return { est: null, reason: '积分计费，单独统计，不计入估算成本' }
  }
  // cache_create 单价只在 usage 有缓存写入时才算「相关单价」：DeepSeek 口径该字段恒 null，不因 cache_create 未配价打断 est；
  // 有正数写入则必须配价，不出假数。写入为 0 时 0 × 任何单价都是 0，不要求配价（2026-12-06 真机：OpenAI 不收缓存写入费、
  // 价目里 cache_create 是 null，Pi / Codex 报 cache_create: 0 的单因此估不出、被按最贵的同家型号估）。
  // 配价门（model-catalog modelPriced）照旧按通道要求 cache_create 单价，比这里严：门放行的型号运行中一定算得出 est。
  const hasCreate = typeof usage?.cache_create === 'number' && usage.cache_create > 0
  const coverage = pricingCoverage(model, { pricing, needsCacheCreate: hasCreate })
  if (!coverage.priced) return { est: null, reason: coverage.reason }
  const price = pricing.prices[model].price_per_mtoken
  const est = (
    (usage.input ?? 0) * price.input
    + (usage.output ?? 0) * price.output
    + (usage.cache_read ?? 0) * price.cache_read
    + (hasCreate ? usage.cache_create * price.cache_create : 0)
  ) / 1e6
  return { est, reason: null }
}

// 运行中 USD 预算复核用：给定 model + 实时 usage + pricing，返回估算美元数或 null（未配价/未知型号）。
export function estimateUsd(model, usage, pricing) {
  return estFor(model, usage, pricing).est
}

// ---------------------------------------------------------------- Fallback estimation helpers
// Conservative fallback estimator when a model lacks explicit unit prices.
// 参照型号：同家（型号名第一段相同，如 gpt、claude、gemini、glm）里已定价、输出价最高的；同家一个都没价时取全表输出价最高的。
// 取最高价是为了只会高估：总闸宁可早停，不能漏算。结果带 estimated_from，界面和账上写「估价」，并给补价入口。
// 价目表里一个有价的型号都没有时返回 null（照旧记未定价）。

const modelFamily = model => model.toLowerCase().split(/[-/._:]/)[0]

function referenceModels(model, pricing) {
  const prices = isPlainObject(pricing?.prices) ? pricing.prices : {}
  const priced = Object.entries(prices)
    .filter(([id, entry]) => id !== model && isUnitPrice(entry?.price_per_mtoken?.output) && isUnitPrice(entry.price_per_mtoken.input))
    .sort(([, a], [, b]) => b.price_per_mtoken.output - a.price_per_mtoken.output || b.price_per_mtoken.input - a.price_per_mtoken.input)
    .map(([id]) => id)
  const family = modelFamily(model)
  return [...priced.filter(id => modelFamily(id) === family), ...priced.filter(id => modelFamily(id) !== family)]
}

/** 有单价按单价估，返回 { usd, estimated_from: null }；没有按参照型号估，返回 { usd, estimated_from: 参照型号 }；都估不了返回 null。 */
export function priceOrEstimateUsd(model, usage, pricing) {
  if (!model || !usage) return null
  const exact = estFor(model, usage, pricing).est
  if (exact !== null) return { usd: exact, estimated_from: null }
  for (const ref of referenceModels(model, pricing)) {
    const usd = estFor(ref, usage, pricing).est
    if (usd !== null) return { usd, estimated_from: ref }
  }
  return null
}

// 同口径，连原因一起给（统一账逐行要写「为什么没估价」）
export function estimateUsdDetail(model, usage, pricing, billing = null) {
  if (!usage) return { est: null, reason: '未返回用量' }
  if (!model) return { est: null, reason: '没记型号' }
  return estFor(model, usage, pricing, billing)
}

// Reloads pricing when file stat changes; fails fast if the file is corrupt or has no valid unit prices.
export function createPricingReader(file) {
  let cached
  return () => {
    if (!file) throw new Error('Missing pricing file path')
    const { ino, size, mtimeNs } = fs.statSync(file, { bigint: true })
    const version = `${ino}:${size}:${mtimeNs}`
    if (cached?.version === version) return cached
    const pricing = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Object.keys(pricing?.prices ?? {}).some(id => pricingCoverage(id, { pricing }).priced)) {
      throw new Error('价目表没有有效的每百万 token 单价')
    }
    cached = Object.assign((model, usage) => priceOrEstimateUsd(model, usage, pricing), { version })
    return cached
  }
}
