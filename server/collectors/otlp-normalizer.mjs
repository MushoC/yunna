// OTLP HTTP/JSON traces normalizer (zero-proxy direct GenAI SDK ingestion).

import { fail } from '../lib/errors.mjs'
import { normalizeOtlpCacheTokens, providerFromModel } from '../lib/trace-ids.mjs'
import { ulidDeterministic } from '../lib/ulid.mjs'
import {
  buildTraceLink,
  clipSummary,
  nullableFiniteInt,
  nullableFiniteNum,
  projectIdOf,
  withPricedCost,
} from './normalizers-common.mjs'

const inferProviderFromModel = providerFromModel

function unwrapOtlpAnyValue(val) {
  if (!val || typeof val !== 'object') return null
  if ('stringValue' in val) return String(val.stringValue)
  if ('intValue' in val) return Number(val.intValue)
  if ('doubleValue' in val) return Number(val.doubleValue)
  if ('boolValue' in val) return Boolean(val.boolValue)
  if (val.arrayValue && Array.isArray(val.arrayValue.values)) {
    return val.arrayValue.values.map(unwrapOtlpAnyValue)
  }
  if (val.kvlistValue && Array.isArray(val.kvlistValue.values)) {
    const out = {}
    for (const kv of val.kvlistValue.values) {
      if (kv?.key) out[kv.key] = unwrapOtlpAnyValue(kv.value)
    }
    return out
  }
  return null
}

function attributesToMap(attributes) {
  const out = {}
  if (!Array.isArray(attributes)) return out
  for (const attr of attributes) {
    if (attr && typeof attr.key === 'string') {
      out[attr.key] = unwrapOtlpAnyValue(attr.value)
    }
  }
  return out
}

function nanoToMs(nanoVal, fallbackMs) {
  if (nanoVal === undefined || nanoVal === null || nanoVal === '') return fallbackMs
  try {
    return Number(BigInt(String(nanoVal)) / 1_000_000n)
  } catch {
    return fallbackMs
  }
}

/**
 * Normalize an OpenTelemetry OTLP/HTTP JSON payload (ExportTraceServiceRequest) -> { events, links }.
 * Fails fast with YUNNA_OTLP_PAYLOAD_INVALID on malformed payloads.
 */
export function normalizeOtlpTracesPayload(body, ctx = {}) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.resourceSpans)) {
    fail('YUNNA_OTLP_PAYLOAD_INVALID', 'OTLP payload must be an object containing a resourceSpans array')
  }

  const fallbackMs = Number.isFinite(ctx.nowMs) ? Math.trunc(ctx.nowMs) : Date.now()
  const originHost = ctx.originHost ?? null
  const events = []
  const links = []

  for (const rs of body.resourceSpans) {
    if (!rs || typeof rs !== 'object') continue
    const resAttrs = attributesToMap(rs.resource?.attributes)
    const serviceName = typeof resAttrs['service.name'] === 'string' && resAttrs['service.name']
      ? resAttrs['service.name']
      : (ctx.sourceApp ?? 'otlp')
    const resSourceKind = typeof resAttrs['yunna.source_kind'] === 'string'
      ? resAttrs['yunna.source_kind']
      : (ctx.sourceKind ?? 'plugin')

    const scopeSpans = Array.isArray(rs.scopeSpans) ? rs.scopeSpans : []
    for (const ss of scopeSpans) {
      const spans = Array.isArray(ss?.spans) ? ss.spans : []
      for (const span of spans) {
        if (!span || typeof span !== 'object') continue
        const traceId = typeof span.traceId === 'string' && span.traceId ? span.traceId.toLowerCase() : null
        const spanId = typeof span.spanId === 'string' && span.spanId ? span.spanId.toLowerCase() : null
        if (!traceId || !spanId) {
          fail('YUNNA_OTLP_PAYLOAD_INVALID', 'OTLP span is missing required traceId or spanId')
        }
        const parentSpanId = typeof span.parentSpanId === 'string' && span.parentSpanId
          ? span.parentSpanId.toLowerCase()
          : null

        const attrs = { ...resAttrs, ...attributesToMap(span.attributes) }
        const startMs = nanoToMs(span.startTimeUnixNano, fallbackMs)
        const endMs = span.endTimeUnixNano !== undefined && span.endTimeUnixNano !== null
          ? nanoToMs(span.endTimeUnixNano, startMs)
          : null
        const durationMs = endMs !== null && endMs >= startMs ? endMs - startMs : null

        const model = attrs['gen_ai.response.model'] ?? attrs['gen_ai.request.model'] ?? null
        const provider = attrs['gen_ai.system'] ?? attrs['gen_ai.provider.name'] ?? inferProviderFromModel(model, null)
        const opName = attrs['gen_ai.operation.name'] ?? null
        const rawTokensIn = nullableFiniteInt(attrs['gen_ai.usage.input_tokens'] ?? attrs['gen_ai.usage.prompt_tokens'])
        const tokensOut = nullableFiniteInt(attrs['gen_ai.usage.output_tokens'] ?? attrs['gen_ai.usage.completion_tokens'])
        const rawCacheRd = nullableFiniteInt(attrs['gen_ai.usage.cache_read.input_tokens'] ?? attrs['gen_ai.usage.cached_tokens'])
        const rawCacheWr = nullableFiniteInt(attrs['gen_ai.usage.cache_creation.input_tokens'] ?? attrs['gen_ai.usage.cache_write.input_tokens'])
        const normCache = normalizeOtlpCacheTokens({
          provider,
          inputTokens: rawTokensIn,
          cacheReadTokens: rawCacheRd,
          cacheWriteTokens: rawCacheWr,
          inputIsNet: attrs['yunna.input_is_net'] === true || attrs['yunna.input_is_net'] === 'true',
        })
        const tokensIn = normCache.tokens_in
        const tokensCacheRd = normCache.tokens_cache_rd
        const tokensCacheWr = normCache.tokens_cache_wr
        if (normCache.cache_norm) attrs['yunna.cache_norm'] = normCache.cache_norm
        const tokensReasoning = nullableFiniteInt(attrs['gen_ai.usage.reasoning_tokens'])
        const costUsd = nullableFiniteNum(attrs['yunna.cost_usd'] ?? attrs['gen_ai.usage.cost'])

        const isGenAi = Boolean(provider || model || opName || tokensIn !== null || tokensOut !== null)
        const kind = typeof attrs['yunna.kind'] === 'string'
          ? attrs['yunna.kind']
          : (opName === 'execute_tool' ? 'tool.call' : (isGenAi ? 'llm.call' : (span.name || 'otlp.span')))
        const statusCode = span.status?.code
        const status = statusCode === 2 || statusCode === 'STATUS_CODE_ERROR' ? 'error' : 'ok'

        const dedupSeed = `otlp:${traceId}:${spanId}`
        const event = {
          event_id: ulidDeterministic(dedupSeed, startMs),
          trace_id: traceId,
          span_id: spanId,
          parent_span_id: parentSpanId,
          link_confidence: 'exact',
          source_kind: typeof attrs['yunna.source_kind'] === 'string' ? attrs['yunna.source_kind'] : resSourceKind,
          source_app: typeof attrs['yunna.source_app'] === 'string' ? attrs['yunna.source_app'] : serviceName,
          ...(originHost ? { origin_host: originHost } : {}),
          project_id: typeof attrs['yunna.project_id'] === 'string' ? attrs['yunna.project_id'] : (ctx.projectId ?? null),
          session_id: typeof attrs['yunna.session_id'] === 'string' ? attrs['yunna.session_id'] : (ctx.sessionId ?? null),
          ticket_id: typeof attrs['yunna.ticket_id'] === 'string' ? attrs['yunna.ticket_id'] : (ctx.ticketId ?? null),
          group_id: typeof attrs['yunna.group_id'] === 'string' ? attrs['yunna.group_id'] : null,
          kind,
          actor: typeof attrs['yunna.actor'] === 'string' ? attrs['yunna.actor'] : serviceName,
          provider: provider ? String(provider) : null,
          model: model ? String(model) : null,
          status,
          ts_ms: startMs,
          duration_ms: durationMs,
          billing_source: typeof attrs['yunna.billing_source'] === 'string'
            ? attrs['yunna.billing_source']
            : (isGenAi ? 'api_key' : null),
          tokens_in: tokensIn,
          tokens_out: tokensOut,
          tokens_cache_rd: tokensCacheRd,
          tokens_cache_wr: tokensCacheWr,
          tokens_reasoning: tokensReasoning,
          cost_usd: costUsd,
          summary_text: clipSummary(attrs['yunna.summary'] ?? span.name ?? `${serviceName} ${model ?? ''}`),
          attrs_json: JSON.stringify(attrs),
          raw_ref_json: null,
        }
        events.push(event)

        if (parentSpanId) {
          links.push(buildTraceLink({
            fromSpanId: parentSpanId,
            toSpanId: spanId,
            traceId,
            relation: 'otlp_parent',
            confidence: 'exact',
            evidence: { source: 'otlp_parent_span_id', service: serviceName },
            createdMs: startMs,
          }))
        }
      }
    }
  }

  return { events, links }
}
