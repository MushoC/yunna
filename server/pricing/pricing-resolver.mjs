// Pure LiteLLM normalization & multi-source lookup helpers for Yunna pricing service.

import { findDirect } from './pricing-sources.mjs'

export const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'

const LITELLM_ALIASES = Object.freeze({
  'deepseek-chat': Object.freeze(['deepseek/deepseek-chat']),
  'deepseek-reasoner': Object.freeze(['deepseek/deepseek-reasoner']),
  'kimi-k2': Object.freeze(['moonshot/kimi-k2', 'kimi-k2']),
})

const SNAPSHOT_SUFFIX_RE = /-(\d{4}-\d{2}-\d{2}|\d{8})$/

function normalizeLiteLLMEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  const perM = tokenCost => {
    if (typeof tokenCost !== 'number' || !Number.isFinite(tokenCost) || tokenCost < 0) return null
    return Math.round(tokenCost * 1e6 * 1e6) / 1e6
  }
  return {
    input: perM(entry.input_cost_per_token),
    output: perM(entry.output_cost_per_token),
    cache_read: perM(entry.cache_read_input_token_cost),
    cache_create: perM(entry.cache_creation_input_token_cost),
  }
}

export function normalizeLiteLLM(data) {
  const normalized = {}
  for (const [key, entry] of Object.entries(data ?? {})) {
    const norm = normalizeLiteLLMEntry(entry)
    if (norm) normalized[key] = norm
  }
  return normalized
}

function lookupLiteLLM(modelId, cache) {
  if (!cache) return null
  const direct = findDirect(cache, modelId)
  if (direct) return direct
  for (const key of LITELLM_ALIASES[modelId] ?? []) {
    if (cache[key]) return { key, price: cache[key] }
  }
  return null
}

export function lookupAllSources(modelId, caches) {
  const baseId = SNAPSHOT_SUFFIX_RE.test(modelId) ? modelId.replace(SNAPSHOT_SUFFIX_RE, '') : null
  const lookups = {
    litellm: id => lookupLiteLLM(id, caches.litellm),
    models_dev: id => findDirect(caches.models_dev, id),
    openrouter: id => findDirect(caches.openrouter, id),
  }
  const found = {}
  for (const [source, lookup] of Object.entries(lookups)) {
    const hit = lookup(modelId) ?? (baseId ? lookup(baseId) : null)
    if (hit) found[source] = hit
  }
  return found
}
