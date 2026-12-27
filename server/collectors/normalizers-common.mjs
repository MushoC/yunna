// Shared normalizer primitives, bounded title cache, and hostDb ingestion helper.

import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { redactEgressText } from '../lib/egress-redact.mjs'
import { deterministicSpanId, deterministicTraceId, providerFromModel } from '../lib/trace-ids.mjs'
import { ulidDeterministic } from '../lib/ulid.mjs'

export const SUMMARY_MAX_CHARS = 240
export const INFERRED_DURATION_MAX_MS = 30 * 60_000
export const NATIVE_TITLE_MAX_CHARS = 120
export const MAX_TIMESTAMP_MS = 8.64e15 // Date 能表示的最大毫秒数
const TITLE_FILE_CACHE_MAX = 256
const TITLE_FILE_MAX_BYTES = 16 * 1024 * 1024
const KIMI_SESSION_RE = /^session_[0-9a-f-]{36}$/

/** 构造一条带确定性 link_id 的 trace_links 记录。 */
export function buildTraceLink({
  fromSpanId,
  toSpanId,
  traceId,
  relation,
  confidence = 'exact',
  evidence = {},
  createdMs = Date.now(),
}) {
  const linkId = crypto
    .createHash('sha256')
    .update(`${fromSpanId}\0${toSpanId}\0${relation}`, 'utf8')
    .digest('hex')
    .slice(0, 32)
  return {
    link_id: linkId,
    from_span_id: fromSpanId,
    to_span_id: toSpanId,
    trace_id: traceId,
    relation,
    confidence,
    evidence_json: JSON.stringify(evidence ?? {}),
    created_ms: Math.trunc(createdMs),
  }
}

function clipSummary(value) {
  if (value === undefined || value === null) return null
  const text = String(value).replace(/\s+/g, ' ').trim()
  if (!text) return null
  return text.length > SUMMARY_MAX_CHARS ? text.slice(0, SUMMARY_MAX_CHARS) : text
}

/** 原生会话标题 → 脱敏、压空白、截断 <= 120 字符；空或非字符串返回 null。纯函数。 */
export function nativeTitleOf(value) {
  if (typeof value !== 'string') return null
  const text = redactEgressText(value).text.replace(/\s+/g, ' ').trim()
  if (!text) return null
  return text.length > NATIVE_TITLE_MAX_CHARS ? text.slice(0, NATIVE_TITLE_MAX_CHARS).trimEnd() : text
}

// 标题文件只读缓存：(路径) → { mtimeMs, size, value }。只缓存「读到内容」的解析结果（含无标题 / 坏格式）；
// 缺文件、超体积上限或读取异常（EMFILE / EACCES 等瞬态错）删缓存返回 null，下次重读，不当成永久无标题
const titleFileCache = new Map()

function cachedTitleOf(file, st) {
  const hit = titleFileCache.get(file)
  return hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size ? hit : null
}

function storeTitleFile(file, st, text, parse) {
  let value = null
  try {
    value = parse(text)
  } catch (err) {
    // Malformed title metadata: cache null for this (mtimeMs, size) so we do not re-parse every line.
    void err
  }
  titleFileCache.delete(file)
  if (titleFileCache.size >= TITLE_FILE_CACHE_MAX) titleFileCache.delete(titleFileCache.keys().next().value)
  titleFileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value })
  return value
}

const usableTitleFile = st => st.isFile() && st.size <= TITLE_FILE_MAX_BYTES

export function loadTitleFileSync(file, parse) {
  try {
    const st = fs.statSync(file)
    if (usableTitleFile(st)) {
      const hit = cachedTitleOf(file, st)
      return hit ? hit.value : storeTitleFile(file, st, fs.readFileSync(file, 'utf8'), parse)
    }
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
      console.warn(`[yunna-normalizer] title read failed (${file}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  titleFileCache.delete(file)
  return null
}

export async function loadTitleFile(file, parse) {
  try {
    const st = await fsp.stat(file)
    if (usableTitleFile(st)) {
      const hit = cachedTitleOf(file, st)
      return hit ? hit.value : storeTitleFile(file, st, await fsp.readFile(file, 'utf8'), parse)
    }
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
      console.warn(`[yunna-normalizer] async title read failed (${file}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  titleFileCache.delete(file)
  return null
}

function parseCodexSessionIndex(text) {
  const map = new Map()
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let row
    try { row = JSON.parse(line) } catch { continue } // 坏行只丢这一条
    const title = typeof row?.id === 'string' ? nativeTitleOf(row.thread_name) : null
    if (title) map.set(row.id, title) // 同一会话以最后一行为准
  }
  return map
}

/** 同步只读 Codex session_index.jsonl → Map(id → 脱敏 thread_name)；文件不存在返回空 Map。仅供单行直接调用注入 ctx.codexSessionIndexPath。 */
export function readCodexThreadNames(indexPath) {
  if (typeof indexPath !== 'string' || !indexPath) return new Map()
  return loadTitleFileSync(indexPath, parseCodexSessionIndex) ?? new Map()
}

// rollout 在 <codexRoot>/sessions/YYYY/MM/DD/ 或 <codexRoot>/archived_sessions/ 下：索引在 <codexRoot>/session_index.jsonl
function codexSessionIndexPathOf(sourcePath) {
  if (typeof sourcePath !== 'string' || !sourcePath) return null
  const parts = sourcePath.split(/[\\/]/)
  let idx = -1
  for (let i = parts.length - 2; i > 0; i--) {
    if (parts[i] === 'sessions' || parts[i] === 'archived_sessions') { idx = i; break }
  }
  return idx > 0 ? [...parts.slice(0, idx), 'session_index.jsonl'].join('/') : null
}

// 热路径只读 tailFile 预载进 ctx 的快照（零同步 I/O）；单行直接调用注入索引路径时才同步读
function codexTitleOf(ctx, nativeSession) {
  if (!nativeSession) return null
  const names = ctx.codexThreadNames instanceof Map ? ctx.codexThreadNames
    : typeof ctx.codexSessionIndexPath === 'string' ? readCodexThreadNames(ctx.codexSessionIndexPath) : null
  return names?.get(nativeSession) ?? null
}

// Kimi 会话标题：<…>/session_<uuid>/state.json 的 title（口径同 sessions/sessions.mjs scanKimi），缺或坏静默跳过
function kimiStateFileOf(sourcePath) {
  if (typeof sourcePath !== 'string' || !sourcePath) return null
  const parts = sourcePath.split(/[\\/]/)
  const idx = parts.findIndex(part => KIMI_SESSION_RE.test(part))
  return idx < 0 ? null : [...parts.slice(0, idx + 1), 'state.json'].join('/')
}

function parseKimiState(text) {
  const state = JSON.parse(text)
  return { title: nativeTitleOf(state?.title), cwd: typeof state?.cwd === 'string' && state.cwd ? state.cwd : null }
}

/** 逐行解析前异步预载一次原生标题（tailFile 用），合并进 ctx：Codex → { codexThreadNames }，Kimi → { kimiTitle, kimiCwd（工作目录） }。 */
export async function preloadNativeTitles(format, sourcePath) {
  if (format === 'codex') {
    const indexPath = codexSessionIndexPathOf(sourcePath)
    return { codexThreadNames: (indexPath && await loadTitleFile(indexPath, parseCodexSessionIndex)) || new Map() }
  }
  if (format === 'kimi') {
    const stateFile = kimiStateFileOf(sourcePath)
    const state = stateFile ? await loadTitleFile(stateFile, parseKimiState) : null
    return { kimiTitle: state?.title ?? null, kimiCwd: state?.cwd ?? null }
  }
  return {}
}


export const withTitle = title => (title ? { title } : {})
export const withGitBranch = branch => (typeof branch === 'string' && branch ? { git_branch: branch } : {})
export { clipSummary, codexTitleOf }

function projectIdOf(ctx, cwd) {
  if (ctx.projectId) return ctx.projectId
  return typeof cwd === 'string' && cwd && typeof ctx.resolveProjectId === 'function' ? (ctx.resolveProjectId(cwd) ?? null) : null
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return clipSummary(content)
  if (!Array.isArray(content)) return null
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block)
    } else if (block && typeof block === 'object') {
      if (typeof block.text === 'string') parts.push(block.text)
      else if (block.type === 'tool_use' && typeof block.name === 'string') parts.push(`[tool:${block.name}]`)
    }
    if (parts.join(' ').length >= SUMMARY_MAX_CHARS) break
  }
  return clipSummary(parts.join(' '))
}

// 用量、耗时、费用只收非负的数字或数字字符串：超过 2^53 的整数写进 STRICT INTEGER 列后整库读不出来
// （≥ 2^63 直接整批写失败），负数会冲减账本，布尔 / 数组 / 对象不是计数
function nullableFiniteInt(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  const n = Math.trunc(Number(value))
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

function nullableFiniteNum(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

// 时间戳 → 毫秒整数；认不出、不晚于 1970 或超出 Date 上限的返回 fallbackMs（调用方传 null 即可知道这行没有可用时间）
function parseTimestampMs(raw, fallbackMs) {
  let ms = Number.NaN
  if (typeof raw === 'number') ms = raw
  else if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim()
    ms = Date.parse(trimmed)
    // 兼容 agy SQLite 风格时间戳「YYYY-MM-DD HH:MM:SS.ffffff+00:00」
    const m = Number.isNaN(ms) ? /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.exec(trimmed) : null
    if (m) ms = Date.parse(`${m[1]}T${m[2]}${m[3] ? m[3].slice(0, 4) : ''}${m[4] ?? 'Z'}`)
  }
  return ms >= 1 && ms <= MAX_TIMESTAMP_MS ? Math.trunc(ms) : fallbackMs
}

const inferProviderFromModel = providerFromModel

function parseJsonLine(lineOrObj, fastKeywords = null) {
  if (lineOrObj && typeof lineOrObj === 'object') return lineOrObj
  if (typeof lineOrObj !== 'string') return null
  const trimmed = lineOrObj.trim()
  if (!trimmed || trimmed[0] !== '{') return null
  if (fastKeywords && !fastKeywords.some(kw => trimmed.includes(kw))) return null
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

// ctx.pricing 在时给 llm.call 补 cost_usd：只认确认价 / 共识价（allowFallback: false），查不到保持 null，绝不估价也不记 0
function withPricedCost(event, ctx) {
  if (!ctx.pricing || event.kind !== 'llm.call' || event.cost_usd !== null) return event
  const usage = {
    tokens_in: event.tokens_in,
    tokens_out: event.tokens_out,
    tokens_cache_rd: event.tokens_cache_rd,
    tokens_cache_wr: event.tokens_cache_wr,
  }
  const priced = ctx.pricing.priceUsage(event.model, usage, { provider: event.provider, allowFallback: false })
  return priced.usd === null ? event : { ...event, cost_usd: priced.usd }
}

// 缺原生耗时时按「同会话最近一条用户输入 → 本次调用」的间隔推算；用过即清，同一轮后续调用块不重复套用。
// 间隔为负（乱序）或超过 30 分钟（人离开了）返回 null，不写耗时
function takeInferredDurationMs(turnState, tsMs) {
  if (!turnState || !Number.isFinite(turnState.lastUserTsMs)) return null
  const gap = tsMs - turnState.lastUserTsMs
  if (gap < 0) return null
  turnState.lastUserTsMs = null
  return gap <= INFERRED_DURATION_MAX_MS ? gap : null
}


export function isKnownApiSession(ctx, nativeSession, sessionId) {
  if (ctx.forceApiKey) return true
  if (!(ctx.apiSessionIds instanceof Set) || !nativeSession) return false
  return ctx.apiSessionIds.has(nativeSession) || ctx.apiSessionIds.has(sessionId)
}

export {
  projectIdOf,
  extractTextFromContent,
  nullableFiniteInt,
  nullableFiniteNum,
  parseTimestampMs,
  inferProviderFromModel,
  parseJsonLine,
  withPricedCost,
  takeInferredDurationMs,
}

export function buildLineSkippedEvent(meta, { format = undefined, originHost = null, nowMs = Date.now() } = {}) {
  // 事件号只由「哪台设备、哪个文件、哪一行」决定，不带时间：同一个文件换了路径再读到这一行，按事件号幂等跳过，不记第二条。
  // 「哪个文件」一般用文件标识（挪位置不变）。Codex 例外，用文件名：它归档先把会话文件挪个目录、过些天再压成 .jsonl.zst，
  // 压缩出来的是另一个文件，文件名（带会话号）却始终不变，行的位置按解压后的字节算也不变。
  // 别家不能用文件名：Kimi 的文件全叫 wire.jsonl
  const fileName = meta.sourcePath.slice(meta.sourcePath.lastIndexOf('/') + 1)
  const fileKey = format === 'codex' ? fileName.replace(/\.zst$/, '') : meta.fileIdentity
  const seed = `collector:line_skipped:${originHost ?? ''}:${fileKey}:${meta.byteOffset}:${meta.byteLength}`
  return {
    event_id: ulidDeterministic(seed, 0),
    trace_id: deterministicTraceId(seed),
    span_id: deterministicSpanId(seed),
    source_kind: 'desk_core',
    source_app: 'collector',
    ...(originHost ? { origin_host: originHost } : {}),
    kind: 'collector.line_skipped',
    actor: 'system',
    ts_ms: Math.trunc(nowMs),
    summary_text: clipSummary(`采集跳过一行超长记录：${fileName} 第 ${meta.lineNo} 行，${meta.byteLength} 字节`),
    attrs_json: JSON.stringify({
      source_path: meta.sourcePath,
      source_format: format,
      line_no: meta.lineNo,
      byte_offset: meta.byteOffset,
      byte_len: meta.byteLength,
      max_line_bytes: meta.maxLineBytes,
    }),
    raw_ref_json: JSON.stringify(meta.rawRef),
  }
}

// ---------------------------------------------------------------- 3. Gemini / Antigravity (agy)


/** 将归一化结果 { events, links } 一并写入 hostDb。 */
export function ingestNormalized(hostDb, normalized) {
  const eventsRes = normalized.events?.length
    ? hostDb.appendEventsBatch(normalized.events)
    : { inserted: 0, ignored: 0, insertedSeqs: [] }
  const linksRes = normalized.links?.length
    ? hostDb.insertTraceLinks(normalized.links)
    : { inserted: 0, ignored: 0 }
  return { events: eventsRes, links: linksRes }
}

// Preserve only numeric host quota signals. A missing quota remains unknown.
export function hostWindows(raw) {
  if (!raw || typeof raw !== 'object') return {}
  const windows = []
  for (const name of ['primary','secondary','five_hour','seven_day']) {
    const data = raw[name]
    const percent = data?.used_percent ?? data?.utilization
    const minutes = data?.window_minutes ?? (name === 'five_hour' ? 300 : name === 'seven_day' ? 10080 : null)
    const reset = typeof data?.resets_at === 'string' ? Date.parse(data.resets_at) : data?.resets_at * 1000
    if (Number.isFinite(percent) && percent >= 0 && Number.isFinite(minutes) && minutes > 0 && Number.isFinite(reset)) {
      windows.push({ minutes, used_percent: percent, reset_ms:reset })
    }
  }
  return windows.length ? { host_windows: windows } : {}
}
