// Passive origin/route detection, scoped archive manifests, and on-demand cloud eligibility.
import { lstat, opendir, readFile, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { archivePolicy, familyName } from '../lib/archive.mjs'
import { redactEgressText } from '../lib/egress-redact.mjs'
import { PORTS } from './providers.mjs'

const codeHosts = { 'github.com': 'github', 'gitee.com': 'gitee', 'cnb.cool': 'cnb', 'gitcode.com': 'gitcode' }
const codePort = host => host.startsWith('gitlab.') ? 'gitlab' : Object.hasOwn(codeHosts, host) ? codeHosts[host] : null

export function parseOrigin(text) {
  let origin = false
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) origin = /^\s*\[remote\s+"origin"\s*\]/i.test(line)
    const value = origin && /^\s*url\s*=\s*"?([^"\s]+)"?\s*$/i.exec(line)?.[1]
    if (!value) continue
    try {
      const url = new URL(value.includes('://') ? value : value.replace(/^(?:[^/:@]+@)?([\w.-]+):(.+)$/, 'ssh://$1/$2'))
      const host = url.hostname.toLowerCase()
      if (!['https:', 'http:', 'git:', 'ssh:'].includes(url.protocol) || !host.includes('.') || !url.pathname.slice(1)
        || /^(?:127\.|0\.0\.0\.0)|(?:^|\.)localhost$|\.local$/.test(host)) continue
      return { has_remote: true, port: codePort(host) }
    } catch (err) {
      if (!(err instanceof TypeError)) throw err
    }
  }
  return { has_remote: false, port: null }
}

export function publicDomain(value) {
  if (typeof value !== 'string') return null
  const raw = value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^\*\./,'').split('/')[0]
  if (!raw || raw.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(raw)
      || /(?:^|\.)(?:local|localhost|internal|ts\.net)$/.test(raw) || redactEgressText(raw).total) return null
  return raw
}

function collectDomains(value, result) {
  if (Array.isArray(value)) return value.forEach(v => collectDomains(v, result))
  const name = publicDomain(typeof value === 'object' ? value?.pattern ?? value?.domain : value)
  if (name) result.add(name)
}

export function parseRoutes(text, format) {
  const domains = new Set()
  if (format === 'CNAME') collectDomains(text.trim(), domains)
  else if (format.endsWith('.toml')) {
    const uncommented = text.replace(/"(?:\\.|[^"\\])*"|'[^']*'|#[^\n]*/g, s => s.startsWith('#') ? '' : s)
    const keys = /^\s*(?:routes?|custom_domains)\s*=\s*(\[[^\]]*\]|\{[^}]*\}|"[^"]*"|'[^']*')/gm
    for (const [, value] of uncommented.matchAll(keys)) {
      for (const m of value.matchAll(/(?:^|[\[,]\s*|\b(?:pattern|domain)\s*=\s*)["']([^"']+)["']/g)) collectDomains(m[1], domains)
    }
    for (const block of uncommented.split(/(?=^\s*\[)/m)) {
      if (/^\s*\[\[(?:routes|custom_domains)\]\]/.test(block)) {
        collectDomains(/^\s*(?:pattern|domain)\s*=\s*["']([^"']+)/m.exec(block)?.[1], domains)
      }
    }
  } else {
    const stripped = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, s => s[0] === '/' ? '' : s)
    try {
      const cfg = JSON.parse(stripped.replace(/,\s*([}\]])/g, '$1'))
      for (const key of ['routes','route','custom_domains']) collectDomains(cfg?.[key], domains)
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err
    }
  }
  return [...domains]
}

async function entry(file) {
  try { return await lstat(file) }
  catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}

async function fileText(file, signal) {
  const info = await entry(file)
  if (!info?.isFile() || info.size > 1024 * 1024) return ''
  return readFile(file, { encoding: 'utf8', signal })
}

const temporary = new Set(['node_modules','.git','.cache','.venv','.next','__pycache__','.claude','.codex','.private'])
const bytesLimit = 100 * 1024 ** 2
export const ARCHIVE_TOP_FILES = 200 // 归档清单每个项目只带体积最大的这些：上万行的提示词谁也贴不进去，还让每次看板请求多出 5 MB
async function* regularFiles(root, safe, signal, budget = { left: 50000, skipped: 0 }, prefix = '') {
  const directory = await opendir(path.join(root, prefix))
  for await (const item of directory) {
    signal.throwIfAborted()
    if (--budget.left < 0) throw new Error('inventory_limit')
    const rel = prefix + item.name
    if (temporary.has(item.name) || (safe && (!safe(rel) || item.isSymbolicLink()))) {
      budget.skipped++
      continue
    }
    if (item.isSymbolicLink()) {
      const target = await realpath(path.join(root, rel))
      const info = await lstat(target)
      if (info.size >= bytesLimit || (info.isDirectory() && !target.startsWith(root + path.sep))) throw new Error('unverified_link')
    } else if (item.isDirectory()) {
      if (item.name === 'target' && await entry(path.join(root, prefix, 'Cargo.toml'))) {
        budget.skipped++
        continue
      }
      if (await entry(path.join(root, rel, '.git'))) {
        if (!safe) throw new Error('nested_repository')
        budget.skipped++
        continue
      }
      yield* regularFiles(root, safe, signal, budget, rel + '/')
    } else if (item.isFile()) {
      const info = await lstat(path.join(root, rel))
      if (info.isFile()) yield { path: rel, bytes: info.size, modified_ms: Math.trunc(info.mtimeMs), links: info.nlink }
    }
  }
}

// A remote-tracking object with matching contents is required for any very large file.
// No fetch, index updates or implicit access to a promisor remote.
export async function assetState(root, signal, run) {
  const git = args => run('git', ['--no-lazy-fetch', '--no-optional-locks', '-C', root, ...args], signal)
  const big = []
  try {
    for await (const item of regularFiles(root, null, signal)) {
      if (item.bytes >= bytesLimit) big.push(item.path)
    }
    if (!big.length) return 'clear'
    const remote = (await git(['rev-parse','--symbolic-full-name','@{upstream}'])).trim()
    if (!remote.startsWith('refs/remotes/origin/')) return 'local_large_assets'
    for (const file of big) {
      const object = (await git(['rev-parse','--verify',remote + ':' + file])).trim()
      const hash = (await git(['hash-object','--no-filters','--',file])).trim()
      if (!/^(?:[\da-f]{40}|[\da-f]{64})$/.test(hash) || hash !== object) return 'local_large_assets'
    }
    return 'clear'
  } catch (err) {
    return big.length && !signal.aborted ? 'local_large_assets' : 'unknown'
  }
}

async function projectRoots(homeDir, repos) {
  const roots = new Set()
  const base = path.join(homeDir, 'Projects')
  try {
    for (const e of await readdir(base, { withFileTypes: true })) {
      if (e.isDirectory() && !e.name.startsWith('.')) roots.add(path.join(base, e.name))
    }
  } catch (err) {
    if (!['ENOENT','ENOTDIR','EACCES','EPERM'].includes(err.code)) throw err
  }
  for (const repo of repos) {
    if (typeof repo !== 'string' || /[\0\r\n]/.test(repo)) continue
    const full = repo.startsWith('~/') ? path.join(homeDir,repo.slice(2)) : repo
    if (path.isAbsolute(full)) roots.add(path.resolve(full))
  }
  return [...roots].sort()
}

export async function projectFiles({ homeDir, setup, repos = [], signal, manifestLimit = 15000 }) {
  let error = null
  const { selected, local } = setup
  const sandbox = selected.has('claude_cloud') || selected.has('codex_cloud')
  const egress = selected.has('cloudflare') || selected.has('aws')
  const physicalHome = await realpath(homeDir)
  const policy = selected.has('drive') && archivePolicy(setup.policy, [homeDir, physicalHome])
  const paths = new Map(), projects = [], archives = []
  if (!sandbox && !egress && !policy && !Object.keys(PORTS).some(id => selected.has(id))) return { paths, projects, archives }
  const roots = await projectRoots(homeDir, [...repos, ...(Array.isArray(local.projects) ? local.projects : [])])
  const seen = new Set()
  for (const root of roots) {
    signal.throwIfAborted()
    const name = path.basename(root)
    const id = familyName(name)
    if (!id || id !== name || redactEgressText(name).total || seen.has(id.toLowerCase())) continue
    const relative = path.relative(homeDir,root).split(path.sep).join('/')
    const display = '~/' + relative
    try {
      const info = await entry(root)
      if (!info?.isDirectory() || (await realpath(root)) !== path.resolve(physicalHome,relative)) continue
      const dot = await entry(path.join(root,'.git'))
      if (dot && !dot.isDirectory()) continue
      const origin = sandbox || Object.keys(PORTS).some(k=>selected.has(k))
        ? parseOrigin(dot ? await fileText(path.join(root,'.git','config'), signal) : '') : null
      const domains = new Set()
      const destinations = {}
      if (egress) {
        const files = selected.has('cloudflare') ? ['wrangler.toml','wrangler.json','wrangler.jsonc','CNAME'] : ['CNAME']
        for (const file of files) {
          const owner = file === 'CNAME' ? 'dns' : 'cloudflare'
          const values = parseRoutes(await fileText(path.join(root,file), signal),file)
          if (values.length) destinations[owner] = [...new Set([...(destinations[owner] ?? []), ...values])]
          collectDomains(values,domains)
        }
        const declared = local.egress_domains?.[id]
        if (declared && typeof declared === 'object' && !Array.isArray(declared)) {
          for (const key of ['cloudflare','aws']) {
            if (!selected.has(key)) continue
            const scoped = new Set(destinations[key] ?? [])
            collectDomains(declared[key], scoped)
            if (scoped.size) destinations[key] = [...scoped]
            collectDomains([...scoped],domains)
          }
        } else collectDomains(declared, domains)
      }
      const port = selected.has(origin?.port) ? origin.port : null
      if (sandbox || port || domains.size) {
        projects.push({ project_id:id, code_port:port, domains:[...domains], egress:destinations, ...(sandbox ? {has_remote:origin.has_remote} : {}) })
        paths.set(id, root)
      }
      seen.add(id.toLowerCase())
      if (!policy || !policy.allows(id) || !policy.safe(display) || relative.startsWith('../')) continue
      const files = [], budget = { left: 50000, skipped: 0 }
      for await (const item of regularFiles(root, file => policy.safe(display + '/' + file), signal, budget)) {
        if (item.links === 1) files.push({ path:item.path, bytes:item.bytes, modified_ms:item.modified_ms })
        else budget.skipped++
        if (files.length > manifestLimit) throw new Error('manifest_limit')
      }
      if (files.length) archives.push({ project_id: id, root: display, file_count: files.length,
        bytes: files.reduce((sum, f) => sum + f.bytes, 0),
        files: files.sort((a, b) => b.bytes - a.bytes).slice(0, ARCHIVE_TOP_FILES), skipped: budget.skipped })
    } catch (err) {
      if (signal.aborted) throw err
      if (policy && policy.allows(id)) error = 'archive_incomplete'
    }
  }
  return { paths, projects, archives, error }
}
