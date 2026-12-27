// Codex CLI / Desktop JSONL normalizer.

import { deterministicSpanId, deterministicTraceId } from '../lib/trace-ids.mjs'
import { fail } from '../lib/errors.mjs'
import { ulidDeterministic } from '../lib/ulid.mjs'
import {
  buildTraceLink,
  clipSummary,
  codexTitleOf,
  extractTextFromContent,
  INFERRED_DURATION_MAX_MS,
  inferProviderFromModel,
  hostWindows,
  isKnownApiSession,
  nullableFiniteInt,
  parseJsonLine,
  parseTimestampMs,
  projectIdOf,
  withGitBranch,
  withPricedCost,
  withTitle,
} from './normalizers-common.mjs'

const CODEX_USAGE_FIELDS = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens']

// Codex：回复收完 − 请求发出。少一头、对不上（负数）或超过上限都不写
function codexCallDurationMs(state) {
  if (!Number.isFinite(state.lastUserTsMs) || !Number.isFinite(state.callEndTsMs)) return null
  const gap = state.callEndTsMs - state.lastUserTsMs
  return gap >= 0 && gap <= INFERRED_DURATION_MAX_MS ? gap : null
}


function pickCodexUsage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = {}
  let hasAny = false
  for (const field of CODEX_USAGE_FIELDS) {
    if (raw[field] !== undefined && raw[field] !== null) {
      out[field] = Number(raw[field]) || 0
      hasAny = true
    }
  }
  return hasAny ? out : null
}

/** 创建或从游标持久化状态恢复极简 Codex 增量解析状态（<500 B，直接落入 collector_cursors.parser_state_json）。 */
export function createCodexCollectorState(initial = null) {
  const src = initial && typeof initial === 'object' ? initial : null
  return {
    sessionId: typeof src?.sessionId === 'string' && src.sessionId ? src.sessionId : null,
    provider: typeof src?.provider === 'string' && src.provider ? src.provider : null,
    model: typeof src?.model === 'string' && src.model ? src.model : null,
    cwd: typeof src?.cwd === 'string' && src.cwd ? src.cwd : null,
    lastTotalUsage: pickCodexUsage(src?.lastTotalUsage),
    lastUserTsMs: Number.isFinite(src?.lastUserTsMs) ? src.lastUserTsMs : null, // 这一次调用的请求发出时刻（名字是旧的），推算耗时用
    callEndTsMs: Number.isFinite(src?.callEndTsMs) ? src.callEndTsMs : null, // 这一次调用的回复收完时刻
    firstCallPending: src?.firstCallPending === true, // 这一轮的第一次调用还没记账
  }
}

/** 从游标 parserState.codex 原地恢复或初始化 Codex 解析态（文件轮转时 tailer 已清空 parserState）。 */
export function ensureCodexCollectorState(parserState) {
  if (!parserState || typeof parserState !== 'object') return createCodexCollectorState()
  const existing = parserState.codex
  if (existing && typeof existing === 'object' && 'sessionId' in existing && 'lastTotalUsage' in existing) {
    return existing
  }
  parserState.codex = createCodexCollectorState(existing)
  return parserState.codex
}

function normalizeCodexUsage(raw) {
  const inputRaw = nullableFiniteInt(raw.input_tokens)
  const cacheRd = nullableFiniteInt(raw.cached_input_tokens)
  const cacheWr = nullableFiniteInt(raw.cache_write_input_tokens)
  const output = nullableFiniteInt(raw.output_tokens)
  const reasoning = nullableFiniteInt(raw.reasoning_output_tokens)
  // 口径同 local-subscription-usage.mjs：Codex 的 input_tokens 包含缓存命中与写入，需扣减避免双计
  const inputNet = inputRaw === null
    ? null
    : Math.max(0, inputRaw - (cacheRd ?? 0) - (cacheWr ?? 0))
  return {
    tokens_in: inputNet,
    tokens_out: output,
    tokens_cache_rd: cacheRd,
    tokens_cache_wr: cacheWr,
    tokens_reasoning: reasoning,
  }
}

/** 归一化一条 Codex rollout JSONL 行（原地更新极简 state，支持从 ctx.parserState.codex 自动恢复回写）→ { events, links }。 */
export function normalizeCodexLine(lineOrObj, state, ctx = {}) {
  const parserState = ctx?.parserState && typeof ctx.parserState === 'object' ? ctx.parserState : null
  const activeState = state && typeof state === 'object'
    ? state
    : (parserState ? ensureCodexCollectorState(parserState) : null)
  if (!activeState) {
    fail('DESK_COLLECTOR_INVALID', 'normalizeCodexLine 需要 state 对象')
  }
  if (parserState && parserState.codex !== activeState) {
    parserState.codex = activeState
  }
  state = activeState
  const obj = parseJsonLine(lineOrObj)
  if (!obj) return { events: [], links: [] }

  const sourceKind = ctx.sourceKind ?? 'cli'
  const sourceApp = ctx.sourceApp ?? 'codex_cli'
  const originHost = ctx.originHost ?? null
  const fallbackMs = Number.isFinite(ctx.nowMs) ? Math.trunc(ctx.nowMs) : Date.now()
  // 行里没有可用时间：ts_ms 退回当前时间，event_id 与 token 去重种子里的时间固定取 0，重读同一行不重复入账
  const lineTsMs = parseTimestampMs(obj.timestamp, null)
  const tsMs = lineTsMs ?? fallbackMs
  const idTsMs = lineTsMs ?? 0
  const rawRefJson = ctx.rawRef ? JSON.stringify(ctx.rawRef) : null
  const payload = obj.payload

  if (obj.type === 'session_meta' && payload && typeof payload === 'object') {
    if (typeof payload.id === 'string' && payload.id) state.sessionId = payload.id
    if (typeof payload.model_provider === 'string' && payload.model_provider) state.provider = payload.model_provider
    if (typeof payload.cwd === 'string' && payload.cwd) state.cwd = payload.cwd

    const sessionId = state.sessionId ? `codex:${state.sessionId}` : null
    const parentNative = payload.parent_thread_id ?? payload.forked_from_id ?? null
    const parentSessionId = typeof parentNative === 'string' && parentNative ? `codex:${parentNative}` : null
    const traceId = ctx.traceId
      ?? (parentSessionId ? deterministicTraceId(parentSessionId) : (sessionId ? deterministicTraceId(sessionId) : deterministicTraceId(`codex:${tsMs}`)))
    const spanId = sessionId ? deterministicSpanId(`session:${sessionId}`) : deterministicSpanId(`codex:meta:${tsMs}`)
    const parentSpanId = parentSessionId ? deterministicSpanId(`session:${parentSessionId}`) : (ctx.parentSpanId ?? null)

    const links = []
    if (parentSessionId && sessionId) {
      links.push(buildTraceLink({
        fromSpanId: parentSpanId,
        toSpanId: spanId,
        traceId,
        relation: payload.parent_thread_id ? 'spawned_subagent' : 'forked_from',
        confidence: 'exact',
        evidence: {
          source: 'codex_session_meta',
          parent_thread_id: payload.parent_thread_id ?? null,
          forked_from_id: payload.forked_from_id ?? null,
        },
        createdMs: tsMs,
      }))
    }

    const dedupSeed = `codex:session_meta:${state.sessionId ?? ctx.rawRef?.byte_offset ?? tsMs}`
    return {
      events: [{
        event_id: ulidDeterministic(dedupSeed, idTsMs),
        trace_id: traceId,
        span_id: spanId,
        parent_span_id: parentSpanId,
        link_confidence: 'exact',
        source_kind: sourceKind,
        source_app: sourceApp,
        ...(originHost ? { origin_host: originHost } : {}),
        project_id: projectIdOf(ctx, state.cwd),
        session_id: sessionId,
        ticket_id: ctx.ticketId ?? null,
        kind: 'session.start',
        actor: 'system',
        provider: state.provider ?? 'openai',
        model: state.model ?? null,
        status: 'ok',
        ts_ms: tsMs,
        duration_ms: null,
        billing_source: null,
        tokens_in: null,
        tokens_out: null,
        tokens_cache_rd: null,
        tokens_cache_wr: null,
        tokens_reasoning: null,
        cost_usd: null,
        summary_text: clipSummary(payload.instructions ?? `Codex session ${state.sessionId ?? ''}`),
        attrs_json: JSON.stringify({
          cwd: state.cwd,
          parent_session_id: parentSessionId,
          source_path: ctx.rawRef?.path ?? null,
          ...withGitBranch(payload.git?.branch),
          ...withTitle(codexTitleOf(ctx, state.sessionId)),
        }),
        raw_ref_json: rawRefJson,
      }],
      links,
    }
  }

  if (obj.type === 'turn_context' && payload && typeof payload === 'object') {
    if (typeof payload.model === 'string' && payload.model) state.model = payload.model
    if (typeof payload.cwd === 'string' && payload.cwd) state.cwd = payload.cwd // 会话中途换了工作目录，后面的调用跟着这一轮的目录走
    return { events: [], links: [] }
  }

  // Per-call duration = response completion timestamp - request start timestamp:
  //   - response end: `token_usage_record` timestamp (precedes tool execution wait in `token_count`)
  //   - request start: previous `token_count` or the latest user/task_started event in the turn
  if (obj.type === 'token_usage_record') {
    state.callEndTsMs = tsMs
    return { events: [], links: [] }
  }
  if (obj.type === 'event_msg' && (payload?.type === 'user_message' || payload?.type === 'task_started')) {
    state.lastUserTsMs = tsMs
    state.callEndTsMs = null // 上一轮没等到 token_count 留下的结束时刻不带进这一轮
    state.firstCallPending = true
    return { events: [], links: [] }
  }
  // 消息只在一轮的第一次调用发出之前算它的输入；之后写进来的（排队的用户消息、系统提示）请求早已发出，不能把起点往后挪
  if (obj.type === 'response_item' && payload?.type === 'message' && (payload.role === 'user' || payload.role === 'developer')) {
    if (state.firstCallPending && !Number.isFinite(state.callEndTsMs)) state.lastUserTsMs = tsMs
    return { events: [], links: [] }
  }

  if (obj.type === 'event_msg' && payload?.type === 'token_count') {
    const total = payload.info?.total_token_usage
    const last = payload.info?.last_token_usage
    if (!total || typeof total !== 'object') return { events: [], links: [] }

    const prior = state.lastTotalUsage
    state.lastTotalUsage = pickCodexUsage(total) ?? {} // 只留用量字段：整份拷进来会把任意日志内容写进 2 KB 的游标状态

    let rawUsage
    if (!prior) {
      // 首次见到累计值：续接 / 热引导的文件里 total 是整段历史累计，优先取本次的 last_token_usage，没有才退回 total
      rawUsage = last && typeof last === 'object' ? last : total
    } else {
      const delta = {}
      let allZero = true
      let anyNegative = false
      for (const f of CODEX_USAGE_FIELDS) {
        const hasVal = total[f] !== undefined && total[f] !== null
        if (!hasVal && (prior[f] === undefined || prior[f] === null)) {
          delta[f] = null
          continue
        }
        const diff = (Number(total[f]) || 0) - (Number(prior[f]) || 0)
        delta[f] = diff
        if (diff !== 0) allZero = false
        if (diff < 0) anyNegative = true
      }
      if (allZero) return { events: [], links: [] }
      rawUsage = anyNegative ? last : delta
    }
    // 累计值没变的重复 token_count 不是一次新调用，走不到这里：它不能挪起点，否则正在进行的这一次会被算短
    const inferredDurationMs = codexCallDurationMs(state)
    state.lastUserTsMs = tsMs
    state.callEndTsMs = null
    state.firstCallPending = false
    if (!rawUsage || typeof rawUsage !== 'object') return { events: [], links: [] }

    const sessionId = state.sessionId ? `codex:${state.sessionId}` : null
    const traceId = ctx.traceId ?? (sessionId ? deterministicTraceId(sessionId) : deterministicTraceId(`codex:${tsMs}`))
    const usage = normalizeCodexUsage(rawUsage)
    const isApiKey = state.provider !== null && state.provider !== 'openai'
    const dedupSeed = `codex:token:${state.sessionId ?? ''}:${idTsMs}:${ctx.rawRef?.byte_offset ?? JSON.stringify(total)}`
    const spanId = deterministicSpanId(dedupSeed)
    const parentSpanId = ctx.parentSpanId ?? (sessionId ? deterministicSpanId(`session:${sessionId}`) : null)

    const event = {
      event_id: ulidDeterministic(dedupSeed, idTsMs),
      trace_id: traceId,
      span_id: spanId,
      parent_span_id: parentSpanId,
      link_confidence: 'exact',
      source_kind: sourceKind,
      source_app: sourceApp,
      ...(originHost ? { origin_host: originHost } : {}),
      project_id: projectIdOf(ctx, state.cwd),
      session_id: sessionId,
      ticket_id: ctx.ticketId ?? null,
      kind: 'llm.call',
      actor: state.model ? `agent:codex:${state.model}` : 'agent:codex',
      provider: state.provider ?? inferProviderFromModel(state.model, 'openai'),
      model: state.model ?? null,
      status: 'ok',
      ts_ms: tsMs,
      duration_ms: inferredDurationMs,
      billing_source: isApiKey ? 'api_key' : 'subscription',
      ...usage,
      cost_usd: null,
      summary_text: clipSummary(`Codex token_count ${state.model ?? ''}`),
      attrs_json: JSON.stringify({
        cwd: state.cwd,
        source_path: ctx.rawRef?.path ?? null,
        ...hostWindows(payload.rate_limits),
        ...(inferredDurationMs !== null ? { duration_inferred: true } : {}),
        ...withTitle(codexTitleOf(ctx, state.sessionId)),
      }),
      raw_ref_json: rawRefJson,
    }
    return { events: [withPricedCost(event, ctx)], links: [] }
  }

  return { events: [], links: [] }
}
