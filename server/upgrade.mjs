// Releases are pinned to this package's upstream, independently of observed project remotes.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import pkg from '../package.json' with { type: 'json' }
import { fleetPeers } from './fleet.mjs'
import { boundedProbe, commandPath, runCommand } from './collectors/fleet-probe.mjs'
import { redactEgressJson } from './lib/egress-redact.mjs'

const upstream = pkg.repository.url.replace(/^https:\/\//, '').replace(/\.git$/, '')
const ghEnv = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }
const exec = promisify(execFile)
const stable = /^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/

async function latestRelease() {
  return JSON.parse(await boundedProbe(signal => runCommand('gh', [
    'release', 'view', '--repo', upstream, '--json', 'tagName,isDraft,isPrerelease,assets',
  ], signal, ghEnv)))
}

async function download(tag, file) {
  const task = exec('gh', ['release', 'download', tag, '--repo', upstream, '--pattern', file, '--output', '-'], {
    encoding: 'buffer', env: { ...process.env, ...ghEnv, PATH: commandPath() }, windowsHide: true,
    timeout: 90_000, killSignal: 'SIGKILL', maxBuffer: file.endsWith('.sha256') ? 1024 : 64 * 1024 ** 2,
  })
  task.child.stdin?.end()
  return (await task).stdout
}

function releaseInfo(meta) {
  if (meta?.isDraft || meta?.isPrerelease || typeof meta?.tagName !== 'string' || !stable.test(meta.tagName)) return null
  const version = meta.tagName.slice(1)
  const file = `yunna-${version}.tgz`
  const tar = meta.assets?.find(asset => asset.name === file)
  if (!tar || !meta.assets.some(asset => asset.name === file + '.sha256')) return null
  return { version, tag: meta.tagName, file, digest: tar.digest }
}

export function verifyRelease(bytes, sidecar, file, digest = null) {
  const line = sidecar.toString('utf8').trim()
  const hash = createHash('sha256').update(bytes).digest('hex')
  if (line !== hash && line !== `${hash}  ${file}` && line !== `${hash} *${file}`) return null
  return digest && digest !== 'sha256:' + hash ? null : hash
}

// This function also runs over SSH. Only the verified bytes cross stdin, never credentials or local paths.
async function installPackage(bytes, hash, version) {
  const { createHash } = await import('node:crypto')
  if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error('checksum_mismatch')
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join, dirname } = await import('node:path')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const exec = promisify(execFile)
  const win = process.platform === 'win32'
  const npm = (args, timeout) => exec(win ? process.execPath : 'npm', win
    ? [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args] : args,
  { timeout, killSignal: 'SIGKILL', windowsHide: true })
  const root = (await npm(['root', '-g'], 3000)).stdout.trim()
  try {
    const installed = JSON.parse(await readFile(join(root, 'yunna', 'package.json'), 'utf8')).version
    if (installed.localeCompare(version, 'en', { numeric: true }) >= 0) return 'current'
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
  const stage = await mkdtemp(join(tmpdir(), 'yunna-release-'))
  try {
    const file = join(stage, 'yunna-' + version + '.tgz')
    await writeFile(file, bytes, { mode: 0o600, flag: 'wx' })
    await npm(['install', '--global', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', file], 90_000)
    return 'installed'
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

const sshArgs = host => ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', '-o', 'StrictHostKeyChecking=yes',
  '-o', 'UpdateHostKeys=no', ...(host.os === 'windows' ? ['-p', '22'] : []), host.ssh]

async function onlinePeers(yunnaHome) {
  const hosts = await fleetPeers({ yunnaHome })
  const found = await Promise.allSettled(hosts.map(host => boundedProbe(signal =>
    runCommand('ssh', [...sshArgs(host), 'node --version'], signal))))
  return hosts.filter((_, i) => {
    const result = found[i]
    return result.status === 'fulfilled' && Number(/^v(\d+)/.exec(result.value)?.[1]) >= 24
  })
}

async function pushPackage(peer, bytes, hash, version) {
  const source = `const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    console.log(await (${installPackage.toString()})(Buffer.concat(chunks), '${hash}', '${version}'))`
  const script = Buffer.from(source).toString('base64')
  const child = exec('ssh', [...sshArgs(peer), `node --input-type=module -e "import 'data:text/javascript;base64,${script}'"`],
    { timeout: 120_000, killSignal: 'SIGKILL', windowsHide: true })
  child.child.stdin?.on('error', () => child.child.kill()).end(bytes)
  const result = (await child).stdout.trim()
  if (!['installed', 'current'].includes(result)) throw new Error('push_failed')
  return result
}

export function createUpgrade({
  current = pkg.version, yunnaHome = undefined, now = Date.now, metadata = latestRelease, asset = download,
  install = installPackage, peers = onlinePeers, push = pushPackage,
} = {}) {
  let cached, pending, running = false, installed = null, reason = 'release_unavailable'
  async function discover(fresh = false) {
    if (!fresh && cached && now() - cached.at < 3600_000) return cached.release
    pending ??= metadata().then(meta => {
      reason = 'release_unavailable'
      return releaseInfo(meta)
    }).catch(err => {
      reason = err.code === 'ENOENT' ? 'gh_missing' : /release not found/i.test(err.stderr) ? 'no_release' : 'release_unavailable'
      return null
    })
      .then(release => { cached = { at: now(), release }; return release })
      .finally(() => { pending = null })
    return pending
  }
  function status(release) {
    const latest = release?.version ?? null
    const available = Boolean(latest && latest !== installed && latest.localeCompare(current, 'en', { numeric: true }) > 0)
    return { current, latest, available, code: !latest ? reason : installed === latest ? 'restart' : available ? 'available' : 'current' }
  }
  async function check(fleet = false) {
    const state = status(await discover())
    if (!fleet) return state
    const online = (await peers(yunnaHome)).map(host => host.id)
    return redactEgressJson({ ...state, online }).value
  }
  async function upgrade({ version = undefined, fleet = false } = {}) {
    if (running) return { ok: false, code: 'upgrade_in_progress' }
    running = true
    try {
      const release = await discover(true)
      if (!release) return { ok: false, code: reason }
      if (version !== undefined && version !== release.version) return { ok: false, code: 'release_changed' }
      const state = status(release)
      if (!state.available && (!fleet || release.version !== current && release.version !== installed)) {
        return { ok: true, code: state.code }
      }
      const [sidecar, bytes] = await Promise.all([release.file + '.sha256', release.file].map(file => asset(release.tag, file)))
      const hash = verifyRelease(bytes, sidecar, release.file, release.digest)
      if (!hash) return { ok: false, code: 'checksum_mismatch' }
      if (state.available) {
        await install(bytes, hash, release.version)
        installed = release.version
      }
      const hosts = fleet ? await peers(yunnaHome) : []
      const results = await Promise.allSettled(hosts.map(host => push(host, bytes, hash, release.version)))
      const ok = results.every(result => result.status === 'fulfilled')
      return redactEgressJson({ ok, code: ok ? status(release).code : 'push_failed', version: release.version,
        peers: results.map((r, i) => ({ id: hosts[i].id, code: r.status === 'fulfilled' ? r.value : 'push_failed' })),
      }).value
    } catch {
      return { ok: false, code: 'upgrade_failed' }
    } finally {
      running = false
    }
  }
  return { check, upgrade }
}
