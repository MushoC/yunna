// Canonical logical project name resolver across multi-device local paths.
//
// Pure resolver canonicalProject(raw, options):
//   - Strips device prefixes (@<device>/)
//   - Collapses sibling <X>-wt worktrees and in-repo worktrees (.claude/worktrees/, .worktrees/)
//   - Resolves ~/.codex/worktrees/<slot>/<Repo> via knownProjects
//   - Matches Claude encoded project keys (-Users-...) via bounded longest-prefix against knownProjects
//   - Returns null for temp paths, home root, and reserved keys (never fabricates a project name)

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DEVICE_PREFIX_RE = /^@[a-z0-9-]{1,40}\//
const RESERVED_EXACT = new Set(['.', '..', '~', '/', 'codex', 'codex-global'])
const TEMP_PATH_RE = /^\/(?:private\/)?(?:tmp|var\/folders)(?:\/|$)/i
const HOME_ROOT_RE = /^(?:~|\/(?:Users|home)\/[^/]+)\/?$/
const IN_REPO_WORKTREE_RE = /\/(?:\.claude\/worktrees|\.worktrees)\//
const CODEX_WORKTREE_RE = /^(?:~|\/(?:Users|home)\/[^/]+)\/\.codex\/worktrees\/[^/]+\/([^/]+)(?:\/.*)?$/
const ENCODED_TEMP_RE = /^-+(?:private-)?(?:tmp|var-folders)(?:-|$)/i
const ENCODED_HOME_ROOT_RE = /^-(?:Users|home)-[^-]+$/i
const ENCODED_WORKTREE_SPLIT_RE = /--(?:claude-worktrees|worktrees)-/
const MACOS_TCC_REL_RE = /^(?:Desktop|Documents|Downloads|Movies|Music|Pictures|Library\/Mobile Documents|Library\/CloudStorage)(?:\/|$)/i
const MAX_DOTGIT_FILE_BYTES = 4096

export function isProtectedUserPath(rawPath, { platform = process.platform, homeDir = os.homedir() } = {}) {
  if (platform !== 'darwin' || typeof rawPath !== 'string' || !rawPath) return false
  const norm = rawPath.replace(/\\/g, '/').replace(/\/+/g, '/')
  const normHome = String(homeDir || '').replace(/\\/g, '/').replace(/\/+$/, '')
  if (normHome && norm.startsWith(`${normHome}/`)) {
    return MACOS_TCC_REL_RE.test(norm.slice(normHome.length + 1))
  }
  const userMatch = /^\/Users\/[^/]+\/(.+)$/i.exec(norm)
  return Boolean(userMatch && MACOS_TCC_REL_RE.test(userMatch[1]))
}

function isReadableLocalSmallFile(filePath, st) {
  if (!st || !st.isFile()) return false
  if (st.size <= 0 || st.size > MAX_DOTGIT_FILE_BYTES) return false
  // On macOS APFS/FileProvider (iCloud Drive, CloudStorage), evicted cloud-only placeholders have size > 0 and blocks === 0.
  // Calling open()/readFileSync() on them blocks synchronously in the kernel waiting for cloud download.
  if (typeof st.blocks === 'number' && st.blocks === 0 && st.size > 0) return false
  return Boolean(filePath)
}

export const encodeProjectSegment = name => String(name ?? '').replace(/[^a-zA-Z0-9]/g, '-')

export function isReservedProjectKey(value) {
  const s = String(value ?? '').trim()
  if (!s) return true
  const lower = s.toLowerCase()
  return RESERVED_EXACT.has(lower)
}

export function canonicalizeProjectName(name, knownProjects = []) {
  const trimmed = String(name ?? '').trim()
  if (!trimmed || isReservedProjectKey(trimmed)) return null
  if (trimmed.includes('/') || trimmed.includes('\\')) return null
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return null
  }
  const lower = trimmed.toLowerCase()
  const uniqueKnown = [...new Set(knownProjects.map(p => String(p ?? '').trim()).filter(Boolean))]
  const hits = uniqueKnown.filter(p => p.toLowerCase() === lower)
  if (hits.length === 1) return hits[0]
  if (hits.length > 1) return null
  return trimmed
}

export function resolveGitMainWorktree(dir, options = {}) {
  if (!dir || typeof dir !== 'string') return null
  const norm = dir.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '') || '/'
  if (isProtectedUserPath(norm, options)) {
    if (IN_REPO_WORKTREE_RE.test(norm)) {
      return norm.split(IN_REPO_WORKTREE_RE)[0] || null
    }
    return null
  }
  let cur = dir
  for (let i = 0; i < 8; i += 1) {
    if (isProtectedUserPath(cur, options)) return null
    const dotGit = path.join(cur, '.git')
    try {
      const st = fs.lstatSync(dotGit)
      if (st.isDirectory()) return cur
      if (isReadableLocalSmallFile(dotGit, st)) {
        const line = fs.readFileSync(dotGit, 'utf8').trim()
        const m = /^gitdir:\s*(.+)$/m.exec(line)
        if (!m) return null
        const gitDir = path.resolve(cur, m[1].trim())
        if (isProtectedUserPath(gitDir, options)) return null
        const commonPath = path.join(gitDir, 'commondir')
        let common = null
        try {
          const commonStat = fs.lstatSync(commonPath)
          if (isReadableLocalSmallFile(commonPath, commonStat)) {
            common = path.resolve(gitDir, fs.readFileSync(commonPath, 'utf8').trim())
          }
        } catch (err) {
          if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR' && err?.code !== 'EACCES') return null
        }
        if (common && path.basename(common) === '.git') return path.dirname(common)
        return null
      }
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR' && err?.code !== 'EACCES') return null
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function resolveEncodedKey(encoded, { projectsDirName, knownProjects }) {
  if (ENCODED_TEMP_RE.test(encoded) || ENCODED_HOME_ROOT_RE.test(encoded)) return null
  const dirEsc = escapeRe(encodeProjectSegment(projectsDirName))
  const prefixes = [
    new RegExp(`^-(?:Users|home)-[^-]+-${dirEsc}-(.+)$`),
    /^-(?:Users|home)-[^-]+--codex-worktrees-[^-]+-(.+)$/,
  ]
  let rest = null
  for (const re of prefixes) {
    const m = re.exec(encoded)
    if (m) { rest = m[1]; break }
  }
  if (!rest) return null
  const withoutWt = rest.split(ENCODED_WORKTREE_SPLIT_RE)[0]
  if (!withoutWt) return null

  const uniqueKnown = [...new Set(knownProjects.map(p => String(p ?? '').trim()).filter(Boolean))]
  if (!uniqueKnown.length) return null

  const lowerRest = withoutWt.toLowerCase()
  let bestLen = -1
  let winners = []
  for (const proj of uniqueKnown) {
    const enc = encodeProjectSegment(proj).toLowerCase()
    if (!enc) continue
    const exact = lowerRest === enc
    const boundedPrefix = !exact && lowerRest.startsWith(`${enc}-`)
    if (!exact && !boundedPrefix) continue
    if (enc.length > bestLen) {
      bestLen = enc.length
      winners = [proj]
    } else if (enc.length === bestLen) {
      winners.push(proj)
    }
  }
  return winners.length === 1 ? winners[0] : null
}

// Sibling worktree container ~/Projects/<X>-wt[/<branch>]: keep standalone git repos separate; otherwise collapse to <X>.
function resolveWtSiblingProject(homePrefix, projectsDirName, segment, knownProjects) {
  const m = /^(.+)-wt$/i.exec(segment)
  if (!m) return null
  const home = homePrefix === '~' ? os.homedir() : homePrefix
  const wtDir = path.join(home, projectsDirName, segment)
  try {
    if (fs.lstatSync(path.join(wtDir, '.git')).isDirectory()) {
      return null
    }
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return null
  }
  const base = m[1]
  const lower = base.toLowerCase()
  const known = knownProjects.map(p => String(p ?? '').trim()).find(p => p.toLowerCase() === lower)
  if (known) return known
  try {
    if (fs.statSync(path.join(home, projectsDirName, base)).isDirectory()) return base
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return null
  }
  return null
}

function resolveRealPath(rawPath, { projectsDirName, knownProjects }) {
  const norm = rawPath.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '') || '/'
  if (TEMP_PATH_RE.test(norm) || HOME_ROOT_RE.test(norm) || norm === '/') return null

  const codexWt = CODEX_WORKTREE_RE.exec(norm)
  if (codexWt) return canonicalizeProjectName(codexWt[1], knownProjects)

  const basePath = norm.split(IN_REPO_WORKTREE_RE)[0]

  const dirRe = new RegExp(`^(~|\\/(?:Users|home)\\/[^/]+)\\/${escapeRe(projectsDirName)}\\/([^/]+)(?:\\/.*)?$`)
  const std = dirRe.exec(basePath)
  if (std) {
    const wtMain = resolveWtSiblingProject(std[1], projectsDirName, std[2], knownProjects)
    return canonicalizeProjectName(wtMain || std[2], knownProjects)
  }

  return null
}

export function canonicalProject(raw, { projectsDirName = 'Projects', knownProjects = [] } = {}) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  const stripped = trimmed.replace(DEVICE_PREFIX_RE, '').trim()
  if (!stripped) return null

  if (isReservedProjectKey(stripped)) return null
  if (stripped.startsWith('/') || stripped.startsWith('~/') || stripped === '~') {
    return resolveRealPath(stripped, { projectsDirName, knownProjects })
  }
  if (stripped.startsWith('-')) {
    return resolveEncodedKey(stripped, { projectsDirName, knownProjects })
  }
  return canonicalizeProjectName(stripped, knownProjects)
}

/**
 * Scan top-level workspace directories to build knownProjects for canonical matching.
 * Explicit project_id config wins on casing (e.g. MyApp vs myapp); <X>-wt worktree roots collapse into <X>.
 */
export function scanKnownProjectNames(projectsRoot) {
  if (!projectsRoot) return []
  let entries
  try {
    entries = fs.readdirSync(projectsRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const dirs = new Map() // lower -> dir name
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue
    dirs.set(e.name.toLowerCase(), e.name)
  }
  const merged = new Map(dirs)
  for (const lower of [...merged.keys()]) {
    const m = /^(.+)-wt$/.exec(lower)
    if (!m || !merged.has(m[1])) continue
    const dirName = dirs.get(lower)
    if (dirName) {
      try {
        if (fs.lstatSync(path.join(projectsRoot, dirName, '.git')).isDirectory()) continue
      } catch (err) {
        if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') continue
      }
    }
    merged.delete(lower)
  }
  return [...merged.values()].sort()
}

const COMMON_CODE_ROOTS = ['Projects', 'projects', 'Code', 'code', 'Workspace', 'workspace', 'Repos', 'repos', 'dev', 'src']

/**
 * Create a lightweight, cached workspace -> canonical project resolver for Yunna.
 * Works across macOS & Linux without manual configuration.
 */
export function createProjectResolver({ homeDir = os.homedir(), ttlMs = 60_000 } = {}) {
  let cachedKnown = []
  let cachedAt = 0
  const gitRootCache = new Map()

  function getKnownProjects() {
    const now = Date.now()
    if (now - cachedAt < ttlMs && cachedKnown.length > 0) return cachedKnown
    const set = new Set()
    for (const dirName of COMMON_CODE_ROOTS) {
      const full = path.join(homeDir, dirName)
      if (!fs.existsSync(full)) continue
      for (const name of scanKnownProjectNames(full)) set.add(name)
    }
    cachedKnown = [...set].sort()
    cachedAt = now
    return cachedKnown
  }

  function lookupGitMain(cwd) {
    if (!cwd || typeof cwd !== 'string') return null
    if (gitRootCache.has(cwd)) return gitRootCache.get(cwd)
    const root = resolveGitMainWorktree(cwd, { homeDir })
    if (gitRootCache.size > 500) gitRootCache.clear()
    gitRootCache.set(cwd, root)
    return root
  }

  function collapseWorktreeAlias(name, knownProjects) {
    if (!name) return null
    const wtMatch = /^(.+?)-wt(?:-[^/]+)?$/i.exec(name)
    if (wtMatch) {
      const hit = canonicalizeProjectName(wtMatch[1], knownProjects)
      if (hit && knownProjects.some(k => k.toLowerCase() === hit.toLowerCase())) return hit
    }
    return name
  }

  return function resolveProject(rawProjectId, cwd = null) {
    const knownProjects = getKnownProjects()
    if (typeof rawProjectId === 'string' && rawProjectId.trim()) {
      const directHit = canonicalProject(rawProjectId, { knownProjects })
      if (directHit) return collapseWorktreeAlias(directHit, knownProjects)
    }

    let cleanCwd = cwd
    if (typeof cwd === 'string' && cwd.startsWith('file://')) {
      cleanCwd = cwd.slice(7)
      // 百分号残缺（file:///x/50%off）就原样用。库只增不改，抛错会让含这一行的查询从此都失败
      try { cleanCwd = decodeURIComponent(cleanCwd) } catch (err) { if (!(err instanceof URIError)) throw err }
    }
    const gitRoot = cleanCwd ? lookupGitMain(cleanCwd) : null

    for (const candidate of [gitRoot, cleanCwd]) {
      if (!candidate || typeof candidate !== 'string') continue
      const hit = canonicalProject(candidate, { knownProjects })
      if (hit) return collapseWorktreeAlias(hit, knownProjects)
    }

    // Fallback: if cwd is inside a git repo outside ~/Projects, use the repo root folder name
    if (gitRoot) {
      const base = path.basename(gitRoot)
      const norm = canonicalizeProjectName(base, knownProjects)
      if (norm) return collapseWorktreeAlias(norm, knownProjects)
    }
    return null
  }
}
