// Claude Code project key mapping: filesystem path -> ~/.claude/projects directory name.
// Used to locate local Claude session logs consistently across platforms.
import fs from 'node:fs'
import path from 'node:path'

// Claude Desktop 在查看端保存的远端日志副本（含子代理）。真实项目键由绝对路径编码，
// 不会是裸 ssh-UUID。只识别 projects 直属目录，不按用户名、cwd 或普通项目名猜设备。
export function isClaudeSshMirror(file, projectsRoot = null) {
  if (typeof file !== 'string') return false
  const normalized = (projectsRoot ? path.relative(projectsRoot, file) : file).replaceAll('\\', '/')
  const project = projectsRoot ? normalized.split('/')[0] : normalized.match(/(?:^|\/)\.claude\/projects\/([^/]+)\//i)?.[1]
  return /^ssh-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(project)
}

// Claude Code truncates encoded project keys longer than 200 chars and appends a '-' + path hash suffix.
const CLAUDE_PROJECT_KEY_MAX = 200

// 路径 → ~/.claude/projects 下的目录名（纯函数，不解析真实路径）：非字母数字的字符一律换成「-」；
// 超过上限时取前 200 个，接「-」和原路径的 32 位字符串哈希（base36）。不截断时长路径的会话日志找不到
export function encodeClaudeProjectKey(dir) {
  const text = String(dir)
  const key = text.replace(/[^a-zA-Z0-9]/g, '-')
  if (key.length <= CLAUDE_PROJECT_KEY_MAX) return key
  let hash = 0
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0
  return `${key.slice(0, CLAUDE_PROJECT_KEY_MAX)}-${Math.abs(hash).toString(36)}`
}

// 按 cwd 的真实路径算（与 ~/.claude/projects 下实有目录名一致）
export function claudeProjectKey(cwd) {
  let real
  try { real = fs.realpathSync(path.resolve(cwd)) } catch { real = path.resolve(cwd) }
  return encodeClaudeProjectKey(real)
}
