// Live pricing service for Yunna: combines public seed prices with optional 3-source consensus
// (LiteLLM + models.dev + OpenRouter) persisted in host.db plugin_kv.
// Never invents a $0 cost when unit prices are missing.

import { providerFromModel } from '../lib/trace-ids.mjs'
import { BUILTIN_MODEL_IDS, PRICING_SEED } from './pricing-seed.mjs'
import { estimateUsd } from './pricing-calc.mjs'
import { LITELLM_URL, lookupAllSources, normalizeLiteLLM } from './pricing-resolver.mjs'
import {
  MODELS_DEV_URL,
  OPENROUTER_URL,
  SOURCE_PRIORITY,
  consensusPrice,
  httpGetConditional,
  normalizeModelsDev,
  normalizeOpenRouter,
} from './pricing-sources.mjs'

export const PRICING_KV_PLUGIN_ID = '_system.pricing'
export const PRICING_KV_CATALOG_KEY = 'catalog'
export const STARTUP_DELAY_MS = 30_000
export const FRESH_TTL_MS = 24 * 60 * 60_000
export const UNKNOWN_REFRESH_DEBOUNCE_MS = 60 * 60_000
const NEGATIVE_CACHE_TTL_MS = FRESH_TTL_MS
const WANTED_MODELS_CAP = 256
const CATALOG_SCHEMA_VERSION = 1
const CORE_PRICE_FIELDS = ['input', 'output', 'cache_read']
const KIMI_SUBSCRIPTION_PREFIX = 'kimi-code/'

const SOURCE_FETCH = Object.freeze({
  litellm: { url: LITELLM_URL, normalize: normalizeLiteLLM },
  models_dev: { url: MODELS_DEV_URL, normalize: normalizeModelsDev },
  openrouter: { url: OPENROUTER_URL, normalize: normalizeOpenRouter },
})

export { providerFromModel }

const RELEVANT_SOURCE_PREFIXES = Object.freeze([
  'claude', 'anthropic', 'gpt', 'openai', 'o1', 'o3', 'o4', 'codex',
  'gemini', 'google', 'deepseek', 'kimi', 'moonshot', 'glm', 'zhipu', 'minimax', 'qwen',
])

const isUnitPrice = value => typeof value === 'number' && Number.isFinite(value) && value >= 0
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const normModelKey = text => String(text).toLowerCase().replaceAll('.', '-')
const THINKING_TIER_SUFFIX_RE = /(?:-tiered)?-(?:low|medium|high|xhigh)$/i
// 快照后缀两种写法都认（gpt-4o-2024-08-06 / claude-sonnet-4-5-20250929），与 canonicalModelFamily、pricing-resolver 同口径
const DATE_SUFFIX_RE = /-(?:\d{4}-\d{2}-\d{2}|\d{8})$/

export function kimiPriceModel(model, prices = {}) {
  if (typeof model !== 'string' || Object.hasOwn(prices, model)) return model
  const rest = model.startsWith(KIMI_SUBSCRIPTION_PREFIX) ? model.slice(KIMI_SUBSCRIPTION_PREFIX.length) : model
  return rest.startsWith('kimi') ? rest : `kimi-${rest}`
}

export function normalizeBillingSource(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const v = raw.trim().toLowerCase()
  if (v === 'api-key' || v === 'api_key') return 'api_key'
  return v
}

export function toCostUsage(usage) {
  if (!isPlainObject(usage)) return null
  const pick = (...keys) => {
    for (const key of keys) {
      if (typeof usage[key] === 'number' && Number.isFinite(usage[key])) return Math.max(0, usage[key])
    }
    return null
  }
  const input = pick('input', 'tokens_in')
  const output = pick('output', 'tokens_out')
  const cacheRead = pick('cache_read', 'tokens_cache_rd')
  const cacheCreate = pick('cache_create', 'cache_write', 'tokens_cache_wr')
  if (input === null && output === null && cacheRead === null && cacheCreate === null) return null
  return { input: input ?? 0, output: output ?? 0, cache_read: cacheRead ?? 0, cache_create: cacheCreate }
}

function priceSpecOf(price, extra) {
  return {
    input: price.input,
    output: price.output,
    cache_read: price.cache_read,
    cache_create: isUnitPrice(price.cache_create) ? price.cache_create : null,
    ...extra,
  }
}

function isCorePriced(price) {
  return isPlainObject(price) && CORE_PRICE_FIELDS.every(field => isUnitPrice(price[field]))
}

export function seedPriceSpecs(seed = PRICING_SEED) {
  const out = {}
  for (const [model, entry] of Object.entries(seed.prices)) {
    if (!isCorePriced(entry.price_per_mtoken)) continue
    out[model] = priceSpecOf(entry.price_per_mtoken, { origin: 'seed', source: entry.source ?? null })
  }
  return out
}

function isRelevantSourceKey(key, extraKeys) {
  if (extraKeys.has(key)) return true
  const lower = String(key).toLowerCase()
  const bare = lower.split('/').pop()
  return RELEVANT_SOURCE_PREFIXES.some(p => lower.startsWith(p) || bare.startsWith(p))
}

function pruneSourceData(data, extraKeys) {
  const out = {}
  for (const [key, value] of Object.entries(data)) {
    if (isRelevantSourceKey(key, extraKeys)) out[key] = value
  }
  return out
}

export function buildCatalogPrices({ seed = PRICING_SEED, sources = {}, wantedModels = [] } = {}) {
  const prices = seedPriceSpecs(seed)
  const wanted = [...new Set([...BUILTIN_MODEL_IDS, ...wantedModels].filter(m => typeof m === 'string' && m.trim()))]
  for (const model of wanted) {
    if (Object.hasOwn(prices, model)) continue
    const perSource = lookupAllSources(model, sources)
    const consensus = consensusPrice(perSource)
    if (!consensus || !isCorePriced(consensus.price)) continue
    prices[model] = priceSpecOf(consensus.price, {
      origin: 'consensus',
      source: `consensus:${consensus.sources.join('+')}`,
      sources: consensus.sources,
    })
  }
  return prices
}

export function createPricingService({
  hostDb = null,
  seed = PRICING_SEED,
  network = true,
  fetchConditional = httpGetConditional,
  now = () => Date.now(),
  startupDelayMs = STARTUP_DELAY_MS,
  freshTtlMs = FRESH_TTL_MS,
  unknownDebounceMs = UNKNOWN_REFRESH_DEBOUNCE_MS,
  onError = null,
} = {}) {
  // 价目 KV 只是可重建的缓存：损坏行按「无缓存」处理（种子价兜底、下次成功刷新覆盖），不能拖垮启动或让刷新永久失败
  const kvGet = key => {
    if (!hostDb?.pluginKvGet) return null
    try {
      return hostDb.pluginKvGet(PRICING_KV_PLUGIN_ID, key)
    } catch (err) {
      if (onError) onError(err)
      else console.warn(`[yunna-pricing] ignoring unreadable pricing cache ${key}: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }
  const kvSet = (key, value) => { if (hostDb?.pluginKvSet) hostDb.pluginKvSet(PRICING_KV_PLUGIN_ID, key, value) }

  let catalog = {
    schema_version: CATALOG_SCHEMA_VERSION,
    validated_at: null,
    prices: seedPriceSpecs(seed),
  }

  const stored = kvGet(PRICING_KV_CATALOG_KEY)
  if (isPlainObject(stored) && isPlainObject(stored.prices)) {
    catalog = {
      schema_version: CATALOG_SCHEMA_VERSION,
      validated_at: typeof stored.validated_at === 'string' ? stored.validated_at : null,
      prices: { ...stored.prices, ...seedPriceSpecs(seed) },
    }
  }

  const wantedModels = new Set()
  const negativeCache = new Map()
  let normIndex = new Map()
  let lastUnknownRefreshMs = 0
  let inflight = null
  let startupTimer = null
  let periodicTimer = null

  function rebuildIndex() {
    normIndex = new Map()
    for (const key of Object.keys(catalog.prices)) {
      normIndex.set(normModelKey(key), key)
    }
  }
  rebuildIndex()

  function resolvePriceEntry(model) {
    if (typeof model !== 'string' || !model.trim()) return null
    const raw = model.trim()
    const mapped = kimiPriceModel(raw, catalog.prices)
    const candidates = [
      mapped,
      raw,
      raw.includes('/') ? raw.split('/').pop() : null,
      raw.replace(THINKING_TIER_SUFFIX_RE, ''),
      raw.replace(DATE_SUFFIX_RE, ''),
      raw.replace(THINKING_TIER_SUFFIX_RE, '').replace(DATE_SUFFIX_RE, ''),
    ].filter(Boolean)

    for (const c of candidates) {
      if (Object.hasOwn(catalog.prices, c)) return { model: c, spec: catalog.prices[c] }
      const hit = normIndex.get(normModelKey(c))
      if (hit && Object.hasOwn(catalog.prices, hit)) return { model: hit, spec: catalog.prices[hit] }
    }
    return null
  }

  function getPriceSpec(model) {
    return resolvePriceEntry(model)?.spec ?? null
  }

  function priceUsage(model, usage) {
    const costUsage = toCostUsage(usage)
    if (!costUsage) return { usd: null, priced: false, reason: 'no_usage', spec: null }
    const entry = resolvePriceEntry(model)
    if (!entry) {
      noteUnknownModel(model)
      return { usd: null, priced: false, reason: 'unpriced_model', spec: null }
    }
    const spec = entry.spec
    const priceTable = {
      prices: {
        [entry.model]: {
          price_per_mtoken: {
            input: spec.input,
            output: spec.output,
            cache_read: spec.cache_read,
            cache_create: spec.cache_create,
          },
        },
      },
    }
    const usd = estimateUsd(entry.model, costUsage, priceTable)
    return {
      usd,
      priced: usd !== null,
      reason: usd !== null ? null : 'missing_price_field',
      spec,
      resolved_model: entry.model,
    }
  }

  function noteUnknownModel(model) {
    if (typeof model !== 'string' || !model.trim()) return
    const key = model.trim()
    const negUntil = negativeCache.get(key)
    if (negUntil && now() < negUntil) return
    if (wantedModels.size < WANTED_MODELS_CAP) wantedModels.add(key)
    if (network && !inflight && now() - lastUnknownRefreshMs >= unknownDebounceMs) {
      lastUnknownRefreshMs = now()
      void refresh({ force: false }).catch(err => {
        if (onError) onError(err)
        else console.warn(`[yunna-pricing] unknown-model refresh failed: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
  }

  async function refresh({ force = false } = {}) {
    if (!network) return { refreshed: false, reason: 'network_disabled', count: Object.keys(catalog.prices).length }
    if (inflight) return inflight
    inflight = (async () => {
      try {
        const nowMs = now()
        const nowIso = new Date(nowMs).toISOString()
        const sources = {}
        const extraKeys = new Set([...BUILTIN_MODEL_IDS, ...wantedModels])

        for (const sourceName of SOURCE_PRIORITY) {
          const cfg = SOURCE_FETCH[sourceName]
          const metaKey = `source:${sourceName}:meta`
          const dataKey = `source:${sourceName}:data`
          const prevMeta = kvGet(metaKey) || {}
          const prevData = kvGet(dataKey) || null
          const lastValMs = prevMeta.validated_at ? Date.parse(prevMeta.validated_at) : 0
          if (!force && prevData && Number.isFinite(lastValMs) && nowMs - lastValMs < freshTtlMs) {
            sources[sourceName] = prevData
            continue
          }
          try {
            const resp = await fetchConditional(cfg.url, {
              etag: prevMeta.etag ?? null,
              lastModified: prevMeta.last_modified ?? null,
            })
            if (resp?.status === 304 && prevData) {
              kvSet(metaKey, { ...prevMeta, validated_at: nowIso })
              sources[sourceName] = prevData
            } else if (resp?.json) {
              // httpGetConditional 契约：200 → { status, json, etag, last_modified }
              const normalized = cfg.normalize(resp.json)
              const pruned = pruneSourceData(normalized, extraKeys)
              kvSet(dataKey, pruned)
              kvSet(metaKey, {
                url: cfg.url,
                etag: resp.etag ?? null,
                last_modified: resp.last_modified ?? null,
                fetched_at: nowIso,
                validated_at: nowIso,
                count: Object.keys(pruned).length,
              })
              sources[sourceName] = pruned
            } else if (prevData) {
              sources[sourceName] = prevData
            }
          } catch {
            if (prevData) sources[sourceName] = prevData
          }
        }

        const nextPrices = buildCatalogPrices({ seed, sources, wantedModels: [...wantedModels] })
        catalog = {
          schema_version: CATALOG_SCHEMA_VERSION,
          validated_at: nowIso,
          prices: nextPrices,
        }
        rebuildIndex()
        kvSet(PRICING_KV_CATALOG_KEY, catalog)

        for (const m of wantedModels) {
          if (!resolvePriceEntry(m)) negativeCache.set(m, now() + NEGATIVE_CACHE_TTL_MS)
        }
        return { refreshed: true, validated_at: nowIso, count: Object.keys(catalog.prices).length }
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  function startBackgroundRefresh() {
    if (!network) return
    const runBg = () => {
      void refresh({ force: false }).catch(err => {
        if (onError) onError(err)
        else console.warn(`[yunna-pricing] background refresh failed: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
    startupTimer = setTimeout(runBg, startupDelayMs)
    startupTimer.unref?.()
    periodicTimer = setInterval(runBg, 60 * 60_000)
    periodicTimer.unref?.()
  }

  function close() {
    if (startupTimer) clearTimeout(startupTimer)
    if (periodicTimer) clearInterval(periodicTimer)
    startupTimer = null
    periodicTimer = null
  }

  return {
    getCatalog: () => catalog,
    getPriceSpec,
    priceUsage,
    refresh,
    startBackgroundRefresh,
    close,
  }
}
