// Cross-platform stable host identity resolution.
// Avoids colliding on generic DHCP/mDNS hostnames (e.g. Mac.lan / localhost) across Tailscale devices.
//
// Priority:
//   1. Explicit argument / YUNNA_HOST_ID env
//   2. Persisted non-generic host_id in host.db plugin_kv
//   3. macOS LocalHostName via scutil (darwin only)
//   4. os.hostname()
//   5. Fallback ('local-host')

import { execFileSync } from 'node:child_process'
import os from 'node:os'

export const HOST_IDENTITY_KV_PLUGIN_ID = '_system.host'
export const HOST_IDENTITY_KV_KEY = 'host_id'

export const GENERIC_HOST_IDS = Object.freeze(new Set([
  'mac.lan',
  'mac.local',
  'localhost',
  'localhost.localdomain',
  'local',
  'local-host',
  'yunna-local',
]))

let cachedMacLocalHostName = undefined

function cleanHostId(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed ? trimmed : null
}

export function isGenericHostId(hostId) {
  const cleaned = cleanHostId(hostId)
  if (!cleaned) return true
  return GENERIC_HOST_IDS.has(cleaned.toLowerCase())
}

export function readMacLocalHostName({
  platform = process.platform,
  allowSystemProbe = true,
  useCache = true,
} = {}) {
  if (platform !== 'darwin' || !allowSystemProbe) return null
  if (useCache && cachedMacLocalHostName !== undefined) return cachedMacLocalHostName
  let result = null
  try {
    const out = execFileSync('/usr/sbin/scutil', ['--get', 'LocalHostName'], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const cleaned = cleanHostId(out)
    if (cleaned && !isGenericHostId(cleaned)) result = cleaned
  } catch {
    result = null
  }
  if (useCache) cachedMacLocalHostName = result
  return result
}

export function resolveDefaultHostId({
  explicit = null,
  persisted = null,
  fallback = 'local-host',
  platform = process.platform,
  env = process.env,
  macLocalHostName = undefined,
  allowSystemProbe = true,
} = {}) {
  const fromExplicit = cleanHostId(explicit)
  if (fromExplicit) return fromExplicit

  const fromEnv = cleanHostId(env?.YUNNA_HOST_ID)
  if (fromEnv) return fromEnv

  const fromPersisted = cleanHostId(persisted)
  if (fromPersisted && !isGenericHostId(fromPersisted)) return fromPersisted

  const fromMac = macLocalHostName !== undefined
    ? cleanHostId(macLocalHostName)
    : readMacLocalHostName({ platform, allowSystemProbe })
  if (fromMac && !isGenericHostId(fromMac)) return fromMac

  const fromOs = cleanHostId(os.hostname())
  if (fromOs) return fromOs

  return cleanHostId(fallback) ?? 'local-host'
}
