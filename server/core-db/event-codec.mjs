// Pure event coercion, formatting, and content hashing helpers for host.db.

import crypto from 'node:crypto'
import { fail } from '../lib/errors.mjs'

export function formatLocalDay(tsMs) {
  const d = new Date(tsMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function nullableInt(value, fieldName) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail('DESK_TRACE_INVALID', `事件字段 ${fieldName} 必须是有限整数或 null`)
  }
  return Math.trunc(value)
}

export function nullableReal(value, fieldName) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail('DESK_TRACE_INVALID', `事件字段 ${fieldName} 必须是有限数值或 null`)
  }
  return value
}

export function nullableText(value) {
  if (value === undefined || value === null) return null
  const s = String(value)
  return s.length > 0 ? s : null
}

export function clipText(value, maxChars) {
  if (value === undefined || value === null) return null
  const s = String(value)
  if (!s) return null
  return s.length > maxChars ? s.slice(0, maxChars) : s
}

export function serializeJsonField(jsonStr, objVal, fallback, fieldName) {
  if (typeof jsonStr === 'string') return jsonStr
  if (objVal !== undefined && objVal !== null) {
    if (typeof objVal !== 'object') {
      fail('DESK_TRACE_INVALID', `事件字段 ${fieldName} 必须是对象或 JSON 字符串`)
    }
    return JSON.stringify(objVal)
  }
  return fallback
}

export function parseJsonSafe(raw) {
  if (typeof raw !== 'string' || !raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (err) {
    console.warn(`[yunna-hostdb] malformed stored JSON: ${err instanceof Error ? err.message : String(err)}`)
    return {}
  }
}

export function computeContentHash(ev) {
  const h = crypto.createHash('sha256')
  h.update(ev.event_id)
  h.update('\0')
  h.update(ev.trace_id)
  h.update('\0')
  h.update(ev.span_id)
  h.update('\0')
  h.update(ev.kind)
  h.update('\0')
  h.update(String(ev.ts_ms))
  h.update('\0')
  h.update(ev.summary_text ?? '')
  h.update('\0')
  h.update(ev.attrs_json)
  if (ev.prev_hash) {
    h.update('\0')
    h.update(ev.prev_hash)
  }
  return h.digest('hex')
}

export function isTurnKind(kind) {
  return kind === 'turn.user' || kind === 'turn.assistant' || kind === 'chat.turn' || kind === 'chat-message' || kind === 'chat.user' || kind === 'chat.assistant'
}

export function isToolKind(kind) {
  return kind === 'tool.call' || kind === 'tool.result'
}

export function hasUsageSignal(ev) {
  return (
    ev.tokens_in !== null
    || ev.tokens_out !== null
    || ev.tokens_cache_rd !== null
    || ev.tokens_cache_wr !== null
    || ev.tokens_reasoning !== null
    || ev.cost_usd !== null
    || ev.kind === 'llm.call'
  )
}
