// Unified normalizer barrel + Kimi & Antigravity normalizers.
// Vendor-specific normalizers live in claude-normalizer.mjs, codex-normalizer.mjs, and otlp-normalizer.mjs.

import { deterministicSpanId, deterministicTraceId } from '../lib/trace-ids.mjs'
import { ulidDeterministic } from '../lib/ulid.mjs'
import {
  buildLineSkippedEvent,
  buildTraceLink,
  clipSummary,
  INFERRED_DURATION_MAX_MS,
  inferProviderFromModel,
  ingestNormalized,
  isKnownApiSession,
  MAX_TIMESTAMP_MS,
  NATIVE_TITLE_MAX_CHARS,
  nativeTitleOf,
  nullableFiniteInt,
  nullableFiniteNum,
  parseJsonLine,
  parseTimestampMs,
  preloadNativeTitles,
  projectIdOf,
  readCodexThreadNames,
  takeInferredDurationMs,
  withPricedCost,
  withTitle,
} from './normalizers-common.mjs'
import { normalizeClaudeLine } from './claude-normalizer.mjs'
import { createCodexCollectorState, ensureCodexCollectorState, normalizeCodexLine } from './codex-normalizer.mjs'
import { normalizeOtlpTracesPayload } from './otlp-normalizer.mjs'

const KIMI_SUBSCRIPTION_PREFIX = 'kimi-code/'
const KIMI_SESSION_RE = /^session_[0-9a-f-]{36}$/
const KIMI_FAST_KEYWORDS = ['"usage.record"', '"step.begin"', '"turn.prompt"']

function kimiCallOf(o, sessionId) {
  if (o?.type !== 'usage.record') return null
  const u = o.usage
  // time 缺失、不是数字或超出 Date 范围的不记账（null / '' 转数字是 0，会记成 1970 年）；用量同其他家只收非负安全整数
  const ts = typeof o.time === 'number' || typeof o.time === 'string' ? Number(o.time) : Number.NaN
  if (!u || typeof u !== 'object' || !(ts >= 1 && ts <= MAX_TIMESTAMP_MS)) return null
  const n = v => nullableFiniteInt(v) ?? 0
  const model = typeof o.model === 'string' ? o.model : null
  return {
    ts, key: null, session_id: sessionId, model,
    usage: { input: n(u.inputOther), output: n(u.output), cache_read: n(u.inputCacheRead), cache_create: n(u.inputCacheCreation), reasoning: null },
    api: !model?.startsWith(KIMI_SUBSCRIPTION_PREFIX),
  }
}

// wire.jsonl 在 sessions/<工作区>/session_<uuid>/agents/<Agent>/ 下：会话号取路径里那段 session_<uuid>
function kimiSessionIdOf(sourcePath) {
  if (typeof sourcePath !== 'string' || !sourcePath) return null
  return sourcePath.split(/[\\/]/).find(part => KIMI_SESSION_RE.test(part)) ?? null
}

/**
 * 归一化一条 Kimi Code wire.jsonl 行 → { events, links }。口径同 local-subscription-usage.mjs kimiCallOf：
 * 只认 usage.record（step.end 是镜像不双计）；型号 kimi-code/ 开头走订阅，其余记 api_key。无关行返回空数组。
 * 耗时：有解析态（ctx.parserState）时按「这一步开始 → usage.record」推算。step.end 里有原生的分段耗时，但它在 usage.record 之后才写，等不到。
 */
export function normalizeKimiLine(lineOrObj, ctx = {}) {
  const obj = parseJsonLine(lineOrObj, KIMI_FAST_KEYWORDS)
  if (!obj) return { events: [], links: [] }
  const parserState = ctx.parserState && typeof ctx.parserState === 'object' ? ctx.parserState : null
  // 这一步开始的时刻：step.begin；一轮的第一步之前先有 turn.prompt，step.begin 缺了就用它
  if (obj.type === 'turn.prompt' || (obj.type === 'context.append_loop_event' && obj.event?.type === 'step.begin')) {
    if (parserState && Number.isFinite(obj.time)) parserState.kimi = { lastUserTsMs: Math.trunc(obj.time) }
    return { events: [], links: [] }
  }
  const sourcePath = ctx.rawRef?.path ?? ctx.sourcePath ?? null
  const nativeSession = ctx.sessionId ?? kimiSessionIdOf(sourcePath)
  const call = kimiCallOf(obj, nativeSession)
  if (!call) return { events: [], links: [] }

  const tsMs = Math.trunc(call.ts)
  const sessionId = nativeSession ? `kimi:${nativeSession}` : null
  const traceId = ctx.traceId ?? deterministicTraceId(sessionId ?? `kimi:${tsMs}`)
  const dedupSeed = `kimi:usage:${nativeSession ?? ''}:${sourcePath ?? ''}:${tsMs}:${ctx.rawRef?.byte_offset ?? JSON.stringify(call.usage)}`
  const inferredDurationMs = takeInferredDurationMs(parserState?.kimi, tsMs)
  const cwd = typeof ctx.kimiCwd === 'string' && ctx.kimiCwd ? ctx.kimiCwd : null
  const event = {
    event_id: ulidDeterministic(dedupSeed, tsMs),
    trace_id: traceId,
    span_id: deterministicSpanId(dedupSeed),
    parent_span_id: ctx.parentSpanId ?? (sessionId ? deterministicSpanId(`session:${sessionId}`) : null),
    link_confidence: 'exact',
    source_kind: ctx.sourceKind ?? 'cli',
    source_app: ctx.sourceApp ?? 'kimi_cli',
    ...(ctx.originHost ? { origin_host: ctx.originHost } : {}),
    project_id: projectIdOf(ctx, cwd),
    session_id: sessionId,
    ticket_id: ctx.ticketId ?? null,
    kind: 'llm.call',
    actor: call.model ? `agent:kimi:${call.model}` : 'agent:kimi',
    provider: 'moonshot',
    model: call.model,
    status: 'ok',
    ts_ms: tsMs,
    duration_ms: inferredDurationMs,
    billing_source: call.api ? 'api_key' : 'subscription',
    tokens_in: call.usage.input,
    tokens_out: call.usage.output,
    tokens_cache_rd: call.usage.cache_read,
    tokens_cache_wr: call.usage.cache_create,
    tokens_reasoning: null,
    cost_usd: null,
    summary_text: clipSummary(`Kimi usage.record ${call.model ?? ''}`),
    attrs_json: JSON.stringify({
      agent_id: typeof obj.agentId === 'string' ? obj.agentId : null,
      ...(cwd ? { cwd } : {}),
      source_path: sourcePath,
      ...(inferredDurationMs !== null ? { duration_inferred: true } : {}),
      ...withTitle(ctx.kimiTitle),
    }),
    raw_ref_json: ctx.rawRef ? JSON.stringify(ctx.rawRef) : null,
  }
  return { events: [withPricedCost(event, ctx)], links: [] }
}

// ---------------------------------------------------------------- 2c. 采集缺口

/**
 * 采集器跳过一行超长记录时记的账本事件：哪个文件、第几行、多少字节。meta 是 tailer 给 onOversizedLine 的那份。
 * 不挂会话号：挂了会把 sessions_view 里原会话的来源和预览改写成这一条；要对回会话，用 attrs.source_path。

/** 归一化一条 Gemini / Antigravity（agy）步记录或 JSONL 帧 → { events, links }。 */
export function normalizeAgyRecord(recordOrLine, ctx = {}) {
  const rec = parseJsonLine(recordOrLine)
  if (!rec) return { events: [], links: [] }

  const sourceKind = ctx.sourceKind ?? 'desktop_app'
  const sourceApp = ctx.sourceApp ?? 'antigravity'
  const originHost = ctx.originHost ?? null
  const projectId = projectIdOf(ctx, rec.project_dir ?? rec.cwd)
  const fallbackMs = Number.isFinite(ctx.nowMs) ? Math.trunc(ctx.nowMs) : Date.now()
  const tsMs = parseTimestampMs(rec.ts_ms ?? rec.timestamp ?? rec.last_modified_time ?? rec.created_at, fallbackMs)

  const convId = rec.conversation_id ?? rec.id ?? ctx.conversationId ?? null
  const sessionId = convId ? `agy:${String(convId).toLowerCase()}` : (ctx.sessionId ?? null)
  const parentConvId = rec.parent_conversation_id ?? rec.parent_id ?? null
  const parentSessionId = parentConvId ? `agy:${String(parentConvId).toLowerCase()}` : null
  const traceId = ctx.traceId
    ?? (parentSessionId ? deterministicTraceId(parentSessionId) : (sessionId ? deterministicTraceId(sessionId) : deterministicTraceId(`agy:${tsMs}`)))

  const links = []
  if (parentSessionId && sessionId) {
    links.push(buildTraceLink({
      fromSpanId: deterministicSpanId(`session:${parentSessionId}`),
      toSpanId: deterministicSpanId(`session:${sessionId}`),
      traceId,
      relation: 'forked_from',
      confidence: 'exact',
      evidence: { source: 'agy_parent_conversation_id', parent_conversation_id: parentConvId },
      createdMs: tsMs,
    }))
  }

  const usage = rec.usage && typeof rec.usage === 'object' ? rec.usage : null
  const hasUsage = usage !== null
  let kind = 'turn.assistant'
  let actor = 'agent:agy'
  if (rec.step_type === 14 || rec.role === 'user') {
    kind = 'turn.user'
    actor = 'owner'
  } else if (rec.event === 'init') {
    kind = 'session.start'
    actor = 'system'
  } else if (rec.event === 'tool_call' || rec.step_type === 132) {
    kind = 'tool.call'
  } else if (hasUsage) {
    kind = 'llm.call'
  }

  const model = typeof rec.model === 'string' && rec.model ? rec.model : (ctx.model ?? null)
  const stepIdx = rec.idx ?? rec.step_idx ?? rec.event ?? tsMs
  const dedupSeed = `agy:${convId ?? ''}:${stepIdx}:${kind}`
  const spanId = rec.event === 'init' && sessionId
    ? deterministicSpanId(`session:${sessionId}`)
    : deterministicSpanId(dedupSeed)
  const parentSpanId = ctx.parentSpanId
    ?? (rec.event === 'init' && parentSessionId
      ? deterministicSpanId(`session:${parentSessionId}`)
      : (sessionId && kind !== 'session.start' ? deterministicSpanId(`session:${sessionId}`) : null))

  const summary = clipSummary(rec.text ?? rec.summary ?? rec.preview ?? rec.title ?? rec.tool_name)
  const rawRef = ctx.rawRef ?? (convId !== null && rec.idx !== undefined
    ? { agy_db: `${String(convId).toLowerCase()}#${rec.idx}` }
    : null)

  const event = {
    event_id: ulidDeterministic(dedupSeed, tsMs),
    trace_id: traceId,
    span_id: spanId,
    parent_span_id: parentSpanId,
    link_confidence: 'exact',
    source_kind: sourceKind,
    source_app: sourceApp,
    ...(originHost ? { origin_host: originHost } : {}),
    project_id: projectId,
    session_id: sessionId,
    ticket_id: ctx.ticketId ?? null,
    kind,
    actor: model && kind !== 'turn.user' && kind !== 'session.start' ? `agent:agy:${model}` : actor,
    provider: inferProviderFromModel(model, 'google'),
    model,
    status: rec.status ?? 'ok',
    ts_ms: tsMs,
    duration_ms: nullableFiniteInt(rec.duration_ms),
    billing_source: hasUsage ? (rec.billing_source ?? (rec.api ? 'api_key' : 'subscription')) : null,
    tokens_in: hasUsage ? nullableFiniteInt(usage.input ?? usage.input_tokens) : null,
    tokens_out: hasUsage ? nullableFiniteInt(usage.output ?? usage.output_tokens) : null,
    tokens_cache_rd: hasUsage ? nullableFiniteInt(usage.cache_read ?? usage.cache_read_input_tokens) : null,
    tokens_cache_wr: hasUsage ? nullableFiniteInt(usage.cache_create ?? usage.cache_creation_input_tokens) : null,
    tokens_reasoning: hasUsage ? nullableFiniteInt(usage.reasoning ?? usage.reasoning_tokens) : null,
    cost_usd: nullableFiniteNum(rec.cost_usd),
    summary_text: summary,
    attrs_json: JSON.stringify({
      title: typeof rec.title === 'string' ? rec.title : undefined,
      cwd: rec.project_dir ?? rec.cwd ?? null,
      parent_session_id: parentSessionId,
    }),
    raw_ref_json: rawRef ? JSON.stringify(rawRef) : null,
  }
  return { events: [withPricedCost(event, ctx)], links }
}

// ---------------------------------------------------------------- 4. Desk 原生总线事件

export {
  deterministicTraceId,
  deterministicSpanId,
  INFERRED_DURATION_MAX_MS,
  NATIVE_TITLE_MAX_CHARS,
  buildTraceLink,
  nativeTitleOf,
  readCodexThreadNames,
  preloadNativeTitles,
  buildLineSkippedEvent,
  ingestNormalized,
  normalizeClaudeLine,
  createCodexCollectorState,
  ensureCodexCollectorState,
  normalizeCodexLine,
  normalizeOtlpTracesPayload,
}
