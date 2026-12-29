// Pi sessions are append-only trees. Persist only header metadata and the current title in the tail cursor.
import path from 'node:path'
import { redactEgressText } from '../lib/egress-redact.mjs'
import { deterministicSpanId, deterministicTraceId } from '../lib/trace-ids.mjs'
import { ulidDeterministic } from '../lib/ulid.mjs'
import {
  buildTraceLink, clipSummary, nativeTitleOf, nullableFiniteInt, nullableFiniteNum,
  parseJsonLine, parseTimestampMs, projectIdOf, withPricedCost, withTitle,
} from './normalizers-common.mjs'
import { detectRoots } from './walk-files.mjs'

const string = value => typeof value === 'string' && value.trim() ? value : null
const summary = value => clipSummary(redactEgressText(string(value)).text)
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const lastId = value => string(value)?.split(/[\\/]/).pop()?.match(/(?:^|_)([a-z0-9-]+)(?:\.jsonl)?$/i)?.[1]

function textOf(content) {
  if (!Array.isArray(content)) return summary(content)
  return summary(content.filter(b => b?.type === 'text' && string(b.text)).map(b => b.text).join(' '))
}

function metrics(usage) {
  // input is already net. reasoning and cacheWrite1h are subsets of output and cacheWrite.
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null
  return {
    tokens_in: count(usage?.input), tokens_out: count(usage?.output),
    tokens_cache_rd: count(usage?.cacheRead), tokens_cache_wr: count(usage?.cacheWrite),
    tokens_reasoning: count(usage?.reasoning),
    cost_usd: typeof usage?.cost?.total === 'number' ? nullableFiniteNum(usage.cost.total) : null,
  }
}

export function normalizePiLine(line, ctx = {}) {
  const entry = parseJsonLine(line)
  const events = []
  const links = []
  const out = { events, links }
  if (!entry) return out
  const cursor = ctx.parserState ?? {}
  const header = entry.type === 'session'
  const file = ctx.rawRef?.path ?? ctx.sourcePath
  if (header) {
    const id = string(entry.id)
    const cwd = string(entry.cwd)
    // Stay under the 2 KiB cursor cap even for malformed headers and a full Unicode title.
    cursor.pi = {
      id: id && Buffer.byteLength(JSON.stringify(id)) <= 160 ? id : null,
      cwd: cwd && Buffer.byteLength(JSON.stringify(cwd)) <= 1024 ? cwd : null,
      title: null,
    }
  }
  const state = cursor.pi ??= { id: ctx.sessionId ?? lastId(file), cwd: ctx.cwd ?? null, title: null }
  if (!state.id) return out
  if (entry.type === 'session_info') state.title = nativeTitleOf(entry.name)
  const msg = entry.type === 'message' ? entry.message : null
  const ts = parseTimestampMs(entry.timestamp, null) ?? parseTimestampMs(msg?.timestamp, null)
  if (ts === null) return out
  const session = `pi:${state.id}`
  const key = string(entry.id) ?? ctx.rawRef?.offset ?? ctx.rawRef?.byte_offset ?? ctx.rawRef?.line
  if (key == null) return out
  const seed = `${session}:${key}`
  const trace = deterministicTraceId(session)
  const span = deterministicSpanId(seed)
  const parentSpan = string(entry.parentId) ? deterministicSpanId(`${session}:${entry.parentId}`) : null
  const project = projectIdOf(ctx, state.cwd)
  const add = (kind, { suffix = '', attrs = {}, text = null, model = null, provider = null, usage = null, error = false } = {}) => {
    const call = kind === 'llm.call'
    const event = {
      event_id: ulidDeterministic(seed + suffix, ts), trace_id: trace,
      span_id: suffix ? deterministicSpanId(seed + suffix) : span,
      parent_span_id: suffix ? span : parentSpan, link_confidence: 'exact',
      source_kind: 'cli', source_app: 'pi_cli', ...(ctx.originHost ? { origin_host: ctx.originHost } : {}),
      session_id: session, project_id: project, kind, actor: kind === 'turn.user' ? 'owner' : 'agent:pi',
      provider: string(provider), model: string(model), status: error ? 'error' : 'ok', ts_ms: ts,
      billing_source: call ? 'api_key' : null, ...metrics(usage), summary_text: text,
      attrs_json: JSON.stringify({ cwd: state.cwd, source_path: file, ...withTitle(state.title), ...attrs }),
      raw_ref_json: ctx.rawRef ? JSON.stringify(ctx.rawRef) : null,
    }
    events.push(call && event.model && event.tokens_in !== null && event.tokens_out !== null ? withPricedCost(event, ctx) : event)
  }

  if (header) {
    const parent = lastId(entry.parentSession)
    const parentId = parent && parent !== state.id ? `pi:${parent}` : null
    add('session.start', { attrs: { version: entry.version, parent_session_id: parentId } })
    if (parentId) links.push(buildTraceLink({
      fromSpanId: deterministicSpanId(`session:${parentId}`), toSpanId: deterministicSpanId(`session:${session}`),
      traceId: trace, relation: 'forked_from', createdMs: ts,
      evidence: { source: 'pi_parent_session', session_id: session, parent_session_id: parentId },
    }))
  } else if (entry.type === 'session_info') {
    if (state.title) add('session.info') // /name can be the very last line.
  } else if (entry.type === 'model_change') {
    add('session.model_changed', { provider: entry.provider, model: entry.modelId })
  } else if (entry.type === 'thinking_level_change') {
    add('session.thinking_changed', { attrs: { thinking_level: string(entry.thinkingLevel) } })
  } else if (msg?.role === 'user') {
    add('turn.user', { text: textOf(msg.content) })
  } else if (msg?.role === 'assistant') {
    const failure = summary(msg.errorMessage)
    add('llm.call', {
      model: msg.responseModel ?? msg.model, provider: msg.provider, usage: msg.usage,
      text: textOf(msg.content) ?? failure, error: msg.stopReason === 'error' || msg.stopReason === 'aborted',
      attrs: {
        stop_reason: string(msg.stopReason), error_message: failure, thinking_level: string(msg.thinkingLevel),
        cache_write_1h: nullableFiniteInt(msg.usage?.cacheWrite1h),
      },
    })
    if (Array.isArray(msg.content)) msg.content.forEach((block, i) => {
      if (block?.type !== 'toolCall') return
      const tool = summary(block.name)
      add('tool.call', {
        suffix: `:tool:${i}`, text: tool,
        attrs: { tool_name: tool, tool_call_id: string(block.id), path: summary(block.arguments?.path ?? block.arguments?.file_path) },
      })
    })
  } else if (msg?.role === 'toolResult') {
    const tool = summary(msg.toolName)
    add('tool.result', {
      error: msg.isError === true, text: (msg.isError && textOf(msg.content)) || tool,
      attrs: { tool_name: tool, tool_call_id: string(msg.toolCallId) },
    })
  } else if (entry.type === 'compaction') {
    add('chat.compact', { text: summary(entry.summary), attrs: {
      tokens_before: nullableFiniteInt(entry.tokensBefore), first_kept_entry_id: string(entry.firstKeptEntryId),
    } })
  } else if (entry.type === 'branch_summary') {
    add('run.summary', { text: summary(entry.summary), attrs: { from_id: string(entry.fromId) } })
  }

  // Keep auxiliary costs on their own spans, without adding a fake step to the main context curve.
  const auxiliary = msg?.role === 'toolResult' ? msg : ['usage', 'compaction', 'branch_summary'].includes(entry.type) ? entry : null
  if (record(auxiliary?.usage)) {
    add('llm.call', {
      suffix: entry.type === 'usage' ? '' : ':usage', usage: auxiliary.usage,
      provider: auxiliary.provider, model: auxiliary.responseModel ?? auxiliary.model,
      attrs: { usage_kind: msg?.role ?? string(entry.kind) ?? entry.type },
    })
  }
  return out
}

const isSession = name => name.endsWith('.jsonl')
export const piCollector = Object.freeze({
  id: 'pi', name: 'Pi CLI', vendor: 'multi', kind: 'jsonl', sourceApp: 'pi_cli',
  description: 'Reads local Pi coding agent session trees and usage (read-only).',
  defaultPaths(homeDir) {
    const root = path.resolve(homeDir, '.pi', 'agent', 'sessions')
    const paths = [{ path: root, label: '~/.pi/agent/sessions' }]
    const dir = process.env.PI_CODING_AGENT_DIR?.trim()
    if (dir) {
      const extra = path.resolve(dir.replace(/^~(?=[\\/]|$)/, () => homeDir), 'sessions')
      if (extra !== root) paths.push({ path: extra, label: '$PI_CODING_AGENT_DIR/sessions' })
    }
    return paths
  },
  detect({ homeDir, recentWindowMs }) {
    return detectRoots(this.defaultPaths(homeDir), { recentWindowMs, maxDepth: 2, predicate: isSession })
  },
  shouldIncludeFile: isSession,
  normalizeLine: normalizePiLine,
})
