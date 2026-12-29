// Deep scans run only on explicit request. The same fixed commands work over SSH without remote Node.
import path from 'node:path'
import { archivePolicy, familyName, safeArchivePath } from '../lib/archive.mjs'
import { redactEgressText } from '../lib/egress-redact.mjs'
import { folderMirrors, hostCommand, probeInventory, runCommand } from './fleet-probe.mjs'
import { ARCHIVE_TOP_FILES, projectFiles } from './project-files.mjs'

export const STORAGE_TIMEOUT_MS = 30_000
const minCache = 100 * 1024 ** 2
const caches = [
  'Library/Caches', 'Library/Caches/Homebrew', 'Library/Developer', 'Library/Developer/Xcode/DerivedData',
  '.cache', '.ollama', '.ollama/models', '.lmstudio', '.lmstudio/models', '.npm', '.npm/_cacache',
  '.pnpm-store', '.cargo', '.cargo/registry', 'Library/Containers/com.docker.docker', 'OrbStack', '.codex/generated_images',
]
const personal = ['Downloads', 'Movies', 'Desktop', 'Documents', 'Pictures']
// Explicit project roots can also live under a personal folder. Never name a sensitive child there.
const privateChild = p => personal.some(dir => p?.startsWith('~/' + dir + '/')) && !safeArchivePath(p, [])
const clean = p => typeof p === 'string' && /^(?:~\/|\/)[^/]/.test(p) && !/[\x00-\x1f\x7f\\]|(?:^|\/)\.{1,2}(?:\/|$)/.test(p)
  && !redactEgressText(p).total
const dirs = list => Array.isArray(list) ? list.filter(clean).map(p => p.replace(/\/+$/, '')) : []
const kb = s => /^\d+$/.test(s) && Number.isSafeInteger(+s * 1024) ? +s * 1024 : null
const tri = x => x === '1' ? true : x === '0' ? false : null
const mac = String.raw`
export LC_ALL=C PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0
set -o pipefail
[[ "$(uname -s)" == Darwin ]] || { echo unsupported_os; exit 0; }
physical() { [[ -d "$1" && ! -L "$1" && "$(cd -P -- "$1" 2>/dev/null && pwd -P)" == "$1" ]]; }
space() { df -Pk "$1" 2>/dev/null | tail -1; }
`
const SUMMARY = mac + String.raw`
printf 'home\t%s\n' "$HOME"
printf 'device\t%s\n' "$(stat -f %d "$HOME")"
printf 'volume\t%s\n' "$(space "$HOME")"
if snaps=$(tmutil listlocalsnapshots / 2>/dev/null); then
  printf 'snapshots\t%s\n' "$(printf '%s\n' "$snaps" | awk '/^com\.apple\./{n++} END {print n+0}')"
else echo partial; fi
echo done`
const SIZES = mac + String.raw`
for name do
  dir="$HOME/$name"
  [[ "$name" == /* ]] && dir="$name"
  [[ -d "$dir" && ! -L "$dir" ]] || continue
  if physical "$dir" && size=$(du -skx "$dir" 2>/dev/null); then
    printf 'size\t%s\t%s\t%s\n' "${'$'}{size%%[[:space:]]*}" "$name" "$(stat -f %d "$dir")"
  else echo partial; fi
done
echo done`

// Only emit top-level project totals and named build directories, including monorepo packages.
// Git writes no optional index updates, contacts no promisor remote and starts no fsmonitor.
const PROJECTS = mac + String.raw`
git_read() { git --no-optional-locks --no-lazy-fetch -C "$repo" -c core.fsmonitor=false "$@" 2>/dev/null; }
inspect() {
  local repo="$1" dirty='?' ahead='?' stamp='' state count sizes
  [[ -d "$repo" && ! -L "$repo" && ! -f "$repo/.git" ]] || return
  [[ "$repo" != *[[:cntrl:]]* && "$repo" != "$HOME" ]] && physical "$repo" || { echo partial; return; }
  if [[ -d "$repo/.git" && ! -L "$repo/.git" ]]; then
    if state=$(git_read status --porcelain=v1 --untracked-files=normal | wc -l); then
      if (( state )); then dirty=1; else dirty=0; fi
    fi
    stamp=$(git_read log -1 --format=%ct)
    if count=$(git_read rev-list --count HEAD --branches --not --remotes); then
      if (( count )); then ahead=1
      elif git_read rev-parse --verify '@{upstream}' >/dev/null; then
        if count=$(git_read rev-list --count '@{upstream}..HEAD'); then
          if (( count )); then ahead=1; else ahead=0; fi
        fi
      else ahead=0; fi
    fi
    [[ "$dirty$ahead" != *'?'* && -n "$stamp" ]] || echo partial
  fi
  sizes=$(du -kxd 3 "$repo" 2>/dev/null | ROOT="$repo" awk -F '\t' '
    BEGIN { root=ENVIRON["ROOT"] }
    NF!=2 || $1 !~ /^[0-9]+$/ { bad=1; next }
    $2==root { print "project\t"$1"\t"root; next }
    index($2,root"/")==1 {
      p=substr($2,length(root)+2)
      if (p ~ /(^|\/)(node_modules|\.venv|target|\.next)$/ && p !~ /(^|\/)(node_modules|\.venv|target|\.next)\//)
        print "build\t"$1"\t"root"\t"p
    }
    END { if (bad) exit 1 }') || { echo partial; return; }
  printf '%s\n' "$sizes"
  printf 'git\t%s\t%s\t%s\t%s\t%s\n' "$repo" "$stamp" "$dirty" "$ahead" "$(stat -f %d "$repo")"
}
while (( $# )); do
  kind="$1"; dir="$2"; shift 2
  if [[ "$dir" == '~/'* ]]; then dir="$HOME/${'$'}{dir:2}"; fi
  [[ -d "$dir" && ! -L "$dir" ]] || continue
  if [[ "$kind" == repo ]]; then inspect "$dir"
  elif [[ -r "$dir" && -x "$dir" ]]; then for repo in "$dir"/*; do inspect "$repo"; done
  else echo partial; fi
done
echo done`

const WARM = mac + String.raw`
physical "$1" || { echo missing; exit 0; }
printf 'volume\t%s\n' "$(space "$1")"
printf 'devices\t%s\t%s\t%s\t%s\n' "$(stat -f %d "$1")" "$(stat -f %d /)" "$(stat -f %d "$HOME")" "$(stat -f %d /System/Volumes/Data)"
if [[ "$1" == /Volumes/* ]]; then
  part="${'$'}{1#/Volumes/}"
  printf 'internal\t%s\n' "$(diskutil info -plist "/Volumes/${'$'}{part%%/*}" 2>/dev/null | plutil -extract Internal raw -o - - 2>/dev/null)"
fi
echo done`

function volumeOf(raw) {
  const m = /^volume\t\S+\s+(\d+)\s+\d+\s+(\d+)\s+\d+%\s+(.+)$/m.exec(raw)
  if (!m) return null
  const total_bytes = kb(m[1]), free_bytes = kb(m[2])
  if (!total_bytes || free_bytes == null || free_bytes > total_bytes) return null
  // APFS volumes share a container. The "Used" column for / alone omits the Data volume.
  return { total_bytes, free_bytes, used_bytes: total_bytes - free_bytes, mount: m[3] }
}

export function parseWarmVolume(config, raw) {
  const volume = volumeOf(raw)
  const external = /^\/volumes\//i.test(config.path)
  const require_mount = external || config.require_mount === true
  const ids = /^devices\t(\d+)\t(\d+)\t(\d+)\t(\d+)$/m.exec(raw)
  const independent = ids && !ids.slice(2).includes(ids[1])
  const mounted = Boolean(independent && volume && volume.mount !== '/' &&
    (config.path + '/').startsWith(volume.mount + '/') && (!external ||
      (volume.mount === config.path.split('/').slice(0, 3).join('/') && /^internal\tfalse$/m.test(raw))))
  const status = /^missing$/m.test(raw) ? 'missing' : !volume || !/^done$/m.test(raw) ? 'unavailable'
    : require_mount && !mounted ? 'not_mounted' : 'ready'
  return { host: config.host, path: config.path, require_mount, mounted, status,
    total_bytes: volume?.total_bytes ?? null, free_bytes: volume?.free_bytes ?? null }
}

export function parseMacStorage(raw) {
  const home = /^home\t(\/[^\r\n\t]+)$/m.exec(raw)?.[1]
  const volume = volumeOf(raw)
  const device = /^device\t(\d+)$/m.exec(raw)?.[1]
  const snapshots = /^snapshots\t(\d+)$/m.exec(raw)?.[1]
  const items = new Map(), projects = new Map(), builds = new Map()
  const display = s => home && s?.startsWith(home + '/') ? '~' + s.slice(home.length) : s
  let complete = Boolean(home && volume && snapshots != null && /^done$/m.test(raw) && !/^partial$|permission denied|operation not permitted/im.test(raw))
  for (const line of raw.split('\n')) {
    const [tag, a, b, c, d, dev] = line.split('\t')
    if (tag === 'git') {
      const project = projects.get(display(a))
      if (!project) { complete = false; continue }
      project.last_commit_ms = /^\d+$/.test(b) ? Number(b) * 1000 : null
      project.git_dirty = tri(c)
      project.git_unpushed = tri(d)
      if (device && device !== dev) project.other_volume = true
      continue
    }
    if (!['size', 'build', 'project'].includes(tag)) continue
    const bytes = kb(a)
    if (bytes === null || !b) { complete = false; continue }
    if (tag === 'size') {
      const kind = b === '/Applications' ? 'apps' : personal.includes(b) ? 'personal' : caches.includes(b) ? 'dev' : null
      if (!kind || (device && c !== device) || (kind === 'dev' && bytes < minCache)) continue
      const key = b.startsWith('/') ? b : '~/' + b
      items.set(key, { kind, path: key, bytes })
      continue
    }
    const root = display(b)
    if (!clean(root) || privateChild(root)) { complete = false; continue }
    if (tag === 'build') {
      if (/(?:^|\/)(node_modules|\.venv|target|\.next)$/.test(c) && clean(root + '/' + c) && !privateChild(root + '/' + c))
        builds.set(root + '/' + c, { root, path: root + '/' + c, bytes })
    } else {
      projects.set(root, { path: root, project_id: path.posix.basename(root), zone: root.startsWith('~/LocalProjects/') ? 'local' : 'hot',
        bytes, builds: [], last_commit_ms: null, git_dirty: null, git_unpushed: null })
    }
  }
  for (const { root, ...item } of builds.values()) projects.get(root)?.builds.push(item)
  return { home, complete, snapshots: snapshots == null ? null : Number(snapshots),
    volume: volume && { total_bytes: volume.total_bytes, free_bytes: volume.free_bytes, used_bytes: volume.used_bytes },
    items: [...items.values()], projects: [...projects.values()] }
}

// A remote Mac may have neither Node nor Yunna. Enumerate metadata ONLY for opted-in roots.
// Never follow links, cross mounts, or descend into nested repositories. Discard truncated manifests.
const MANIFEST = mac + String.raw`
for name do
  root="$HOME/${'$'}{name:2}"
  physical "$root" && [[ ! -f "$root/.git" ]] && cd -P -- "$root" || { echo partial; continue; }
  printf 'root\t%s\n' "$name"
  find -x . \( -name '*[[:cntrl:]]*' -o -name .git -o -name .cache -o -name .private -o -name .codex -o -name .claude \
    -o -name node_modules -o -name .next -o -name target -o -name .venv -o -name __pycache__ \
    -o \( -type d ! -name . -exec test -e '{}/.git' \; \) \) -prune -o \
    -type f -links 1 -exec stat -f '%l%t%z%t%Fm%t%N' {} + 2>/dev/null || echo partial
done
echo done`

export function parseRemoteArchives(raw, roots, policy) {
  if (!/^done$/m.test(raw) || /^partial$/m.test(raw)) throw new Error('archive_incomplete')
  const archives = []
  let group
  for (const line of raw.split('\n')) {
    const [links, size, modified, name] = line.split('\t')
    if (links === 'root') {
      if (!roots.includes(size) || !policy.safe(size)) throw new Error('invalid_root')
      group = { project_id: path.posix.basename(size), root: size, files: [], skipped: 0, bytes: 0, file_count: 0 }
      if (!policy.allows(group.project_id)) throw new Error('invalid_project')
      archives.push(group)
      continue
    }
    if (!group || !name?.startsWith('./')) continue
    const rel = name.slice(2)
    if (links !== '1' || !/^\d+$/.test(size) || !/^\d+(\.\d+)?$/.test(modified)
      || !policy.safe(rel) || !policy.safe(group.root + '/' + rel)) { group.skipped++; continue }
    if (++group.file_count > 15_000) throw new Error('manifest_limit')
    group.bytes += +size
    group.files.push({ path: rel, bytes: +size, modified_ms: Math.trunc(+modified * 1000) })
  }
  return archives.filter(g => g.file_count).map(g => ({
    ...g, files: g.files.sort((a, b) => b.bytes - a.bytes).slice(0, ARCHIVE_TOP_FILES),
  }))
}

async function driveFiles({ host, homeDir, setup }, data, signal, run) {
  if (!setup.selected.has('drive') || !data.home) return []
  const policy = archivePolicy(setup.policy, [data.home, homeDir])
  if (!policy) return []
  const roots = data.projects.filter(p => p.path.startsWith('~/') && familyName(p.path) === p.project_id &&
    policy.allows(p.project_id) && policy.safe(p.path)).map(p => p.path)
  if (!roots.length) return []
  if (host.local) {
    const files = await projectFiles({ homeDir, setup: { ...setup, selected: new Set(['drive']) }, repos: roots, signal })
    if (files.error) throw new Error(files.error)
    return files.archives.filter(g => roots.includes(g.root))
  }
  return parseRemoteArchives(await hostCommand(host, MANIFEST, roots, signal, run), roots, policy)
}

async function warmVolume(config, hosts, signal, run) {
  if (!config) return null
  if (typeof config.host !== 'string' || !config.host.trim() || !clean(config.path) || !config.path.startsWith('/')
    || /^\/volumes\/*$/i.test(config.path) || (config.require_mount != null && typeof config.require_mount !== 'boolean'))
    return { status: 'invalid_config' }
  const target = hosts.find(h => h.id === config.host)
  const dest = { ...config, path: config.path.replace(/\/+$/, '') }
  if (target?.os !== 'macos' || target.offline) return parseWarmVolume(dest, '')
  const raw = await hostCommand(target, WARM, [dest.path], signal, run).catch(() => '')
  return parseWarmVolume(dest, raw)
}

async function storageMirrors({ homeDir, coordinators = [] }, signal, run) {
  const reads = await Promise.allSettled([
    folderMirrors(signal, run, homeDir, true),
    ...coordinators.map(peer => folderMirrors(signal, run, homeDir, true, peer)),
  ])
  const available = reads.filter(r => r.status === 'fulfilled')
  return available.length ? available.flatMap(r => r.value) : null
}

export async function probeStorage(options, signal, run = runCommand) {
  const { host, hosts, homeDir, setup } = options
  const warnings = new Set()
  // Reserve the end of the overall budget for Drive allowlist filtering and projection.
  const scan = (file, args, abort) => run(file, args, abort, host.local ? { HOME: homeDir } : {}, 22_000)
  async function section(script, args) {
    try {
      const out = await hostCommand(host, script, args, signal, scan)
      return /^done$/m.test(out) ? out : out + '\npartial\n'
    } catch (err) {
      warnings.add(err.killed || signal.aborted ? 'timeout' : 'probe_failed')
      // execFile keeps stdout on a timeout. Only reuse fully emitted lines.
      const text = String(err.stdout ?? '')
      return text.slice(0, text.lastIndexOf('\n') + 1) + 'partial\n'
    }
  }
  const roots = [...new Set(['~/Projects', '~/LocalProjects', ...dirs(host.project_roots)])]
  const repos = [...new Set([...dirs(host.repos), ...(host.local ? dirs(setup.local.projects) : [])])]
    .filter(p => path.posix.basename(p).startsWith('.') || !roots.includes(path.posix.dirname(p)))
  const inputs = [...roots.flatMap(p => ['root', p]), ...repos.flatMap(p => ['repo', p])]
  const agentRoots = ['claude', 'codex'].filter(id => setup.selected.has(id + '_worktrees'))
  const [summary, sizes, personalSizes, projects, disk, mirrors, warm] = await Promise.all([
    section(SUMMARY, []), section(SIZES, caches), section(SIZES, ['/Applications', ...personal]), section(PROJECTS, inputs),
    probeInventory({ ...host, agentRoots, repos }, signal, scan, roots)
      .catch(() => ({ inventory: [], inventory_complete: false })),
    storageMirrors(options, signal, run),
    warmVolume(setup.local.warm_archive, hosts, signal, run),
  ])
  if (/^unsupported_os$/m.test(summary)) return { status: 'unsupported_os' }
  const data = parseMacStorage([summary, sizes, personalSizes, projects].join('\n'))
  if (!data.home && !data.volume) return { status: warnings.has('timeout') ? 'timeout' : 'unreachable' }
  if (!data.complete) warnings.add('partial')
  if (!mirrors) warnings.add('mutagen_unknown')
  if (!disk.inventory_complete) warnings.add('inventory_partial')
  if (warm && warm.status !== 'ready') warnings.add('warm_unavailable')
  if (setup.error) warnings.add('invalid_config')
  const archives = await driveFiles(options, data, signal, run).catch(() => {
    warnings.add('archive_incomplete')
    return []
  })
  const inventory = disk.inventory.filter(i => !privateChild(i.path) && !privateChild(i.repo))
  return { ...data, warnings: [...warnings], inventory, archives, mirrors, warm }
}
