// 外部 AI 官方导出归档包的离线导入器：ChatGPT / Claude Web / DeepSeek / Gemini（Google Takeout）/ Markdown → host.db。
//
// 职责：
//   1. 认格式：单个 .json / .md、解开的导出目录、或官方 .zip（用系统 unzip 读，不加 npm 依赖）；
//   2. 把每段对话解析成统一的 { format, external_id, title, messages: [{ role, text, ts_ms }] }；
//   3. 算出确定的 session_id / event_id，经 openHostDb + appendEventsBatch 写进 trace_events，
//      sessions_view（标题、首句、时间）和全文索引由事件库照常投影，导入完马上能被 recall-mcp.mjs 查到。
//
// 关键数据形状：
//   事件：source_kind = 'archive_import'，source_app = '<format>_archive'，kind = chat.user | chat.assistant，
//         attrs = { archived: true, imported: true, import_format, role, content, title }。
//
// 不变量：
//   - 只写 chat.user / chat.assistant，不写 llm.call，token、费用、计费来源一律留空：导入的历史对话不进订阅 / API 两本账；
//   - session_id、event_id 只由归档内容决定（格式 + 对话号 + 消息号或消息正文），同一份归档重复导入 0 增量；
//   - 默认只读预演（库都不建）；apply 才写。trace_events 只增不删，写进去的撤不回来。

import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fail } from '../lib/errors.mjs'
import { resolveHostDbPath } from '../lib/paths.mjs'
import { deterministicSpanId, deterministicTraceId } from '../lib/trace-ids.mjs'
import { openHostDb } from './host-db.mjs'

export const ARCHIVE_SOURCE_KIND = 'archive_import'
export const ARCHIVE_FORMATS = Object.freeze(['chatgpt', 'claude', 'deepseek', 'gemini', 'markdown'])
export const DEFAULT_MAX_ARCHIVE_BYTES = 200 * 1024 * 1024 // 解压 / 读入总量上限：挡 zip 炸弹，也挡把内存撑爆的超大文件
const ZIP_LIST_MAX_BYTES = 16 * 1024 * 1024 // zip 目录清单本身的上限
const DIR_MAX_DEPTH = 8
const DIR_MAX_FILES = 5_000
const TITLE_MAX_CHARS = 120 // 与采集器的原生会话标题上限一致
const SUMMARY_MAX_CHARS = 240 // 与 host-db.mjs 的摘要上限一致
const WRITE_BATCH = 500 // 每个写事务最多这么多条：Desk 开着时不长时间占写锁
const SKIP_DIRS = new Set(['node_modules', '__MACOSX'])
const MAX_DATE_MS = 8.64e15 // Date 能表示的最大毫秒数

const sha256 = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex')
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const sourceAppOf = format => `${format}_archive`
const oneLine = text => String(text ?? '').replace(/\s+/g, ' ').trim()
const stripBom = text => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)

// 秒（ChatGPT 的 create_time）或毫秒的数字、ISO 字符串 → 毫秒；认不出或超出 Date 范围（写进库后整库读不出来）返回 null
function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = Math.trunc(value < 1e11 ? value * 1000 : value)
    return ms <= MAX_DATE_MS ? ms : null
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * 从节点树里取出当前显示的那一支（ChatGPT、DeepSeek 的 mapping 都是这个形状：{ id: { parent, children, message } }）。
 * 有 currentNode 就从它往上走到根；没有就取最长的一支，一样长取靠后的（重新生成的回答排在后面）。父链成环时走到重复处为止。
 */
function mainBranch(mapping, currentNode) {
  const nodes = isObject(mapping) ? mapping : {}
  const chainUp = start => {
    const chain = []
    const seen = new Set()
    for (let id = start; id != null && Object.hasOwn(nodes, id) && !seen.has(id); id = nodes[id]?.parent) {
      seen.add(id)
      chain.push(nodes[id])
    }
    return chain.reverse()
  }
  if (currentNode != null && Object.hasOwn(nodes, currentNode)) return chainUp(currentNode)
  let best = []
  for (const [id, node] of Object.entries(nodes)) {
    if (Array.isArray(node?.children) && node.children.length > 0) continue
    const chain = chainUp(id)
    if (chain.length >= best.length) best = chain
  }
  return best
}

function chatgptText(content) {
  if (!isObject(content)) return ''
  // 只要正文：自定义指令、思考过程、代码执行、浏览引用这些 content_type 不是对话消息
  if (content.content_type && content.content_type !== 'text' && content.content_type !== 'multimodal_text') return ''
  if (Array.isArray(content.parts)) {
    return content.parts.map(part => (typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : ''))).filter(Boolean).join('\n').trim()
  }
  return typeof content.text === 'string' ? content.text.trim() : ''
}

/** ChatGPT 官方导出 conversations.json：数组，每项 { title, create_time, update_time, mapping, current_node, conversation_id }。 */
export function parseChatgptExport(data) {
  const list = Array.isArray(data) ? data : (Array.isArray(data?.conversations) ? data.conversations : [])
  const conversations = []
  for (const conv of list) {
    if (!isObject(conv) || !isObject(conv.mapping)) continue
    const messages = []
    for (const node of mainBranch(conv.mapping, conv.current_node)) {
      const msg = node?.message
      const role = msg?.author?.role
      if ((role !== 'user' && role !== 'assistant') || msg.metadata?.is_visually_hidden_from_conversation) continue
      const text = chatgptText(msg.content)
      if (!text) continue
      messages.push({ role, text, ts_ms: toMs(msg.create_time), external_id: msg.id ?? node.id ?? null, model: msg.metadata?.model_slug ?? null })
    }
    conversations.push({
      format: 'chatgpt',
      external_id: conv.conversation_id ?? conv.id ?? null,
      title: conv.title,
      created_ms: toMs(conv.create_time),
      updated_ms: toMs(conv.update_time),
      messages,
    })
  }
  return conversations
}

/** Claude Web 官方导出 conversations.json：数组，每项 { uuid, name, created_at, updated_at, chat_messages: [{ uuid, sender, text, content[] }] }。 */
export function parseClaudeExport(data) {
  const list = Array.isArray(data) ? data : (Array.isArray(data?.conversations) ? data.conversations : [])
  const conversations = []
  for (const conv of list) {
    if (!isObject(conv) || !Array.isArray(conv.chat_messages)) continue
    const messages = []
    for (const msg of conv.chat_messages) {
      const role = msg?.sender === 'human' ? 'user' : (msg?.sender === 'assistant' ? 'assistant' : null)
      if (!role) continue
      // content[] 里的 text 块是正文（工具调用、思考块不要）；老导出只有顶层 text
      const blocks = Array.isArray(msg.content)
        ? msg.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n').trim()
        : ''
      const text = blocks || (typeof msg.text === 'string' ? msg.text.trim() : '')
      if (!text) continue
      messages.push({ role, text, ts_ms: toMs(msg.created_at), external_id: msg.uuid ?? null })
    }
    conversations.push({
      format: 'claude',
      external_id: conv.uuid ?? null,
      title: conv.name,
      created_ms: toMs(conv.created_at),
      updated_ms: toMs(conv.updated_at),
      messages,
    })
  }
  return conversations
}

const plainRoleOf = role => {
  const r = String(role ?? '').toLowerCase()
  if (r === 'user' || r === 'human') return 'user'
  return r === 'assistant' || r === 'ai' || r === 'model' || r === 'bot' ? 'assistant' : null
}

/**
 * DeepSeek 导出 conversations.json：数组，每项 { id, title, inserted_at, updated_at, mapping }，
 * 节点的 message.fragments 按 type 分：REQUEST 是用户、RESPONSE 是回答、THINK 是思考过程（不要）。
 * 也认平铺的消息列表 { messages: [{ role, content }] }。
 */
export function parseDeepseekExport(data) {
  const list = Array.isArray(data) ? data : (Array.isArray(data?.conversations) ? data.conversations : [])
  const conversations = []
  for (const conv of list) {
    if (!isObject(conv)) continue
    const messages = []
    if (isObject(conv.mapping)) {
      for (const node of mainBranch(conv.mapping, conv.current_node)) {
        const msg = node?.message
        if (!isObject(msg)) continue
        const tsMs = toMs(msg.inserted_at ?? msg.created_at ?? msg.create_time)
        const fragments = Array.isArray(msg.fragments) ? msg.fragments : []
        const textOf = type => fragments.filter(f => f?.type === type && typeof f.content === 'string').map(f => f.content).join('\n').trim()
        const request = textOf('REQUEST')
        const response = textOf('RESPONSE')
        if (request) messages.push({ role: 'user', text: request, ts_ms: tsMs, external_id: node.id != null ? `${node.id}:q` : null })
        if (response) messages.push({ role: 'assistant', text: response, ts_ms: tsMs, external_id: node.id != null ? `${node.id}:a` : null, model: msg.model ?? null })
        if (!fragments.length && typeof msg.content === 'string' && msg.content.trim()) {
          const role = plainRoleOf(msg.role ?? msg.author?.role)
          if (role) messages.push({ role, text: msg.content.trim(), ts_ms: tsMs, external_id: node.id ?? null })
        }
      }
    } else if (Array.isArray(conv.messages)) {
      for (const msg of conv.messages) {
        const role = plainRoleOf(msg?.role)
        const text = typeof msg?.content === 'string' ? msg.content.trim() : ''
        if (role && text) messages.push({ role, text, ts_ms: toMs(msg.inserted_at ?? msg.created_at), external_id: msg.id ?? null })
      }
    } else {
      continue
    }
    conversations.push({
      format: 'deepseek',
      external_id: conv.id ?? null,
      title: conv.title,
      created_ms: toMs(conv.inserted_at ?? conv.created_at),
      updated_ms: toMs(conv.updated_at),
      messages,
    })
  }
  return conversations
}

const HTML_ENTITIES = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })

// 数字实体超出 Unicode 范围（> 0x10FFFF）时原样保留，不让一个坏实体抛 RangeError 中断整次导入
const fromCodePointOr = (whole, code) => (code <= 0x10ffff ? String.fromCodePoint(code) : whole)

// Takeout 里的回答是一段 HTML：块级标签换成换行，其余标签去掉，常见实体还原
function htmlToText(html) {
  return String(html ?? '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(?:p|div|li|h[1-6]|tr|pre|blockquote)\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&#(\d+);/g, (whole, code) => fromCodePointOr(whole, Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (whole, code) => fromCodePointOr(whole, Number.parseInt(code, 16)))
    .replace(/&([a-z]+);/gi, (whole, name) => HTML_ENTITIES[name.toLowerCase()] ?? whole)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const GEMINI_PROMPT_PREFIX_RE = /^(?:Prompted|Asked|Said)\s+/i

/**
 * Gemini（Google Takeout「我的活动 → Gemini Apps」MyActivity.json）：数组，每项是一问一答
 * { header, title: 'Prompted <问题>', time, safeHtmlItem: [{ html: <回答> }] }，没有对话号。
 * 按 UTC 日期把同一天的问答归成一段对话（不用本机时区：换台机器导入会话号也不变）。
 */
export function parseGeminiTakeout(data) {
  const byDay = new Map()
  for (const item of Array.isArray(data) ? data : []) {
    if (!isObject(item) || typeof item.title !== 'string') continue
    const tsMs = toMs(item.time)
    const answer = Array.isArray(item.safeHtmlItem) ? htmlToText(item.safeHtmlItem.map(part => part?.html ?? '').join('\n')) : ''
    const prompted = GEMINI_PROMPT_PREFIX_RE.test(item.title)
    // 「用了某功能」「给了反馈」这类活动既没有提问前缀也没有回答，不是对话
    if (tsMs === null || (!prompted && !answer)) continue
    const question = item.title.replace(GEMINI_PROMPT_PREFIX_RE, '').trim()
    const day = new Date(tsMs).toISOString().slice(0, 10)
    if (!byDay.has(day)) byDay.set(day, [])
    const turns = byDay.get(day)
    if (question) turns.push({ role: 'user', text: question, ts_ms: tsMs, external_id: `${item.time}:q` })
    if (answer) turns.push({ role: 'assistant', text: answer, ts_ms: tsMs + 1, external_id: `${item.time}:a` })
  }
  return [...byDay].sort(([a], [b]) => a.localeCompare(b)).map(([day, turns]) => {
    turns.sort((a, b) => a.ts_ms - b.ts_ms)
    const first = turns.find(turn => turn.role === 'user') ?? turns[0]
    return {
      format: 'gemini',
      external_id: `takeout:${day}`,
      title: `Gemini ${day}：${oneLine(first.text)}`,
      created_ms: turns[0].ts_ms,
      updated_ms: turns.at(-1).ts_ms,
      messages: turns,
    }
  })
}

const MD_USER_RE = /^(?:user|you|human|me|prompt|question|用户|我|提问|问题|问)$/i
const MD_ASSISTANT_RE = /^(?:assistant|ai|bot|model|answer|response|chatgpt|gpt|claude|gemini|deepseek|kimi|grok|copilot|doubao|豆包|助手|回答|答复|答|模型)$/i
// 角色名后面只许跟「said」、冒号、括号里的备注或一串时间；跟着别的字（「AI 的未来」）就是普通小标题
const MD_ROLE_REST_RE = /^\s*(?:said|says|说)?\s*[:：]?\s*(?:[(（[].*[)）\]]|[\d\s\-–—:/.,TZ]+(?:[AP]M)?)?\s*[:：]?\s*$/i
const MD_DATE_LINE_RE = /^\s*(?:[-*]\s*)?\**(?:date|created(?:[ _]at)?|time|exported(?:[ _]at)?|日期|时间|创建时间|导出时间)\**\s*[:：]\s*\**\s*(.+?)\s*\**\s*$/i

// 一行是不是角色分段标记（`## User`、`### 助手：`、`**Assistant:**`、`## You said:`）；是就返回角色。
// 连续空白先并成一个空格：下面的正则里空白都是 \s* / \s+，判定结果不变，但长空白串不会再让多个相邻空白量词回溯到秒级
function markdownRoleOf(rawLine) {
  const line = rawLine.replace(/\s+/g, ' ')
  const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
  const bold = heading ? null : /^\*\*(.+?)\*\*\s*[:：]?\s*$/.exec(line)
  const label = (heading?.[1] ?? bold?.[1] ?? '').replace(/^[^\p{L}\p{N}]+/u, '').replace(/\*+/g, '')
  const m = /^([\p{L}\p{N}]+)(.*)$/u.exec(label)
  if (!m || !MD_ROLE_REST_RE.test(m[2])) return null
  if (MD_USER_RE.test(m[1])) return 'user'
  return MD_ASSISTANT_RE.test(m[1]) ? 'assistant' : null
}

/**
 * Markdown 归档（Chat Memo 等工具导出、或手写的对话记录）：按角色小标题分段；一个角色标记都没有就整篇当一段。
 * name 是它在归档里的相对路径，当对话号用；fallbackMs 是文中找不到日期时用的时间（文件修改时间）。
 */
export function parseMarkdownArchive(text, { name = 'archive.md', fallbackMs = null } = {}) {
  let body = stripBom(String(text ?? '')).replace(/\r\n?/g, '\n')
  let title = ''
  let frontId = ''
  let createdMs = null
  const front = /^---\n([\s\S]*?)\n---\n?/.exec(body)
  if (front) {
    body = body.slice(front[0].length)
    for (const line of front[1].split('\n')) {
      const kv = /^([\w-]+)\s*:\s*(.+)$/.exec(line.trim())
      if (!kv) continue
      const value = kv[2].replace(/^["']|["']$/g, '').trim()
      if (/^title$/i.test(kv[1])) title = value
      else if (/^(?:id|conversation_id|session_id)$/i.test(kv[1])) frontId = value
      else if (/^(?:date|created|created_at|time)$/i.test(kv[1])) createdMs ??= toMs(value)
    }
  }

  const lines = body.split('\n')
  const segments = []
  const preamble = []
  let current = null
  let fence = null
  for (const line of lines) {
    // 代码块里的 `# 注释`、`## User` 是正文，不是分段标记
    const fenceMark = /^\s*(```|~~~)/.exec(line)?.[1] ?? null
    if (fenceMark && (fence === null || fence === fenceMark)) fence = fence === null ? fenceMark : null
    const role = fence === null && !fenceMark ? markdownRoleOf(line) : null
    if (role) {
      current = { role, lines: [] }
      segments.push(current)
    } else {
      (current ? current.lines : preamble).push(line)
    }
  }
  for (const line of preamble) {
    if (!title) title = /^#\s+(.+?)\s*#*\s*$/.exec(line)?.[1] ?? ''
    if (createdMs === null) createdMs = toMs(MD_DATE_LINE_RE.exec(line)?.[1] ?? '')
  }
  title ||= path.basename(name).replace(/\.(?:md|markdown)$/i, '')

  let messages = segments
    .map(seg => ({ role: seg.role, text: seg.lines.join('\n').trim(), ts_ms: null, external_id: null }))
    .filter(msg => msg.text)
  if (messages.length === 0) {
    const whole = body.trim()
    messages = whole ? [{ role: 'assistant', text: whole, ts_ms: null, external_id: null }] : []
  }
  // Markdown 身份按前文声明的 id 或「标题 + 全文消息」内容指纹定，不单靠相对文件名：
  // 这样不同目录的同名 chat.md 不会串档吞消息，同一份文件单文件/目录/ZIP 导入也 100% 幂等
  const fingerprint = sha256(`${title}\0${messages.map(m => `${m.role}\0${m.text}`).join('\0')}`).slice(0, 24)
  return [{
    format: 'markdown',
    external_id: frontId ? `id:${frontId}` : `md:${fingerprint}`,
    title,
    created_ms: createdMs ?? fallbackMs,
    updated_ms: null,
    messages,
  }]
}

const JSON_PARSERS = Object.freeze({
  chatgpt: parseChatgptExport,
  claude: parseClaudeExport,
  deepseek: parseDeepseekExport,
  gemini: parseGeminiTakeout,
})

/** 看 JSON 的形状认是哪家的导出；认不出返回 null。 */
export function detectJsonFormat(data) {
  const list = Array.isArray(data) ? data : (Array.isArray(data?.conversations) ? data.conversations : null)
  const first = list?.find(isObject)
  if (!first) return null
  if (Array.isArray(first.chat_messages)) return 'claude'
  if (isObject(first.mapping)) {
    const nodes = Object.values(first.mapping)
    const deepseek = first.inserted_at !== undefined || nodes.some(node => Array.isArray(node?.message?.fragments))
    return deepseek ? 'deepseek' : 'chatgpt'
  }
  if (typeof first.header === 'string' && typeof first.title === 'string' && first.time !== undefined) return 'gemini'
  if (Array.isArray(first.messages) && first.inserted_at !== undefined) return 'deepseek'
  return null
}

const isMarkdownName = name => /\.(?:md|markdown)$/i.test(name)
// 官方导出包里装对话的 JSON：ChatGPT / Claude / DeepSeek 的 conversations.json（大号导出会拆成 conversations-000.json 这样的几份），
// Takeout 的 Gemini 活动记录（文件名随账号语言变，认目录名/入口名里的 Gemini，或显式 --format gemini 时的 MyActivity.json）。
const isArchiveJsonName = (name, { rootName = '', format = 'auto' } = {}) =>
  /(?:^|\/)conversations(?:[-_]\d+)?\.json$/i.test(name)
  || ((/gemini/i.test(name) || /gemini/i.test(rootName)) && /\.json$/i.test(name))
  || (format === 'gemini' && /(?:^|\/)my\s*activity\.json$/i.test(name))

function readLimited(file, budget) {
  const size = fs.statSync(file).size
  if (size > budget.left) fail('DESK_ARCHIVE_TOO_LARGE', `归档内容超过 ${budget.max} 字节上限：${file}`, { path: file, max_bytes: budget.max })
  budget.left -= size
  return fs.readFileSync(file, 'utf8')
}

function walkDir(root, matchOpts, warnings) {
  const out = []
  let depthSkipped = 0
  let fileCapHit = false
  const walk = (dir, rel, depth) => {
    if (depth > DIR_MAX_DEPTH) { depthSkipped += 1; return }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
      const relName = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(path.join(dir, entry.name), relName, depth + 1)
      else if (entry.isFile() && (isMarkdownName(relName) || isArchiveJsonName(relName, matchOpts))) {
        if (out.length >= DIR_MAX_FILES) { fileCapHit = true; continue }
        out.push({ name: relName, file: path.join(dir, entry.name) })
      }
    }
  }
  walk(root, '', 0)
  if (depthSkipped > 0) warnings.push(`目录层级超过上限（${DIR_MAX_DEPTH} 层），有 ${depthSkipped} 个子目录未遍历`)
  if (fileCapHit) warnings.push(`目录内可导入文件超过上限（${DIR_MAX_FILES} 个），超出部分未处理`)
  return out
}

// tar/unzip 成员名模式转义：方括号、星号、问号、反斜杠须转义；unzip 额外防前导减号
const escapeGlobPattern = name => name.replace(/[\\[\]*?]/g, '\\$&')
function zipEntryPattern(name) {
  const escaped = escapeGlobPattern(name)
  return escaped.startsWith('-') ? `[-]${escaped.slice(1)}` : escaped
}

// bsdtar 在匹配目标文件之前就跳过无法解码的文件名，列目录和每次提取都会带着同一组警告退出。
// 只认这一类诊断，混有截断、CRC 错误、未找到目标等信息时不能采信 stdout。
function countSkippedTarNames(stderr) {
  let skipped = 0
  for (const line of String(stderr).trim().split(/\r?\n/)) {
    const message = line.trim().replace(/^(?:bsd)?tar(?:\.exe)?: /i, '').replace(/\.$/, '')
    if (message === 'Archive entry has empty or unreadable filename ... skipping') skipped += 1
    else if (message !== 'Error exit delayed from previous errors'
      && message !== 'Pathname cannot be converted from UTF-8 to current locale') return 0
  }
  return skipped
}

function runZipTool(cmd, args, maxBuffer, zipPath, listWarnings = null) {
  try {
    return execFileSync(cmd, args, { maxBuffer, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    if (error.code === 'ENOENT') return null
    if (error.code === 'ENOBUFS') fail('DESK_ARCHIVE_TOO_LARGE', `压缩包解开后超过上限，已停止：${zipPath}`, { path: zipPath })
    if (cmd === 'tar' && error.status === 1 && Buffer.isBuffer(error.stdout)) {
      const skipped = countSkippedTarNames(error.stderr)
      if (skipped > 0) {
        if (listWarnings) {
          for (let i = 0; i < skipped; i++) listWarnings.push('文件名为空或无法解码，从压缩包里取不出来，已跳过')
        }
        return error.stdout
      }
    }
    fail('DESK_ARCHIVE_UNZIP_FAILED', `${cmd} 读不了这个压缩包：${zipPath}（${String(error.stderr ?? error.message).trim().split('\n')[0]}）`, { path: zipPath })
  }
}

// macOS 系统自带 bsdtar（libarchive）能完整保留 ZIP 里的 UTF-8 中文文件名，而系统 unzip -Z1 会把中文名转成乱码；
// 优先用 tar -tf / tar -xOf --；tar 不存在或读不了 ZIP（如 Linux GNU tar）时回退 unzip，但保留超限错误。
// 数组传参、不过 shell、仅进内存不落盘。
function listZipEntries(zipPath, warnings) {
  let tarErr = null
  try {
    const tarOut = runZipTool('tar', ['-tf', zipPath], ZIP_LIST_MAX_BYTES, zipPath, warnings)
    if (tarOut !== null) return { via: 'tar', lines: tarOut.toString('utf8').split('\n') }
  } catch (error) {
    if (error.code !== 'DESK_ARCHIVE_UNZIP_FAILED') throw error
    tarErr = error
  }
  const unzipOut = runZipTool('unzip', ['-Z1', zipPath], ZIP_LIST_MAX_BYTES, zipPath)
  if (unzipOut !== null) return { via: 'unzip', lines: unzipOut.toString('utf8').split('\n') }
  if (tarErr) throw tarErr
  fail('DESK_ARCHIVE_UNZIP_MISSING', '读 .zip 需要系统自带的 tar 或 unzip 命令；没有的话先手动解压，再把目录交给导入器')
}

function extractZipEntry(zipPath, name, via, maxBuffer) {
  const out = via === 'tar'
    ? runZipTool('tar', ['-xOf', zipPath, '--', escapeGlobPattern(name)], maxBuffer, zipPath)
    : runZipTool('unzip', ['-p', zipPath, zipEntryPattern(name)], maxBuffer, zipPath)
  if (out === null) fail('DESK_ARCHIVE_UNZIP_MISSING', '读 .zip 需要系统自带的 tar 或 unzip 命令')
  return out
}

/** 列出归档里要读的文件：[{ name, read() → 文本, mtimeMs }]；read 会从 budget 里扣字节，超了就抛。 */
function listSources(inputPath, budget, { format = 'auto', warnings = [] } = {}) {
  const resolved = path.resolve(inputPath)
  const stat = fs.statSync(resolved, { throwIfNoEntry: false })
  if (!stat) fail('DESK_ARCHIVE_NOT_FOUND', `找不到归档：${resolved}`, { path: resolved })
  const matchOpts = { rootName: path.basename(resolved), format }
  if (stat.isDirectory()) {
    return walkDir(resolved, matchOpts, warnings).map(({ name, file }) => ({ name, mtimeMs: Math.trunc(fs.statSync(file).mtimeMs), read: () => readLimited(file, budget) }))
  }
  if (/\.zip$/i.test(resolved)) {
    const { via, lines } = listZipEntries(resolved, warnings)
    const matched = lines.map(line => line.trimEnd())
      .filter(name => name && !name.endsWith('/') && !name.split('/').some(part => part.startsWith('.') || SKIP_DIRS.has(part)))
      .filter(name => isMarkdownName(name) || isArchiveJsonName(name, matchOpts))
      .sort((a, b) => a.localeCompare(b))
    if (matched.length > DIR_MAX_FILES) {
      warnings.push(`压缩包内可导入文件超过上限（${DIR_MAX_FILES} 个），共 ${matched.length} 个，超出部分未处理`)
    }
    const names = matched.slice(0, DIR_MAX_FILES)
    return names.map(name => ({
      name,
      mtimeMs: Math.trunc(stat.mtimeMs),
      read: () => {
        if (budget.left <= 0) fail('DESK_ARCHIVE_TOO_LARGE', `压缩包解开后超过 ${budget.max} 字节上限，已停止：${resolved}`, { path: resolved, max_bytes: budget.max })
        const buf = extractZipEntry(resolved, name, via, budget.left)
        budget.left -= buf.length
        return buf.toString('utf8')
      },
    }))
  }
  return [{ name: path.basename(resolved), mtimeMs: Math.trunc(stat.mtimeMs), read: () => readLimited(resolved, budget) }]
}

/**
 * 读归档并解析出全部对话 → { conversations, files: [{ name, format, conversations, messages }], warnings }。只读，不碰事件库。
 * format：'auto' 逐个文件认；点名某一家时 JSON 都按那一家解析（markdown 则只读 .md）。
 */
export function loadArchive(inputPath, { format = 'auto', maxBytes = DEFAULT_MAX_ARCHIVE_BYTES } = {}) {
  if (format !== 'auto' && !ARCHIVE_FORMATS.includes(format)) {
    fail('DESK_ARCHIVE_FORMAT_INVALID', `不认识的归档格式：${format}（可选 auto / ${ARCHIVE_FORMATS.join(' / ')}）`, { format })
  }
  const budget = { max: maxBytes, left: maxBytes }
  const conversations = []
  const files = []
  const warnings = []
  for (const source of listSources(inputPath, budget, { format, warnings })) {
    const markdown = isMarkdownName(source.name)
    if (format !== 'auto' && markdown !== (format === 'markdown')) continue
    let raw
    try {
      raw = source.read()
    } catch (error) {
      // 压缩包里单个条目取不出来（多见于非 UTF-8 文件名，列表里的名字对不上包里的字节）：记一条跳过，不连累其余条目；超限等其他错误照抛
      if (error?.code !== 'DESK_ARCHIVE_UNZIP_FAILED') throw error
      warnings.push(`${source.name}：从压缩包里取不出来，已跳过（${error.message}）`)
      continue
    }
    const text = stripBom(raw)
    let parsed
    let used
    if (markdown) {
      used = 'markdown'
      parsed = parseMarkdownArchive(text, { name: source.name, fallbackMs: source.mtimeMs })
    } else {
      let data
      try {
        data = JSON.parse(text)
      } catch (error) {
        warnings.push(`${source.name}：不是合法 JSON，已跳过（${error.message}）`)
        continue
      }
      used = format === 'auto' ? detectJsonFormat(data) : format
      if (!used) {
        warnings.push(`${source.name}：认不出是哪家的导出，已跳过（可用 --format 点名）`)
        continue
      }
      parsed = JSON_PARSERS[used](data)
    }
    const kept = parsed.filter(conv => conv.messages.length > 0)
    if (parsed.length > kept.length) warnings.push(`${source.name}：${parsed.length - kept.length} 段对话没有可导入的消息，已跳过`)
    if (parsed.length === 0) warnings.push(`${source.name}：按 ${used} 格式没有解析出对话`)
    files.push({ name: source.name, format: used, conversations: kept.length, messages: kept.reduce((n, conv) => n + conv.messages.length, 0) })
    conversations.push(...kept)
  }
  if (files.length === 0 && warnings.length === 0) warnings.push('归档里没有找到可导入的文件（conversations*.json、Gemini 活动 JSON 或 .md）')
  return { conversations, files, warnings }
}

/**
 * 对话 → 要写进 trace_events 的事件。会话号、事件号只由归档内容决定：
 *   session_id = arch_<format>_<sha256(format, 对话号) 前 16 位>；
 *   event_id   = arch_ev_<sha256(session_id, 消息号) 前 24 位>，消息没有自己的号时用「角色 + 正文」，同会话里一模一样的再按出现次序区分。
 * 返回 { sessions: [{ session_id, source_app, format, title, messages }], events }；同一段对话在归档里出现两次只算一次。
 */
export function buildArchiveEvents(conversations, { projectId = null, nowMs = Date.now() } = {}) {
  const sessions = new Map()
  const events = []
  const seenEvents = new Set()
  for (const conv of conversations) {
    const format = conv.format
    const sourceApp = sourceAppOf(format)
    const firstText = conv.messages[0]?.text ?? ''
    const title = oneLine(conv.title) || oneLine(firstText).slice(0, 60) || '（无标题）'
    const clippedTitle = title.length > TITLE_MAX_CHARS ? title.slice(0, TITLE_MAX_CHARS) : title
    const externalId = conv.external_id != null && String(conv.external_id)
      ? String(conv.external_id)
      : `anon:${sha256(`${title}\0${conv.created_ms ?? ''}\0${firstText}`)}`
    const sessionId = `arch_${format}_${sha256(`${format}\0${externalId}`).slice(0, 16)}`
    const traceId = deterministicTraceId(sessionId)
    const session = sessions.get(sessionId) ?? { session_id: sessionId, source_app: sourceApp, format, title: clippedTitle, messages: 0 }
    sessions.set(sessionId, session)

    const occurrences = new Map()
    // 缺失时间戳按原消息顺序补齐，且不超过后面已知消息的最早时间（防首问缺时间时落到回复后面、出现先答后问）
    const nextKnown = new Array(conv.messages.length).fill(null)
    let seenFuture = null
    for (let i = conv.messages.length - 1; i >= 0; i -= 1) {
      if (conv.messages[i].ts_ms != null) seenFuture = conv.messages[i].ts_ms
      nextKnown[i] = seenFuture
    }
    let clock = conv.created_ms ?? seenFuture ?? nowMs
    let parentSpanId = null
    for (let i = 0; i < conv.messages.length; i += 1) {
      const msg = conv.messages[i]
      const baseKey = msg.external_id != null && String(msg.external_id) ? `id:${msg.external_id}` : `text:${sha256(`${msg.role}\0${msg.text}`)}`
      const nth = occurrences.get(baseKey) ?? 0
      occurrences.set(baseKey, nth + 1)
      const eventId = `arch_ev_${sha256(`${sessionId}\0${baseKey}${nth ? `#${nth}` : ''}`).slice(0, 24)}`
      const spanId = deterministicSpanId(eventId)
      const upper = nextKnown[i]
      const tsMs = msg.ts_ms ?? (upper != null ? Math.min(clock, upper) : (i === 0 ? clock : clock + 1))
      clock = Math.max(clock, tsMs)
      const linkTo = parentSpanId
      parentSpanId = spanId
      if (seenEvents.has(eventId)) continue
      seenEvents.add(eventId)
      session.messages += 1
      const summary = oneLine(msg.text)
      events.push({
        event_id: eventId,
        trace_id: traceId,
        span_id: spanId,
        parent_span_id: linkTo,
        source_kind: ARCHIVE_SOURCE_KIND,
        source_app: sourceApp,
        project_id: projectId,
        session_id: sessionId,
        kind: msg.role === 'user' ? 'chat.user' : 'chat.assistant',
        actor: msg.role === 'user' ? 'owner' : sourceApp,
        model: msg.model ?? null,
        ts_ms: tsMs,
        summary_text: summary.length > SUMMARY_MAX_CHARS ? summary.slice(0, SUMMARY_MAX_CHARS) : summary,
        attrs: { archived: true, imported: true, import_format: format, role: msg.role, content: msg.text, title },
      })
    }
  }
  return { sessions: [...sessions.values()], events }
}

// 预演用：只读连接看库里已有哪些；冷库用 immutable=1 快照避免新建 -wal/-shm，活动库走 WAL 并发只读
function readExisting(dbPath, events, sessions) {
  const none = { eventIds: new Set(), sessionIds: new Set(), dbExists: false }
  if (dbPath === ':memory:' || !fs.existsSync(dbPath)) return none
  let db
  if (!fs.existsSync(`${dbPath}-wal`) && !fs.existsSync(`${dbPath}-shm`)) {
    const uri = `file:${encodeURI(dbPath).replace(/#/g, '%23').replace(/\?/g, '%3F')}?mode=ro&immutable=1`
    try { db = new DatabaseSync(uri, { readOnly: true }) } catch { db = new DatabaseSync(dbPath, { readOnly: true }) }
  } else {
    db = new DatabaseSync(dbPath, { readOnly: true })
  }
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name))
    if (!tables.has('trace_events') || !tables.has('sessions_view')) return { ...none, dbExists: true }
    return { ...collectExisting(db, events, sessions), dbExists: true }
  } finally {
    db.close()
  }
}

function collectExisting(db, events, sessions) {
  const hasEvent = db.prepare('SELECT 1 FROM trace_events WHERE event_id = ?')
  const hasSession = db.prepare('SELECT 1 FROM sessions_view WHERE session_id = ?')
  return {
    eventIds: new Set(events.filter(ev => hasEvent.get(ev.event_id)).map(ev => ev.event_id)),
    sessionIds: new Set(sessions.filter(s => hasSession.get(s.session_id)).map(s => s.session_id)),
  }
}

/** Target DB path: explicit dbPath > YUNNA_HOST_DB env > default Yunna home. */
export function resolveImportDbPath({ dbPath = null, env = process.env } = {}) {
  return resolveHostDbPath({ dbPath, env, respectHostDbEnv: true })
}

/**
 * 导入一份归档。apply 为假（默认）只解析、只读核对，库都不建；为真才经 openHostDb + appendEventsBatch 写入。
 * → { applied, input, db_path, db_exists, formats: { <format>: { conversations, messages } }, files, conversations, messages,
 *     new_events, skipped_events, new_sessions, sessions_sample, warnings }；预演时 new_* 是预计数，apply 后是实际写入数。
 */
export function importChatArchive({
  inputPath = undefined,
  format = 'auto',
  projectId = null,
  dbPath = null,
  apply = false,
  env = process.env,
  maxBytes = DEFAULT_MAX_ARCHIVE_BYTES,
} = {}) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) fail('DESK_ARCHIVE_NOT_FOUND', '需要归档路径（文件、目录或 .zip）')
  const loaded = loadArchive(inputPath, { format, maxBytes })
  const { sessions, events } = buildArchiveEvents(loaded.conversations, { projectId: projectId || null })
  const target = resolveImportDbPath({ dbPath, env })

  const formats = {}
  for (const session of sessions) {
    formats[session.format] ??= { conversations: 0, messages: 0 }
    formats[session.format].conversations += 1
    formats[session.format].messages += session.messages
  }
  const report = {
    applied: false,
    input: path.resolve(inputPath),
    db_path: target,
    db_exists: false,
    formats,
    files: loaded.files,
    conversations: sessions.length,
    messages: events.length,
    new_events: 0,
    skipped_events: 0,
    new_sessions: 0,
    sessions_sample: sessions.slice(0, 5).map(s => ({ session_id: s.session_id, source_app: s.source_app, title: s.title, messages: s.messages })),
    warnings: loaded.warnings,
  }

  if (!apply) {
    const existing = readExisting(target, events, sessions)
    report.db_exists = existing.dbExists
    report.skipped_events = existing.eventIds.size
    report.new_events = events.length - existing.eventIds.size
    report.new_sessions = sessions.length - existing.sessionIds.size
    return report
  }

  const hostDb = openHostDb({ dbPath: target, env })
  try {
    const existing = collectExisting(hostDb.db, events, sessions)
    const fresh = events.filter(ev => !existing.eventIds.has(ev.event_id))
    let inserted = 0
    for (let i = 0; i < fresh.length; i += WRITE_BATCH) inserted += hostDb.appendEventsBatch(fresh.slice(i, i + WRITE_BATCH)).inserted
    report.applied = true
    report.db_exists = true
    report.new_events = inserted
    report.skipped_events = events.length - inserted
    report.new_sessions = sessions.length - existing.sessionIds.size
    return report
  } finally {
    hostDb.close()
  }
}
