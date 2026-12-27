// Claude Code / Desktop JSONL normalizer.

import crypto from 'node:crypto'
import { deterministicSpanId, deterministicTraceId } from '../lib/trace-ids.mjs'
import { ulidDeterministic } from '../lib/ulid.mjs'
import {
  buildTraceLink,
  clipSummary,
  extractTextFromContent,
  inferProviderFromModel,
  hostWindows,
  isKnownApiSession,
  nativeTitleOf,
  nullableFiniteInt,
  nullableFiniteNum,
  parseJsonLine,
  parseTimestampMs,
  projectIdOf,
  takeInferredDurationMs,
  withGitBranch,
  withPricedCost,
  withTitle,
} from './normalizers-common.mjs'

const CLAUDE_FAST_KEYWORDS = ['"user"', '"assistant"', '"usage"', '"title"', '"derived-from"', '"summary"', '"tool_use"', '"custom-title"', '"ai-title"']
const CLAUDE_DERIVED_RELATION = new Map([['fork', 'forked_from'], ['subprocess', 'spawned_subagent'], ['launch', 'spawned_subagent']])
const CLAUDE_SEEN_CALL_KEYS_MAX = 64
const CLAUDE_PARSER_STATE_BUDGET_BYTES = 1900

// Claude (message_id, request_id) → 10 位 base64url（60 bit 熵，64 条碰撞概率 < 2e-15），防游标超 2 KB 上限
function claudeCallFingerprint(messageId, requestId) {
  return crypto.createHash('sha256').update(`${messageId}\0${requestId}`, 'utf8').digest('base64url').slice(0, 10)
}


function trimClaudeCallKeysToBudget(turnState) {
  if (!turnState || !Array.isArray(turnState.callKeys)) return
  while (turnState.callKeys.length > CLAUDE_SEEN_CALL_KEYS_MAX) turnState.callKeys.shift()
  while (turnState.callKeys.length > 0 && Buffer.byteLength(JSON.stringify({ claude: turnState }), 'utf8') > CLAUDE_PARSER_STATE_BUDGET_BYTES) {
    turnState.callKeys.shift()
  }
}

// Claude 的轮次状态挂在游标解析态 parserState.claude 上（一个文件一份，换会话即重置）；没有解析态（单行调用）返回 null
function claudeTurnState(ctx, nativeSession) {
  const parserState = ctx.parserState
  if (!parserState || typeof parserState !== 'object') return null
  if (!parserState.claude || typeof parserState.claude !== 'object' || parserState.claude.sessionId !== nativeSession) {
    parserState.claude = { sessionId: nativeSession, lastUserTsMs: null, customTitle: null, aiTitle: null, callKeys: [] }
  } else if (!Array.isArray(parserState.claude.callKeys)) {
    parserState.claude.callKeys = []
  }
  return parserState.claude
}

function rememberClaudeCallKey(turnState, fp) {
  if (!turnState || !fp) return
  turnState.callKeys.push(fp)
  trimClaudeCallKeysToBudget(turnState)
}

// 同会话的有效原生标题：用户改名（custom-title）优先于自动生成（ai-title）
function claudeTitleOf(turnState) {
  if (!turnState) return null
  return turnState.customTitle ?? turnState.aiTitle ?? null
}


/** 归一化一条 Claude Code / Claude Desktop JSONL 行 → { events, links }。无关行返回空数组。 */
export function normalizeClaudeLine(lineOrObj, ctx = {}) {
  const obj = parseJsonLine(lineOrObj, CLAUDE_FAST_KEYWORDS)
  if (!obj) return { events: [], links: [] }

  const sourceKind = ctx.sourceKind ?? 'cli'
  const sourceApp = ctx.sourceApp ?? 'claude_cli'
  const originHost = ctx.originHost ?? null
  const projectId = projectIdOf(ctx, obj.cwd ?? ctx.cwd)
  const fallbackMs = Number.isFinite(ctx.nowMs) ? Math.trunc(ctx.nowMs) : Date.now()
  // 行里没有可用时间：ts_ms 退回当前时间，event_id 的时间段固定取 0，重读同一行得到同一个 ID，不重复入账
  const lineTsMs = parseTimestampMs(obj.timestamp, null)
  const tsMs = lineTsMs ?? fallbackMs
  const idTsMs = lineTsMs ?? 0
  const nativeSession = typeof obj.sessionId === 'string' && obj.sessionId ? obj.sessionId : (ctx.sessionId ?? null)
  const sessionId = nativeSession ? `claude:${nativeSession}` : null
  const traceId = ctx.traceId ?? (sessionId ? deterministicTraceId(sessionId) : deterministicTraceId(`claude:${tsMs}`))
  const rawRefJson = ctx.rawRef ? JSON.stringify(ctx.rawRef) : null
  const links = []

  // 原生派生谱系（exact）：这个会话是从哪个会话来的。sessions 是累积清单——自己压缩、恢复时带一条 id 等于自己的，
  // 启动方不明时 id 是 null，这两种都不是父会话。Claude 没有会话级事件，读侧按 evidence 里的两个会话号认父子
  if (obj.type === 'derived-from') {
    for (const from of Array.isArray(obj.sessions) ? obj.sessions : []) {
      const parentNative = typeof from?.id === 'string' ? from.id : ''
      if (!parentNative || !nativeSession || parentNative === nativeSession) continue
      const parentSessionId = `claude:${parentNative}`
      links.push(buildTraceLink({
        fromSpanId: deterministicSpanId(`session:${parentSessionId}`),
        toSpanId: deterministicSpanId(`session:${sessionId}`),
        traceId,
        relation: CLAUDE_DERIVED_RELATION.get(from.via) ?? 'handoff_to',
        confidence: 'exact',
        evidence: { source: 'claude_derived_from', via: from.via ?? null, session_id: sessionId, parent_session_id: parentSessionId },
        createdMs: tsMs,
      }))
    }
    return { events: [], links }
  }

  // 原生标题行（/rename 写 custom-title，自动生成写 ai-title，同一标题会重复写很多行）：只更新解析态、不产事件；
  // 同会话后续事件带上 attrs.title，host-db 投影到 sessions_view.title（改名随下一条事件生效）
  if (obj.type === 'custom-title' || obj.type === 'ai-title') {
    const turnState = claudeTurnState(ctx, nativeSession)
    if (turnState) {
      const title = nativeTitleOf(obj.type === 'custom-title' ? obj.customTitle : obj.aiTitle)
      if (obj.type === 'custom-title') turnState.customTitle = title
      else turnState.aiTitle = title
      trimClaudeCallKeysToBudget(turnState)
    }
    return { events: [], links }
  }

  if (obj.type === 'user') {
    const turnState = claudeTurnState(ctx, nativeSession)
    const title = claudeTitleOf(turnState)
    if (turnState) turnState.lastUserTsMs = tsMs
    const summary = extractTextFromContent(obj.message?.content ?? obj.content)
    const dedupSeed = `claude:user:${nativeSession ?? ''}:${obj.uuid ?? ctx.rawRef?.byte_offset ?? tsMs}`
    const spanId = obj.uuid
      ? deterministicSpanId(`claude:msg:${nativeSession ?? ''}:${obj.uuid}`)
      : deterministicSpanId(dedupSeed)
    const parentSpanId = obj.parentUuid ? deterministicSpanId(`claude:msg:${nativeSession ?? ''}:${obj.parentUuid}`) : null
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
        project_id: projectId,
        session_id: sessionId,
        ticket_id: ctx.ticketId ?? null,
        kind: 'turn.user',
        actor: 'owner',
        provider: null,
        model: null,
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
        summary_text: summary,
        attrs_json: JSON.stringify({ cwd: obj.cwd ?? ctx.cwd ?? null, source_path: ctx.rawRef?.path ?? null, ...withGitBranch(obj.gitBranch), ...withTitle(title) }),
        raw_ref_json: rawRefJson,
      }],
      links,
    }
  }

  if (obj.type === 'assistant') {
    const msg = obj.message
    if (!msg || typeof msg !== 'object') return { events: [], links }
    const model = typeof msg.model === 'string' && msg.model !== '<synthetic>' ? msg.model : null
    const usage = msg.usage && typeof msg.usage === 'object' && msg.model !== '<synthetic>' ? msg.usage : null
    const dedupKey = msg.id && obj.requestId
      ? `claude:call:${msg.id}:${obj.requestId}`
      : `claude:asst:${nativeSession ?? ''}:${obj.uuid ?? ctx.rawRef?.byte_offset ?? tsMs}`
    const turnState = claudeTurnState(ctx, nativeSession)
    // Claude 一次回复按 thinking/text/tool_use 拆多行、每行带同一份 usage 且时间戳可差数秒；
    // 无 parserState 的无状态单行调用无法跨行去重，有游标解析态时同 (message.id, requestId) 仅首行记 llm.call 与用量，后续块转 turn.assistant 保留摘要与原 event_id 幂等性
    const callFp = usage !== null && msg.id && obj.requestId ? claudeCallFingerprint(msg.id, obj.requestId) : null
    const isDuplicateCall = Boolean(callFp && turnState && turnState.callKeys.includes(callFp))
    const hasUsage = usage !== null && !isDuplicateCall
    if (hasUsage && callFp && turnState) rememberClaudeCallKey(turnState, callFp)
    // 本机记录不区分订阅和 API Key：已知走 API Key 的会话（ctx.apiSessionIds / forceApiKey）标 api_key，不误判为订阅
    const isClaudeSub = typeof model === 'string' && model.startsWith('claude-') && !isKnownApiSession(ctx, nativeSession, sessionId)
    const provider = inferProviderFromModel(model, 'anthropic')
    const nativeDurationMs = nullableFiniteInt(obj.durationMs)
    const title = claudeTitleOf(turnState)
    const inferredDurationMs = hasUsage && nativeDurationMs === null
      ? takeInferredDurationMs(turnState, tsMs)
      : null

    const spanId = obj.uuid
      ? deterministicSpanId(`claude:msg:${nativeSession ?? ''}:${obj.uuid}`)
      : deterministicSpanId(dedupKey)
    const parentSpanId = obj.parentUuid
      ? deterministicSpanId(`claude:msg:${nativeSession ?? ''}:${obj.parentUuid}`)
      : (ctx.parentSpanId ?? null)

    const summary = extractTextFromContent(msg.content)
    const event = {
      event_id: ulidDeterministic(dedupKey, idTsMs),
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
      kind: hasUsage ? 'llm.call' : 'turn.assistant',
      actor: model ? `agent:claude:${model}` : 'agent:claude',
      provider,
      model,
      status: 'ok',
      ts_ms: tsMs,
      duration_ms: nativeDurationMs ?? inferredDurationMs,
      billing_source: hasUsage ? (isClaudeSub ? 'subscription' : 'api_key') : null,
      tokens_in: hasUsage ? nullableFiniteInt(usage.input_tokens) : null,
      tokens_out: hasUsage ? nullableFiniteInt(usage.output_tokens) : null,
      tokens_cache_rd: hasUsage ? nullableFiniteInt(usage.cache_read_input_tokens) : null,
      tokens_cache_wr: hasUsage ? nullableFiniteInt(usage.cache_creation_input_tokens) : null,
      tokens_reasoning: null,
      cost_usd: isDuplicateCall ? null : nullableFiniteNum(obj.costUSD ?? obj.cost_usd),
      summary_text: summary,
      attrs_json: JSON.stringify({
        message_id: msg.id ?? null,
        request_id: obj.requestId ?? null,
        cwd: obj.cwd ?? ctx.cwd ?? null,
        source_path: ctx.rawRef?.path ?? null,
        ...hostWindows(obj.rate_limits ?? msg.rate_limits ?? usage?.rate_limits),
        ...(isDuplicateCall ? { usage_of: dedupKey } : {}),
        ...(inferredDurationMs !== null ? { duration_inferred: true } : {}),
        ...withTitle(title),
      }),
      raw_ref_json: rawRefJson,
    }
    return { events: [withPricedCost(event, ctx)], links }
  }

  return { events: [], links }
}
