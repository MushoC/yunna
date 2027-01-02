// Pure noise-folding & semantic step projection helpers for EventStream & Timeline drawer.
// Auto-folds internal plumbing (tool returns, thinking blocks, ULID placeholders, silent heartbeats)
// while keeping human intent, key actions, model switches, outputs, and errors front and center.

import { formatStepKind, formatTokens, singleLine } from './format.ts'
import type { Locale, Messages } from './i18n.tsx'
import type { TraceEventRow } from './stream-client.ts'

export interface ParsedEventAttrs {
  toolName: string | null
  command: string | null
  filePath: string | null
  cwd: string | null
  gitBranch: string | null
  promptPreview: string | null
}

export const ULID_LIKE_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/i
export const INLINE_TOOL_RE = /^\[tool:([^\]]+)\]$/i

const MUSE_HINT_RE = /(?:sparkling[-_ ]?muse|muse[-_ ]?(?:lab|studio)|\/muse-lab\b)/i

export function isMuseActivity(fields: Array<string | null | undefined>): boolean {
  return fields.some(val => typeof val === 'string' && val.length > 0 && MUSE_HINT_RE.test(val))
}

export function parseEventAttrs(raw: string | null): ParsedEventAttrs {
  const empty: ParsedEventAttrs = {
    toolName: null,
    command: null,
    filePath: null,
    cwd: null,
    gitBranch: null,
    promptPreview: null,
  }
  if (!raw || raw === '{}') return empty
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty
    const rec: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(parsed)) rec[k] = v
    const str = (key: string) => (typeof rec[key] === 'string' && String(rec[key]).trim() ? String(rec[key]).trim() : null)
    return {
      toolName: str('tool_name') ?? str('tool') ?? str('name'),
      command: str('command') ?? str('cmd'),
      filePath: str('file_path') ?? str('path') ?? str('target_file'),
      cwd: str('cwd'),
      gitBranch: str('git_branch') ?? str('branch'),
      promptPreview: str('prompt') ?? str('text') ?? str('message') ?? str('task_title'),
    }
  } catch (err) {
    void err
    return empty
  }
}

export type StepSemanticTone = 'intent' | 'tool' | 'switch' | 'output' | 'error' | 'plumbing'

export interface StepSemantics {
  label: string
  tone: StepSemanticTone
  inlineTools: string | null
  plumbingKind: 'thinking' | 'tool_return' | 'heartbeat' | null
}

export function classifyStep(ev: TraceEventRow, attrs: ParsedEventAttrs, lang: Locale, t: Messages): StepSemantics {
  const sum = (ev.summary_text || '').trim()
  const hasHumanSum = Boolean(sum && !ULID_LIKE_RE.test(sum))
  const toolMatch = INLINE_TOOL_RE.exec(sum)
  const inlineTools = toolMatch ? toolMatch[1].trim() : null

  if (ev.status === 'error') {
    return { label: t.events.sem.errorStep, tone: 'error', inlineTools, plumbingKind: null }
  }
  if (ev.kind === 'session.model_changed') {
    return { label: t.events.sem.modelSwitch, tone: 'switch', inlineTools: null, plumbingKind: null }
  }
  if (ev.kind === 'turn.user') {
    if (hasHumanSum || attrs.promptPreview) {
      return { label: t.events.sem.intent, tone: 'intent', inlineTools: null, plumbingKind: null }
    }
    return { label: t.events.sem.toolReturn, tone: 'plumbing', inlineTools: null, plumbingKind: 'tool_return' }
  }
  if (ev.kind === 'tool.result') {
    return { label: t.events.sem.toolReturn, tone: 'plumbing', inlineTools: null, plumbingKind: 'tool_return' }
  }
  if (ev.kind === 'turn.assistant') {
    if (inlineTools || attrs.toolName) {
      return { label: t.events.sem.toolCall, tone: 'tool', inlineTools, plumbingKind: null }
    }
    if (hasHumanSum) {
      return { label: t.events.sem.output, tone: 'output', inlineTools: null, plumbingKind: null }
    }
    return { label: t.events.sem.thinking, tone: 'plumbing', inlineTools: null, plumbingKind: 'thinking' }
  }
  if (ev.kind === 'llm.call') {
    if (hasHumanSum) {
      return { label: t.events.sem.output, tone: 'output', inlineTools: null, plumbingKind: null }
    }
    return { label: t.events.sem.thinking, tone: 'plumbing', inlineTools: null, plumbingKind: 'thinking' }
  }
  if (ev.kind.startsWith('tool.')) {
    return { label: t.events.sem.toolCall, tone: 'tool', inlineTools, plumbingKind: null }
  }
  if (hasHumanSum && (ev.kind === 'run.summary' || ev.kind === 'chat.compact' || ev.kind === 'peer.run' || ev.kind === 'cloud.run')) {
    return { label: formatStepKind(ev.kind, lang), tone: 'output', inlineTools: null, plumbingKind: null }
  }
  return { label: formatStepKind(ev.kind, lang), tone: 'plumbing', inlineTools, plumbingKind: 'heartbeat' }
}

export function humanizeStep(ev: TraceEventRow, attrs: ParsedEventAttrs, lang: Locale, t: Messages, insideGroup = false): string {
  const sum = (ev.summary_text || '').trim()
  const sem = classifyStep(ev, attrs, lang, t)
  if (sem.inlineTools) {
    const target = attrs.command ?? attrs.filePath ?? ''
    return singleLine(target ? `${sem.inlineTools} · ${target}` : t.events.sem.callTool(sem.inlineTools), 180)
  }
  if (sum && !ULID_LIKE_RE.test(sum)) {
    const parts: string[] = [sum]
    if (attrs.command && !sum.includes(attrs.command)) parts.push(attrs.command)
    else if (attrs.filePath && !sum.includes(attrs.filePath)) parts.push(attrs.filePath)
    return singleLine(parts.join(' · '), 180)
  }
  if (attrs.toolName) {
    const target = attrs.command ?? attrs.filePath ?? ''
    return singleLine(target ? `${attrs.toolName} · ${target}` : t.events.sem.callTool(attrs.toolName), 180)
  }
  if (attrs.promptPreview) return singleLine(attrs.promptPreview, 180)
  if (ev.kind === 'llm.call' && (ev.model || ev.session_model)) {
    const tokIn = (ev.tokens_in ?? 0) + (ev.tokens_cache_rd ?? 0) + (ev.tokens_cache_wr ?? 0)
    return singleLine(t.events.sem.modelTokens(ev.model || ev.session_model || '', formatTokens(tokIn), formatTokens(ev.tokens_out)), 180)
  }
  if (ev.kind === 'turn.user' || ev.kind === 'tool.result') return t.events.sem.toolContextReturn
  if (ev.kind === 'turn.assistant') return t.events.sem.internalThinking
  if (!insideGroup && ev.session_title) return singleLine(`${sem.label} · ${ev.session_title}`, 180)
  return sem.label
}

export interface ProgressStepItem {
  type: 'step'
  id: string
  event: TraceEventRow
  attrs: ParsedEventAttrs
  sem: StepSemantics
  detail: string
  modelSwitchedFrom: string | null
}

export interface FoldedPlumbingItem {
  type: 'fold'
  id: string
  events: TraceEventRow[]
  thinkingCount: number
  toolReturnCount: number
  otherCount: number
  totalDurationMs: number
}

export type ProgressTimelineItem = ProgressStepItem | FoldedPlumbingItem

/**
 * Compress a chronological step sequence into human-readable progress items:
 * - Preserves intent, tool calls, model switches, human outputs, and errors.
 * - Detects implicit model transitions between steps.
 * - Collapses consecutive plumbing steps (thinking blocks, tool returns, ULIDs, silent calls) into one fold bar.
 */
export function buildProgressItems(stepsChrono: TraceEventRow[], lang: Locale, t: Messages): ProgressTimelineItem[] {
  const out: ProgressTimelineItem[] = []
  let foldBuf: Array<{ ev: TraceEventRow; sem: StepSemantics }> = []
  let lastModel: string | null = null

  const flushFold = () => {
    if (foldBuf.length === 0) return
    let thinkingCount = 0
    let toolReturnCount = 0
    let otherCount = 0
    let totalDurationMs = 0
    for (const item of foldBuf) {
      if (item.sem.plumbingKind === 'thinking') thinkingCount += 1
      else if (item.sem.plumbingKind === 'tool_return') toolReturnCount += 1
      else otherCount += 1
      if (item.ev.duration_ms && item.ev.duration_ms > 0) totalDurationMs += item.ev.duration_ms
    }
    const first = foldBuf[0].ev
    out.push({
      type: 'fold',
      id: `fold-${first.event_id}-${foldBuf.length}`,
      events: foldBuf.map(f => f.ev),
      thinkingCount,
      toolReturnCount,
      otherCount,
      totalDurationMs,
    })
    foldBuf = []
  }

  for (const ev of stepsChrono) {
    const attrs = parseEventAttrs(ev.attrs_json)
    const sem = classifyStep(ev, attrs, lang, t)
    const stepModel = ev.model || null
    const switchedFrom = stepModel && lastModel && stepModel !== lastModel ? lastModel : null
    if (stepModel) lastModel = stepModel

    if (sem.tone === 'plumbing' && !switchedFrom) {
      foldBuf.push({ ev, sem })
      continue
    }

    flushFold()
    const effectiveSem: StepSemantics = switchedFrom && sem.tone === 'plumbing'
      ? { label: t.events.sem.modelSwitch, tone: 'switch', inlineTools: null, plumbingKind: null }
      : sem
    const detail = switchedFrom && sem.tone === 'plumbing'
      ? `${switchedFrom} → ${stepModel}`
      : humanizeStep(ev, attrs, lang, t, true)
    out.push({
      type: 'step',
      id: ev.event_id,
      event: ev,
      attrs,
      sem: effectiveSem,
      detail,
      modelSwitchedFrom: switchedFrom,
    })
  }

  flushFold()
  return out
}

export function formatFoldSummary(item: FoldedPlumbingItem, t: Messages): string {
  const parts: string[] = []
  if (item.thinkingCount > 0) parts.push(t.events.fold.thinking(item.thinkingCount))
  if (item.toolReturnCount > 0) parts.push(t.events.fold.toolReturn(item.toolReturnCount))
  if (item.otherCount > 0) parts.push(t.events.fold.other(item.otherCount))
  return parts.join(' · ')
}
