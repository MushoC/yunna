// Cross-platform Yunna home & host.db path resolution (zero runtime dependencies).

import os from 'node:os'
import path from 'node:path'

/**
 * Resolve the Yunna local data directory (`~/.yunna` on macOS/Linux, `%LOCALAPPDATA%\Yunna` on Windows).
 * @param {{ platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, homeDir?: string }} [opts]
 * @returns {string}
 */
export function resolveYunnaHome({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const fromEnv = typeof env?.YUNNA_HOME === 'string' ? env.YUNNA_HOME.trim() : ''
  if (fromEnv) return fromEnv
  if (platform === 'win32') {
    const localAppData = (typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim())
      || path.win32.join(homeDir, 'AppData', 'Local')
    return path.win32.join(localAppData, 'Yunna')
  }
  return path.join(homeDir, '.yunna')
}

/**
 * Resolve host.db path: explicit dbPath > optional YUNNA_HOST_DB env > `<yunnaHome>/host.db`.
 * @param {{
 *   dbPath?: string | null,
 *   yunnaHome?: string | null,
 *   deskHome?: string | null,
 *   platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv,
 *   homeDir?: string,
 *   respectHostDbEnv?: boolean,
 * }} [opts]
 * @returns {string}
 */
export function resolveHostDbPath({
  dbPath = null,
  yunnaHome = null,
  deskHome = null,
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  respectHostDbEnv = false,
} = {}) {
  if (typeof dbPath === 'string' && dbPath.trim()) return dbPath.trim()
  if (respectHostDbEnv) {
    const envDb = typeof env?.YUNNA_HOST_DB === 'string' ? env.YUNNA_HOST_DB.trim() : ''
    if (envDb) return envDb
  }
  const explicitHome = typeof yunnaHome === 'string' && yunnaHome.trim()
    ? yunnaHome.trim()
    : (typeof deskHome === 'string' && deskHome.trim() ? deskHome.trim() : '')
  const base = explicitHome || resolveYunnaHome({ platform, env, homeDir })
  return platform === 'win32'
    ? path.win32.join(base, 'host.db')
    : path.join(base, 'host.db')
}
