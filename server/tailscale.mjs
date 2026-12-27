// Cross-platform Tailscale discovery helper (`tailscale status --json`).
// Powers the 3-step zero-cloud pairing wizard between Hub (always-on) and Spoke (laptop).

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const TAILSCALE_CANDIDATES = process.platform === 'darwin'
  ? ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale']
  : ['tailscale', '/usr/bin/tailscale', '/usr/local/bin/tailscale']

function stripTrailingDot(dns) {
  if (typeof dns !== 'string') return null
  const s = dns.trim().replace(/\.$/, '')
  return s || null
}

/**
 * Probe local Tailscale CLI status non-destructively.
 * Never throws; returns structured availability & peer info.
 */
export async function probeTailscaleStatus({
  port = 18900,
  enabled = true,
  execFn = execFileAsync,
  signal = undefined,
} = {}) {
  if (!enabled) {
    return {
      available: false,
      running: false,
      reason: 'probe_disabled',
      self: null,
      peers: [],
      suggested_hub_urls: [],
    }
  }

  let rawOut = null
  let lastError = null
  for (const bin of TAILSCALE_CANDIDATES) {
    if (signal?.aborted) break
    try {
      const { stdout } = await execFn(bin, ['status', '--json'], {
        timeout: 2500, signal,
        maxBuffer: 2 * 1024 * 1024,
      })
      rawOut = stdout
      break
    } catch (err) {
      lastError = err
    }
  }

  if (!rawOut) {
    return {
      available: false,
      running: false,
      reason: lastError?.code === 'ENOENT' ? 'tailscale_not_installed' : 'tailscale_unavailable',
      self: null,
      peers: [],
      suggested_hub_urls: [],
    }
  }

  let parsed
  try {
    parsed = JSON.parse(rawOut)
  } catch {
    return {
      available: true,
      running: false,
      reason: 'invalid_tailscale_json',
      self: null,
      peers: [],
      suggested_hub_urls: [],
    }
  }

  const running = parsed.BackendState === 'Running'
  const selfNode = parsed.Self ?? null
  const selfDns = stripTrailingDot(selfNode?.DNSName)
  const selfIp = Array.isArray(selfNode?.TailscaleIPs) ? selfNode.TailscaleIPs[0] ?? null : null
  const self = selfNode ? {
    host_name: selfNode.HostName ?? null,
    dns_name: selfDns,
    ip: selfIp,
    os: selfNode.OS ?? null,
    online: selfNode.Online !== false,
    suggested_https_url: selfDns ? `https://${selfDns}` : null,
    suggested_http_url: selfDns ? `http://${selfDns}:${port}` : (selfIp ? `http://${selfIp}:${port}` : null),
  } : null

  const peers = []
  const peerMap = parsed.Peer && typeof parsed.Peer === 'object' ? parsed.Peer : {}
  for (const node of Object.values(peerMap)) {
    if (!node || typeof node !== 'object') continue
    const dns = stripTrailingDot(node.DNSName)
    const ip = Array.isArray(node.TailscaleIPs) ? node.TailscaleIPs[0] ?? null : null
    peers.push({
      host_name: node.HostName ?? null,
      dns_name: dns,
      ip,
      os: node.OS ?? null,
      online: Boolean(node.Online),
      suggested_https_url: dns ? `https://${dns}` : null,
      suggested_http_url: dns ? `http://${dns}:${port}` : (ip ? `http://${ip}:${port}` : null),
    })
  }
  peers.sort((a, b) => Number(b.online) - Number(a.online) || String(a.host_name).localeCompare(String(b.host_name)))

  const suggested_hub_urls = peers
    .filter(p => p.online && (p.suggested_https_url || p.suggested_http_url))
    .slice(0, 6)
    .map(p => ({
      host_name: p.host_name,
      https_url: p.suggested_https_url,
      http_url: p.suggested_http_url,
    }))

  return {
    available: true,
    running,
    backend_state: parsed.BackendState ?? null,
    magic_dns_suffix: parsed.MagicDNSSuffix ?? null,
    self,
    peers,
    suggested_hub_urls,
  }
}
