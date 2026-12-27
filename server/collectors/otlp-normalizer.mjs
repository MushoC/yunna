// OTLP HTTP/JSON traces normalizer (zero-proxy direct GenAI SDK ingestion).

import { normalizeOtlpCacheTokens, providerFromModel } from '../lib/trace-ids.mjs'
import { ulidDeterministic } from '../lib/ulid.mjs'
import {
  buildTraceLink,
  clipSummary,
  MAX_TIMESTAMP_MS,
  nullableFiniteInt,
  nullableFiniteNum,
  projectIdOf,
  withPricedCost,
} from './normalizers-common.mjs'

const inferProviderFromModel = providerFromModel
const MAX_ANY_VALUE_DEPTH = 64 // 合法属性嵌套远到不了这么深；再深就是畸形或恶意 payload，按 400 拒收而不是递归爆栈成 500

/**
 * 畸形 payload：带 code 与 HTTP 状态 400（OTLP/HTTP 规范要求，客户端据此不再重试同一个包）。
 * @param {string} message
 * @returns {never}
 */
function invalidPayload(message) {
  /** @type {Error & { code?: string, status?: number }} */
  const err = new Error(message)
  err.code = 'YUNNA_OTLP_PAYLOAD_INVALID'
  err.status = 400
  throw err
}

// 字符串属性只认非空字符串：空串会挡住 provider 推断、把缓存口径打回 passthrough，kind / source_* 为空还会让整批写入被拒
const textAttr = value => (typeof value === 'string' && value ? value : null)

function unwrapOtlpAnyValue(val, depth = 0) {
  if (depth > MAX_ANY_VALUE_DEPTH) invalidPayload(`OTLP attribute value nested deeper than ${MAX_ANY_VALUE_DEPTH} levels`)
  if (!val || typeof val !== 'object') return null
  if ('stringValue' in val) return String(val.stringValue)
  if ('intValue' in val) return Number(val.intValue)
  if ('doubleValue' in val) return Number(val.doubleValue)
  if ('boolValue' in val) return Boolean(val.boolValue)
  if (val.arrayValue && Array.isArray(val.arrayValue.values)) {
    return val.arrayValue.values.map(item => unwrapOtlpAnyValue(item, depth + 1))
  }
  if (val.kvlistValue && Array.isArray(val.kvlistValue.values)) {
    const out = {}
    for (const kv of val.kvlistValue.values) {
      if (kv?.key) out[kv.key] = unwrapOtlpAnyValue(kv.value, depth + 1)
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

// *TimeUnixNano → 毫秒；缺失、认不出、不为正或超出 Date 上限返回 null
function nanoToMs(nanoVal) {
  if (nanoVal === undefined || nanoVal === null || nanoVal === '') return null
  let ms
  try {
    ms = Number(BigInt(String(nanoVal)) / 1_000_000n)
  } catch {
    return null
  }
  return ms >= 1 && ms <= MAX_TIMESTAMP_MS ? ms : null
}

/**
 * Normalize an OpenTelemetry OTLP/HTTP JSON payload (ExportTraceServiceRequest) -> { events, links }.
 * Fails fast with YUNNA_OTLP_PAYLOAD_INVALID on malformed payloads.
 */
export function normalizeOtlpTracesPayload(body, ctx = {}) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.resourceSpans)) {
    invalidPayload('OTLP payload must be an object containing a resourceSpans array')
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
    const resSourceKind = textAttr(resAttrs['yunna.source_kind']) ?? ctx.sourceKind ?? 'plugin'

    const scopeSpans = Array.isArray(rs.scopeSpans) ? rs.scopeSpans : []
    for (const ss of scopeSpans) {
      const spans = Array.isArray(ss?.spans) ? ss.spans : []
      for (const span of spans) {
        if (!span || typeof span !== 'object') continue
        const traceId = typeof span.traceId === 'string' && span.traceId ? span.traceId.toLowerCase() : null
        const spanId = typeof span.spanId === 'string' && span.spanId ? span.spanId.toLowerCase() : null
        if (!traceId || !spanId) {
          invalidPayload('OTLP span is missing required traceId or spanId')
        }
        const parentSpanId = typeof span.parentSpanId === 'string' && span.parentSpanId
          ? span.parentSpanId.toLowerCase()
          : null

        const attrs = { ...resAttrs, ...attributesToMap(span.attributes) }
        // 没有可用开始时间：ts_ms 退回接收时刻，event_id 的时间段取 0，导出端重试同一个 span 仍是同一个 ID；任一头认不出耗时就是未知，不记 0
        const startParsed = nanoToMs(span.startTimeUnixNano)
        const startMs = startParsed ?? fallbackMs
        const endMs = startParsed === null ? null : nanoToMs(span.endTimeUnixNano)
        const durationMs = endMs !== null && endMs >= startMs ? endMs - startMs : null

        const model = textAttr(attrs['gen_ai.response.model']) ?? textAttr(attrs['gen_ai.request.model'])
        const provider = textAttr(attrs['gen_ai.system']) ?? textAttr(attrs['gen_ai.provider.name']) ?? inferProviderFromModel(model, null)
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
        const kind = textAttr(attrs['yunna.kind'])
          ?? (opName === 'execute_tool' ? 'tool.call' : (isGenAi ? 'llm.call' : (textAttr(span.name) ?? 'otlp.span')))
        const statusCode = span.status?.code
        const status = statusCode === 2 || statusCode === 'STATUS_CODE_ERROR' ? 'error' : 'ok'

        const dedupSeed = `otlp:${traceId}:${spanId}`
        const event = {
          event_id: ulidDeterministic(dedupSeed, startParsed ?? 0),
          trace_id: traceId,
          span_id: spanId,
          parent_span_id: parentSpanId,
          link_confidence: 'exact',
          source_kind: textAttr(attrs['yunna.source_kind']) ?? resSourceKind,
          source_app: textAttr(attrs['yunna.source_app']) ?? serviceName,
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
