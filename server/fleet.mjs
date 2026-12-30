// Compose the collectors and pure projection once per HTTP server or long-lived stdio client.
import { readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { projectFiles, assetState } from './collectors/project-files.mjs'
import { serviceNodes } from './collectors/cloud-nodes.mjs'
import { sandboxes } from './collectors/cloud-sandboxes.mjs'
import { archivePolicy, archivePrompt, familyName } from './lib/archive.mjs'
import { inspectCloudAccess } from './collectors/cloud-access.mjs'
import { providerSetup } from './collectors/providers.mjs'
import { readCloudQuota } from './collectors/cloud-quota.mjs'
import { boundedProbe, folderMirrors, probeDevice, PROBE_TIMEOUT_MS, runCommand } from './collectors/fleet-probe.mjs'
import { redactEgressJson } from './lib/egress-redact.mjs'
import { resolveYunnaHome } from './lib/paths.mjs'
import { cleanupPrompt, cloudJobs, fleetLayers, projectDevice, projectServices, recommendCompute } from './projections/fleet.mjs'
import { probeStorage, STORAGE_TIMEOUT_MS } from './collectors/storage-probe.mjs'
import { emptyAudit, projectStorage, storagePrompt } from './projections/storage-audit.mjs'
import { probeTailscaleStatus } from './tailscale.mjs'

const TTL_MS = 30_000
// Folder sizes, quotas, projects and services change slowly and take ten times the CPU of a look at the load
const SLOW_TTL_MS = 600_000
const lower = s => String(s ?? '').toLowerCase()
const osType = s => /^(darwin|macos|mac)$/i.test(s) ? 'macos' : /^(windows|win32|win11)$/i.test(s) ? 'windows' : null

async function readHosts(home) {
  try {
    const config = JSON.parse(await readFile(path.join(home, 'fleet.json'), 'utf8'))
    if (!Array.isArray(config?.hosts)) throw new Error('invalid_hosts')
    return { hosts: config.hosts, config_error: null }
  } catch (err) {
    return { hosts: [], config_error: err.code === 'ENOENT' ? null : 'invalid_fleet_config' }
  }
}

// Match a literal OpenSSH alias by the peer's address. OpenSSH itself resolves user, keys, etc.
async function sshAliases(homeDir) {
  const aliases = new Map()
  try {
    const text = await readFile(path.join(homeDir, '.ssh', 'config'), 'utf8')
    for (const block of text.split(/^\s*Host\s+/im).slice(1)) {
      const alias = block.split(/\s+/)[0]
      const host = /^\s*HostName\s+([^\s#]+)/im.exec(block)?.[1]
      const port = /^\s*Port\s+(\d+)/im.exec(block)?.[1]
      if (host && /^[\w.-]+$/.test(alias) && (!port || port === '22')) aliases.set(lower(host), alias)
    }
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'EACCES') throw err
  }
  return aliases
}

export function fleetTopology({ hosts, tailscale, aliases, hostId, platform }) {
  const map = new Map()
  const selfName = tailscale?.self?.host_name
  const localOs = osType(platform)
  if (localOs) {
    const id = hostId || selfName || os.hostname()
    map.set(lower(id), { id, local: true, os: localOs })
  }
  for (const peer of tailscale?.peers ?? []) {
    const os = osType(peer.os)
    const id = peer.host_name
    if (!os || !id || map.has(lower(id))) continue
    const ssh = aliases.get(lower(peer.dns_name)) || aliases.get(lower(peer.ip)) || id
    map.set(lower(id), { id, os, local: false, ssh, offline: peer.online === false })
  }
  for (const entry of hosts) {
    if (!entry || typeof entry.id !== 'string' || !entry.id.trim()) continue
    const key = lower(entry.host_name || entry.id)
    const existing = map.get(key)
    const local = Boolean(entry.local || existing?.local || key === lower(selfName))
    const os = osType(entry.os) || existing?.os || (local ? localOs : null)
    if (!os) continue
    if (local) {
      for (const [k, h] of map) if (h.local) map.delete(k)
    }
    map.delete(key)
    map.set(lower(entry.id), {
      ...existing, ...entry, local, os, ssh: entry.ssh || existing?.ssh || entry.host_name || entry.id,
      offline: !local && !entry.ssh && existing?.offline === true,
    })
  }
  return [...map.values()]
}

// Share discovery with the explicit CLI push, without running inventory or any provider probes.
export async function fleetPeers({ yunnaHome = resolveYunnaHome(), homeDir = os.homedir(), probeTailscale = probeTailscaleStatus } = {}) {
  const [cfg, aliases, tailscale] = await Promise.all([
    readHosts(yunnaHome), sshAliases(homeDir),
    boundedProbe(signal => probeTailscale({ signal })).catch(() => ({ peers: [] })),
  ])
  const offline = new Set(tailscale.peers.filter(peer => peer.online === false).map(peer => lower(peer.host_name)))
  return fleetTopology({ hosts: cfg.hosts, tailscale, aliases, hostId: null, platform: process.platform })
    .filter(host => !host.local && !host.offline && !offline.has(lower(host.host_name || host.id)) &&
      typeof host.ssh === 'string' && /^[\w][\w.@-]*$/.test(host.ssh))
}

function deviceData(host, result, mirrors) {
  const online = result.status === 'fulfilled'
  const metrics = online ? result.value : {
    ram_total_gb: null, ram_free_gb: null, memory_free_pct: null, swap_used_gb: null,
    gpu: null, locked: null, disks: [], models: [], processes: [], inventory: [], inventory_complete: false,
    chip: null, cpu_cores: null, gpu_cores: null,
  }
  const timedOut = !online && (result.reason?.message === 'probe_timeout' || result.reason?.killed)
  const reason = online ? null : host.offline ? 'offline' : timedOut && !host.local ? 'ssh_timeout'
    : timedOut ? 'probe_timeout' : 'probe_failed'
  const role = host.role || metrics.role || (host.os === 'windows' ? 'windows' : 'mac')
  return {
    ...metrics, id: host.id, label: host.label || host.id, role, os: host.os, local: host.local, online, reason,
    // A bare alias is safe to show. A user@host target stays in the local configuration
    ssh: !host.local && /^[\w-]+$/.test(host.ssh) ? host.ssh : null,
    mirrors: host.local ? [] : mirrors.filter(m => m.ssh === host.ssh).map(({ ssh, ...m }) => m),
  }
}

export function createFleet({
  yunnaHome = resolveYunnaHome(), homeDir = os.homedir(), hostId = null, platform = process.platform,
  now = Date.now, probeTailscale = probeTailscaleStatus, probeHost = probeDevice, run = runCommand,
  activity = undefined, timeout = PROBE_TIMEOUT_MS, probeAccess = inspectCloudAccess,
} = {}) {
  let cached
  let pending
  const projectPaths = new WeakMap()
  let settingsStamp
  const roles = new Map() // 机型不会变：每台机器每个进程只探测一次（system_profiler 很贵）
  let slow = null
  async function sample({ refresh, postflight, all }) {
    const observed = now()
    const known = !all && slow && observed - slow.ms < SLOW_TTL_MS ? slow : null
    const sizes = known?.sizes ?? new Map()
    const [cfg, aliases, setup, ts] = await Promise.all([
      readHosts(yunnaHome), sshAliases(homeDir), providerSetup({ homeDir, yunnaHome }),
      boundedProbe(signal => probeTailscale({ signal }), timeout).catch(err => ({ running: false, reason: err?.message === 'probe_timeout' ? 'probe_timeout' : 'discovery_failed' })),
    ])
    const hosts = fleetTopology({ hosts: cfg.hosts, tailscale: ts, aliases, hostId, platform })
    const pools = ['colab', 'flow'].filter(id => setup.selected.has(id))
    const hasColab = pools.includes('colab')
    const slowPools = pools.filter(id => id !== 'colab')
    const rebuildSlow = !known || postflight === 'flow'
    const agentRoots = ['claude', 'codex'].filter(id => setup.selected.has(id + '_worktrees'))
    const options = { setup, homeDir, yunnaHome, now:observed, run, timeout }
    const repos = hosts.filter(h => h.local && Array.isArray(h.repos)).flatMap(h=>h.repos)
    const [results, recent, [links], colabQuota, [flowQuota, access, files, extra, boxes]] = await Promise.all([
      Promise.allSettled(hosts.map(host => host.offline
        ? Promise.reject(new Error('offline'))
        : boundedProbe(signal => probeHost({ ...host, agentRoots, role: host.role || roles.get(host.id), sizes: sizes.get(host.id) }, signal, run), host.local ? timeout : 2 * timeout))),
      activity?.(observed, setup.selected) ?? { sessions: [], tasks: [] },
      Promise.allSettled(hosts.some(h => !h.local && h.ssh) ? [boundedProbe(signal => folderMirrors(signal, run, homeDir), timeout)] : []),
      hasColab
        ? readCloudQuota({ yunnaHome, now: observed, refresh, postflight: postflight === 'colab' ? 'colab' : null, run, timeout, only: 'colab' })
        : { pools: [], cache_error: null },
      !rebuildSlow ? known.rest : Promise.all([
        slowPools.length ? readCloudQuota({ yunnaHome, now: observed, refresh, postflight: postflight === 'flow' ? 'flow' : null, run, timeout, enabled: slowPools })
          : { pools: [], cache_error: null },
        pools.length ? probeAccess({ homeDir, run, pools }) : null,
        boundedProbe(signal => projectFiles({ homeDir, setup, repos, signal }), Math.min(timeout,3000))
          .catch(err=>({ projects:[], archives:[], paths:new Map(), error:err.message==='probe_timeout'?'project_timeout':'project_scan_failed' })),
        serviceNodes(options), sandboxes(options),
      ]),
    ])
    const mirrors = links?.status === 'fulfilled' ? links.value : []
    results.forEach((r, i) => {
      if (r.status !== 'fulfilled') return
      if (!hosts[i].role && r.value.role && r.value.role !== 'mac') roles.set(hosts[i].id, r.value.role)
      if (r.value.inventory_complete) sizes.set(hosts[i].id, { inventory: r.value.inventory, inventory_complete: true })
    })
    const cachedFlowQuota = {
      ...flowQuota,
      pools: flowQuota.pools.map(p => ({ ...p, postflight_confirmed: false })),
    }
    // A slow part that timed out gets another try next time; Colab probes on the fast TTL independently.
    const late = [...flowQuota.pools.map(p => p.reason), 'error' in files ? files.error : null].some(reason => reason?.endsWith('_timeout'))
    slow = late ? null : !rebuildSlow ? known : { ms: observed, sizes, rest: [cachedFlowQuota, access, files, extra, boxes] }
    const devices = hosts.map((host, i) => projectDevice(deviceData(host, results[i], mirrors), recent, observed,
      [host.host_name, ...(host.local ? [hostId, ts?.self?.host_name] : [])].filter(Boolean)))
    const poolById = new Map([
      ...colabQuota.pools.map(p => [p.id, p]),
      ...flowQuota.pools.map(p => [p.id, p]),
    ])
    const mergedPools = pools.map(id => poolById.get(id)).filter(Boolean).map(rawPool => {
      const colab = rawPool.id === 'colab'
      const mode = rawPool.binding.mode
      const status = mode === 'unbound' || mode === 'invalid' ? mode
        : !access?.cli[colab ? 'colab' : 'gflow'] ? 'cli_missing'
        : colab && mode === 'profile' && access?.colab_profile_supported === false ? 'unsupported'
        : rawPool.online ? 'ready' : 'unverified'
      return {
        ...rawPool,
        binding: { ...rawPool.binding, status },
        jobs: cloudJobs(rawPool.id, recent, observed),
      }
    })
    const cache_error = colabQuota.cache_error ?? flowQuota.cache_error ?? null
    const services = projectServices([...boxes,...extra], files.projects, recent, observed)
    const snapshot = {
      services, projects:files.projects, layers:fleetLayers(devices,mergedPools,services),
      archive_candidates:files.archives, project_error:'error' in files ? files.error : null,
      observed_ms: observed, devices, pools: mergedPools, cache_error, access, config_error: cfg.config_error ?? setup.error, discovery: Boolean(ts?.running),
      reclaim_bytes: devices.reduce((sum, d) => sum + d.reclaim_bytes, 0),
      inventory_complete: devices.every(d => d.inventory_complete),
    }
    const safe = redactEgressJson(snapshot).value
    const pathMeta = { paths: files.paths, policy: archivePolicy(setup.policy, [homeDir]), remote: setup.local.drive?.remote }
    projectPaths.set(safe, pathMeta)
    const shared = postflight == null
      ? safe
      : { ...safe, pools: safe.pools.map(p => ({ ...p, postflight_confirmed: false })) }
    if (shared !== safe) projectPaths.set(shared, pathMeta)
    return { safe, shared }
  }

  // Age is checked on demand; no refresh timers. Postflights cannot reuse a pending preflight.
  async function status({ refresh = false, postflight = null } = {}) {
    const stamp = (await Promise.all(['config.json', 'providers.json', 'fleet.json'].map(async file => {
      const meta = await stat(path.join(yunnaHome, file), { throwIfNoEntry: false })
      return meta && [meta.ino, meta.size, meta.mtimeMs].join(':')
    }))).join('|')
    const forced = refresh || postflight != null
    if (pending) {
      const result = await pending
      if (!forced && stamp === settingsStamp) return result.shared
      return status({ refresh, postflight })
    }
    if (!forced && stamp === settingsStamp && cached && now() >= cached.observed_ms && now() - cached.observed_ms < TTL_MS) return cached
    pending = sample({ refresh, postflight, all: refresh || stamp !== settingsStamp })
    settingsStamp = stamp
    try {
      const result = await pending
      cached = result.shared
      return postflight != null ? result.safe : result.shared
    } finally {
      pending = null
    }
  }
  return async function fleet({ project_id = null, board = false, lang = 'zh', ...options } = {}) {
    const snapshot = await status(options)
    const name = familyName(project_id)
    const { paths, policy, remote } = projectPaths.get(snapshot)
    const root = paths.get(name)
    const check = root && snapshot.projects.some(p=>p.project_id === name && p.has_remote)
    const prompt = board ? archivePrompt(snapshot.archive_candidates, policy, remote, lang) : null
    if (!check && !prompt) return snapshot
    const state = check ? await boundedProbe(signal => assetState(root,signal,run), Math.min(3000,timeout))
      .catch(err=>err.message === 'probe_timeout' ? 'timeout' : 'unknown') : null
    return { ...snapshot, archive_prompt:prompt,
      projects: check ? snapshot.projects.map(p=>p.project_id===name?{...p,asset_state:state}:p) : snapshot.projects,
    }
  }
}

export function fleetForBoard(snapshot, args, mount = undefined) {
  const lang = args?.lang === 'en' ? 'en' : 'zh'
  return redactEgressJson({
    services:[], projects:[], archive_candidates:[], archive_prompt:null,
    ...snapshot,
    layers: snapshot.layers ?? fleetLayers(snapshot.devices, snapshot.pools, snapshot.services ?? []),
    mount,
    recommendation: recommendCompute(snapshot, args),
    cleanup_prompt: cleanupPrompt(snapshot.devices, snapshot.observed_ms, lang),
    devices: snapshot.devices.map(device => ({
      ...device, cleanup_prompt: cleanupPrompt([device], snapshot.observed_ms, lang),
    })),
  }).value
}

// Deep storage is deliberately independent of the fleet TTL, polling and in-flight health checks.
// Only IDs from a known snapshot are accepted. Private file manifests never round-trip via the UI.
export function createStorageAudit({
  yunnaHome = resolveYunnaHome(), homeDir = os.homedir(), hostId = os.hostname(), platform = process.platform,
  now = Date.now, probeTailscale = probeTailscaleStatus, probe = probeStorage,
  activity = () => [], timeout = STORAGE_TIMEOUT_MS,
} = {}) {
  const cache = new Map(), pending = new Map()
  let localId = hostId
  const inFlight = id => pending.get(id) ?? (id === localId && pending.get(hostId))
  const signature = (cfg, setup) => JSON.stringify([cfg, setup.policy, setup.local.warm_archive,
    setup.local.drive?.remote, setup.local.projects, [...setup.selected], setup.error])

  async function scan(id, signal) {
    const [cfg, aliases, setup, ts] = await Promise.all([
      readHosts(yunnaHome), sshAliases(homeDir), providerSetup({ homeDir, yunnaHome }),
      boundedProbe(abort => probeTailscale({ signal: AbortSignal.any([signal, abort]) })).catch(() => ({ peers: [] })),
    ])
    const hosts = fleetTopology({ hosts: cfg.hosts, tailscale: ts, aliases, hostId, platform })
    const host = hosts.find(h => h.id === id) ?? (id === hostId && hosts.find(h => h.local))
    if (!host) {
      const peer = [...cfg.hosts, ...(ts.peers ?? [])].find(h => h?.id === id || h?.host_name === id)
      return { audit: emptyAudit(id, id === hostId || peer?.os ? 'unsupported_os' : 'unreachable', now()) }
    }
    if (host.os !== 'macos' || host.offline) {
      return { audit: emptyAudit(id, host.os !== 'macos' ? 'unsupported_os' : 'unreachable', now()) }
    }
    signal.throwIfAborted()
    if (host.local) {
      localId = host.id
      host.aliases = [hostId, ts.self?.host_name]
    }
    // A Mac without a local daemon may be the SSH endpoint of a peer's sync session.
    // Never fan out local audits to unrelated machines discovered by Tailscale.
    const coordinators = host.local ? hosts.filter(h => !h.local && h.os === 'macos' && !h.offline &&
      cfg.hosts.some(entry => entry?.id === h.id && entry.ssh)) : [host]
    const data = await probe({ host, hosts, homeDir, setup, coordinators }, signal)
    signal.throwIfAborted()
    if (!('home' in data)) return { audit: emptyAudit(host.id, data.status, now()) }
    const policy = setup.selected.has('drive') && archivePolicy(setup.policy, [data.home, homeDir].filter(Boolean))
    const remote = setup.local.drive?.remote
    const audit = projectStorage({ host, now: now(), data, sessions: activity(), policy, remote })
    return { audit, policy, remote, archives: data.archives, signature: signature(cfg, setup) }
  }

  async function audit(id, refresh = false) {
    const key = id === hostId ? localId : id
    if (!refresh) return cache.get(key)?.audit ?? emptyAudit(key)
    if (inFlight(key)) return inFlight(key)
    const request = boundedProbe(signal => scan(id, signal), timeout).catch(err => {
      if (err.message !== 'probe_timeout') throw err
      return { audit: emptyAudit(key, 'timeout', now()) }
    }).then(result => {
      cache.set(result.audit.host, result)
      return result.audit
    }).finally(() => pending.delete(key))
    pending.set(key, request)
    return request
  }

  async function prompt({ host, observed_ms, selected, lang = 'zh' }) {
    const saved = cache.get(host)
    if (!saved || saved.audit.status !== 'ready' || saved.audit.observed_ms !== observed_ms || inFlight(host))
      return { error: 'stale_snapshot' }
    const [cfg, setup] = await Promise.all([readHosts(yunnaHome), providerSetup({ homeDir, yunnaHome })])
    if (signature(cfg, setup) !== saved.signature || cache.get(host) !== saved || inFlight(host))
      return { error: 'stale_snapshot' }
    return storagePrompt(saved.audit, selected, saved, activity, lang === 'en' ? 'en' : 'zh')
  }
  return { audit, prompt }
}
