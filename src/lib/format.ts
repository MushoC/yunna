// Shared formatting helpers and 12-color transit route mapping for Yunna.
import type { Locale } from './locale.ts'

const TOOL_ROUTE_INDEX: Record<string, number> = {
  claude_code: 1,
  claude: 1,
  codex_cli: 2,
  codex: 2,
  kimi_cli: 3,
  kimi: 3,
  antigravity: 4,
  agy: 4,
  pi_cli: 5,
  pi: 5,
  grok_cli: 7,
  grok_build: 7,
  grok: 7,
  otlp: 6,
  archive_import: 12,
}

const TOOL_LABELS: Record<string, string> = {
  claude_code: 'Claude Code',
  claude: 'Claude',
  codex_cli: 'Codex',
  codex: 'Codex',
  kimi_cli: 'Kimi CLI',
  kimi: 'Kimi',
  antigravity: 'Antigravity',
  agy: 'Antigravity',
  pi_cli: 'Pi CLI',
  pi: 'Pi',
  grok_cli: 'Grok CLI',
  grok_build: 'Grok Build',
  grok: 'Grok',
  otlp: 'OTLP',
  yunna: 'Yunna',
  archive_import: '归档导入',
}

export function routeColorVar(sourceApp: string | null | undefined): string {
  const key = (sourceApp || 'unknown').toLowerCase()
  if (TOOL_ROUTE_INDEX[key]) return `var(--route-${TOOL_ROUTE_INDEX[key]})`
  let hash = 0
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0
  }
  return `var(--route-${(hash % 12) + 1})`
}

export function formatToolLabel(sourceApp: string | null | undefined, lang: Locale = 'zh'): string {
  if (!sourceApp) return lang === 'en' ? 'Unknown' : '未知工具'
  const key = sourceApp.toLowerCase()
  if (key === 'archive_import') return lang === 'en' ? 'Archive' : '归档导入'
  return TOOL_LABELS[key] || sourceApp
}

const WORKLOAD_LABELS: Record<Locale, Record<string, string>> = {
  zh: {
    blender_3d: '3D 烘焙', video_encode: '视频编码', veo_video: 'Veo 视频', cuda_12g: 'CUDA 12 GB',
    cloud_gpu_24g_plus: '云 GPU 24 GB+', cpu_build: '构建与测试', code_review: '代码审核',
  },
  en: {
    blender_3d: '3D Bake', video_encode: 'Video Enc', veo_video: 'Veo Video', cuda_12g: 'CUDA 12 GB',
    cloud_gpu_24g_plus: 'Cloud GPU 24G+', cpu_build: 'Build & Test', code_review: 'Code Review',
  },
}
export const formatWorkload = (workload: string, lang: Locale = 'zh') => WORKLOAD_LABELS[lang][workload] ?? workload

export function formatUsd(value: number | null | undefined, { allowZero = false } = {}): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  if (value === 0 && !allowZero) return '—'
  if (Math.abs(value) < 0.005 && value !== 0) return value < 0 ? '-<$0.01' : '<$0.01'
  const sign = value < 0 ? '-' : ''
  return `${sign}$${Math.abs(value).toFixed(2)}`
}

export function formatPercent(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—'
  return `${(ratio * 100).toFixed(1)}%`
}

export function formatTokens(count: number | null | undefined): string {
  if (count === null || count === undefined || !Number.isFinite(count)) return '—'
  if (count === 0) return '0'
  if (count >= 1_000_000_000) return `${(count / 1_000_000_000).toFixed(2)}B`
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`
  return String(Math.round(count))
}

export function formatClock(tsMs: number | null | undefined): string {
  if (!tsMs || !Number.isFinite(tsMs)) return '—'
  const d = new Date(tsMs)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

export function formatRelativeTime(tsMs: number | null | undefined, lang: Locale = 'zh'): string {
  if (!tsMs || !Number.isFinite(tsMs)) return '—'
  const diff = Date.now() - tsMs
  if (diff < 60_000) return lang === 'en' ? 'Just now' : '刚刚'
  const mins = Math.floor(diff / 60_000)
  if (mins < 60) return lang === 'en' ? `${mins}m ago` : `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return lang === 'en' ? `${hours}h ago` : `${hours} 小时前`
  const days = Math.floor(hours / 24)
  return lang === 'en' ? `${days}d ago` : `${days} 天前`
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
}

export function singleLine(text: string | null | undefined, maxLen = 140): string {
  if (!text) return ''
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxLen) return cleaned
  const end = maxLen - 1
  const cut = cleaned.charCodeAt(end)
  return cleaned.slice(0, cut >= 0xdc00 && cut <= 0xdfff ? end - 1 : end) + '…'
}

const STEP_LABELS: Record<Locale, Record<string, string>> = {
  zh: {
    'turn.user': '用户提问',
    'turn.assistant': '助手响应',
    'llm.call': '模型推理',
    'tool.call': '工具执行',
    'tool.result': '工具返回',
    'session.model_changed': '切换模型',
    'session.thinking_changed': '调整思考强度',
    'session.info': '会话标题',
    'chat.compact': '压缩上下文',
    'run.summary': '分支摘要',
    'session.start': '开启会话',
    'session.created': '新建会话',
    'session.end': '结束会话',
    'session.topic.linked': '话题归并',
    'peer.run': '跨端委派',
    'cloud.run': '云端算力',
  },
  en: {
    'turn.user': 'Prompt',
    'turn.assistant': 'Reply',
    'llm.call': 'LLM Call',
    'tool.call': 'Tool Call',
    'tool.result': 'Tool Ret',
    'session.model_changed': 'Model Switch',
    'session.thinking_changed': 'Thinking Level',
    'session.info': 'Session Title',
    'chat.compact': 'Compact Ctx',
    'run.summary': 'Branch Summary',
    'session.start': 'Session Start',
    'session.created': 'New Session',
    'session.end': 'Session End',
    'session.topic.linked': 'Topic Linked',
    'peer.run': 'Peer Delegate',
    'cloud.run': 'Cloud Compute',
  },
}

export function formatStepKind(kind: string | null | undefined, lang: Locale = 'zh'): string {
  if (!kind) return lang === 'en' ? 'Event' : '事件'
  const k = kind.toLowerCase()
  const dict = STEP_LABELS[lang]
  if (dict[k]) return dict[k]
  if (k.startsWith('tool.')) return lang === 'en' ? 'Tool Call' : '工具调用'
  if (k.startsWith('llm.')) return lang === 'en' ? 'LLM Call' : '模型推理'
  if (k.startsWith('turn.')) return lang === 'en' ? 'Turn' : '对话轮次'
  if (k.startsWith('session.')) return lang === 'en' ? 'Session' : '会话事件'
  return kind
}

export function inferVendorLabel(
  provider: string | null | undefined,
  model: string | null | undefined,
  sourceApp: string | null | undefined,
  lang: Locale = 'zh',
): string {
  const p = (provider || '').toLowerCase()
  const m = (model || '').toLowerCase()
  const s = (sourceApp || '').toLowerCase()
  if (p.includes('anthropic') || m.includes('claude') || s.includes('claude')) return 'Anthropic'
  if (p.includes('openai') || m.includes('gpt') || m.includes('codex') || m.startsWith('o1') || m.startsWith('o3') || m.startsWith('o4') || s.includes('codex')) return 'OpenAI'
  if (p.includes('google') || p.includes('gemini') || m.includes('gemini') || s.includes('antigravity') || s === 'agy') return 'Google'
  if (p.includes('moonshot') || p.includes('kimi') || m.includes('kimi') || m.includes('moonshot') || s.includes('kimi')) return 'Moonshot'
  if (p.includes('deepseek') || m.includes('deepseek')) return 'DeepSeek'
  if (p.includes('zhipu') || m.includes('glm')) return 'Zhipu'
  if (p.includes('xai') || m.includes('grok') || s.includes('grok')) return 'xAI'
  if (p.includes('minimax') || m.includes('minimax')) return 'MiniMax'
  return provider ? singleLine(provider, 24) : formatToolLabel(sourceApp, lang)
}

export function formatStorageBytes(bytes: number) {
  if (bytes > 0 && bytes < 1024 ** 2) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  if (bytes > 0 && bytes < 1024 ** 3 / 10) return `${Math.round(bytes / 1024 ** 2)} MB`
  return `${Number((bytes / 1024 ** 3).toFixed(1))} GB`
}
