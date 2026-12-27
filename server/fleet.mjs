// Compose the collectors and pure projection once per HTTP server or long-lived stdio client.
import { readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { inspectCloudAccess } from './collectors/cloud-access.mjs'
import { providerSetup } from './collectors/providers.mjs'
import { readCloudQuota } from './collectors/cloud-quota.mjs'
import { boundedProbe, probeDevice, PROBE_TIMEOUT_MS, runCommand } from './collectors/fleet-probe.mjs'
import { redactEgressJson } from './lib/egress-redact.mjs'
import { resolveYunnaHome } from './lib/paths.mjs'
import { cleanupPrompt, projectDevice, recommendCompute } from './projections/fleet.mjs'
import { probeTailscaleStatus } from './tailscale.mjs'

const TTL_MS = 30_000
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

function deviceData(host, result) {
  const online = result.status === 'fulfilled'
  const metrics = online ? result.value : {
    ram_total_gb: null, ram_free_gb: null, memory_free_pct: null, swap_used_gb: null,
    gpu: null, locked: null, disks: [], models: [], processes: [], inventory: [], inventory_complete: false,
  }
  const timedOut = !online && (result.reason?.message === 'probe_timeout' || result.reason?.killed)
  const reason = online ? null : host.offline ? 'offline' : timedOut && !host.local ? 'ssh_timeout'
    : timedOut ? 'probe_timeout' : 'probe_failed'
  const role = host.role || metrics.role || (host.os === 'windows' ? 'windows' : 'mac')
  return { ...metrics, id: host.id, label: host.label || host.id, role, os: host.os, local: host.local, online, reason }
}

export function createFleet({
  yunnaHome = resolveYunnaHome(), homeDir = os.homedir(), hostId = null, platform = process.platform,
  now = Date.now, probeTailscale = probeTailscaleStatus, probeHost = probeDevice, run = runCommand,
  activity = undefined, timeout = PROBE_TIMEOUT_MS, probeAccess = inspectCloudAccess,
} = {}) {
  let cached
  let pending
  let settingsStamp
  async function sample({ refresh, postflight }) {
    const observed = now()
    const [cfg, aliases, setup, ts] = await Promise.all([
      readHosts(yunnaHome), sshAliases(homeDir), providerSetup({ homeDir, yunnaHome }),
      boundedProbe(signal => probeTailscale({ signal }), timeout).catch(err => ({ running: false, reason: err?.message === 'probe_timeout' ? 'probe_timeout' : 'discovery_failed' })),
    ])
    const hosts = fleetTopology({ hosts: cfg.hosts, tailscale: ts, aliases, hostId, platform })
    const pools = ['colab', 'flow'].filter(id => setup.selected.has(id))
    const agentRoots = ['claude', 'codex'].filter(id => setup.selected.has(id + '_worktrees'))
    const [results, quota, recent, access] = await Promise.all([
      Promise.allSettled(hosts.map(host => host.offline
        ? Promise.reject(new Error('offline'))
        : boundedProbe(signal => probeHost({ ...host, agentRoots }, signal, run), timeout))),
      pools.length ? readCloudQuota({ yunnaHome, now: observed, refresh, postflight, run, timeout, enabled: pools })
        : { pools: [], cache_error: null },
      activity?.(observed) ?? { sessions: [], tasks: [] },
      pools.length ? probeAccess({ homeDir, run, pools }) : null,
    ])
    const devices = hosts.map((host, i) => projectDevice(deviceData(host, results[i]), recent, observed,
      [host.host_name, ...(host.local ? [hostId, ts?.self?.host_name] : [])].filter(Boolean)))
    for (const pool of quota.pools) {
      const colab = pool.id === 'colab'
      const mode = pool.binding.mode
      pool.binding.status = mode === 'unbound' || mode === 'invalid' ? mode
        : !access.cli[colab ? 'colab' : 'gflow'] ? 'cli_missing'
        : colab && mode === 'profile' && access.colab_profile_supported === false ? 'unsupported'
        : pool.online ? 'ready' : 'unverified'
    }
    const snapshot = {
      observed_ms: observed, devices, ...quota, access, config_error: cfg.config_error ?? setup.error, discovery: Boolean(ts?.running),
      reclaim_bytes: devices.reduce((sum, d) => sum + d.reclaim_bytes, 0),
      inventory_complete: devices.every(d => d.inventory_complete),
    }
    return redactEgressJson(snapshot).value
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
      if (!forced && stamp === settingsStamp) return result
      return status({ refresh, postflight })
    }
    if (!forced && stamp === settingsStamp && cached && now() >= cached.observed_ms && now() - cached.observed_ms < TTL_MS) return cached
    settingsStamp = stamp
    pending = sample({ refresh, postflight })
    try {
      cached = await pending
      return cached
    } finally {
      pending = null
    }
  }
  return status
}

export function fleetForBoard(snapshot, args, mount = undefined) {
  return redactEgressJson({
    ...snapshot, mount,
    recommendation: recommendCompute(snapshot, args),
    cleanup_prompt: cleanupPrompt(snapshot.devices, snapshot.observed_ms),
    devices: snapshot.devices.map(device => ({
      ...device, cleanup_prompt: cleanupPrompt([device], snapshot.observed_ms),
    })),
  }).value
}
