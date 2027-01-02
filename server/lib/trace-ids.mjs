// Pure trace/span ID helpers, model->provider mapping, and OTLP cache-token normalization.
// Zero I/O, zero dependencies on storage, pricing network, or analytics modules.

import crypto from 'node:crypto'

const TRACE_ID_BYTES = 16
const SPAN_ID_BYTES = 8

const MODEL_PROVIDER_PREFIXES = Object.freeze([
  ['claude', 'anthropic'],
  ['gpt', 'openai'],
  ['o1', 'openai'],
  ['o3', 'openai'],
  ['o4', 'openai'],
  ['gemini', 'google'],
  ['kimi', 'moonshot'],
  ['moonshot', 'moonshot'],
  ['glm', 'zhipu'],
  ['deepseek', 'deepseek'],
  ['grok', 'xai'],
  ['cursor-grok', 'xai'],
  ['xai', 'xai'],
])

const OTLP_INCLUSIVE_INPUT_PROVIDERS = new Set([
  'openai',
  'google',
  'gemini',
  'google_gemini',
  'vertex_ai',
  'deepseek',
  'xai',
  'moonshot',
])

/** @returns {string} 32-char lowercase hex W3C trace_id */
export function randomTraceId() {
  return crypto.randomBytes(TRACE_ID_BYTES).toString('hex')
}

/** @returns {string} 16-char lowercase hex W3C span_id */
export function randomSpanId() {
  return crypto.randomBytes(SPAN_ID_BYTES).toString('hex')
}

/**
 * Deterministic 32-char lowercase hex W3C trace_id from seed.
 * @param {string} seed
 * @returns {string}
 */
export function deterministicTraceId(seed) {
  return crypto.createHash('sha256').update(`trace:${seed}`, 'utf8').digest('hex').slice(0, 32)
}

/**
 * Deterministic 16-char lowercase hex W3C span_id from seed.
 * @param {string} seed
 * @returns {string}
 */
export function deterministicSpanId(seed) {
  return crypto.createHash('sha256').update(`span:${seed}`, 'utf8').digest('hex').slice(0, 16)
}

/**
 * Infer canonical provider ID from model name.
 * @param {string | null | undefined} model
 * @param {string | null} [fallback]
 * @returns {string | null}
 */
export function providerFromModel(model, fallback = null) {
  if (typeof model !== 'string' || !model) return fallback
  const scoped = model.toLowerCase()
  const bare = scoped.split('/').pop() ?? scoped
  for (const [prefix, provider] of MODEL_PROVIDER_PREFIXES) {
    if (bare.startsWith(prefix) || scoped.startsWith(prefix)) return provider
  }
  if (scoped.includes('codex')) return 'openai'
  return fallback
}

/**
 * Normalize OTLP token counters so `tokens_in` is always NET uncached input tokens.
 * @param {{
 *   provider?: string | null,
 *   inputTokens?: number | null,
 *   cacheReadTokens?: number | null,
 *   cacheWriteTokens?: number | null,
 *   inputIsNet?: boolean,
 * }} [opts]
 * @returns {{ tokens_in: number | null, tokens_cache_rd: number | null, tokens_cache_wr: number | null, cache_norm: string }}
 */
export function normalizeOtlpCacheTokens({
  provider = null,
  inputTokens = null,
  cacheReadTokens = null,
  cacheWriteTokens = null,
  inputIsNet = false,
} = {}) {
  const inp = typeof inputTokens === 'number' && Number.isFinite(inputTokens) ? Math.max(0, Math.trunc(inputTokens)) : null
  const rd = typeof cacheReadTokens === 'number' && Number.isFinite(cacheReadTokens) ? Math.max(0, Math.trunc(cacheReadTokens)) : null
  const wr = typeof cacheWriteTokens === 'number' && Number.isFinite(cacheWriteTokens) ? Math.max(0, Math.trunc(cacheWriteTokens)) : null
  if (inp === null) {
    return { tokens_in: null, tokens_cache_rd: rd, tokens_cache_wr: wr, cache_norm: 'no_input' }
  }
  if (inputIsNet) {
    return { tokens_in: inp, tokens_cache_rd: rd, tokens_cache_wr: wr, cache_norm: 'explicit_net' }
  }
  const p = typeof provider === 'string' ? provider.trim().toLowerCase() : ''
  if (p && OTLP_INCLUSIVE_INPUT_PROVIDERS.has(p) && (rd !== null || wr !== null)) {
    const deducted = Math.max(0, inp - (rd ?? 0) - (wr ?? 0))
    return {
      tokens_in: deducted,
      tokens_cache_rd: rd,
      tokens_cache_wr: wr,
      cache_norm: 'deducted_inclusive_input',
    }
  }
  return {
    tokens_in: inp,
    tokens_cache_rd: rd,
    tokens_cache_wr: wr,
    cache_norm: p === 'anthropic' ? 'anthropic_native_net' : 'passthrough',
  }
}
