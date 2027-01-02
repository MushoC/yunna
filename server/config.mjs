// Local configuration persistence for Yunna (~/.yunna/config.json).
// Never touches user API keys or workspace files.
// On corrupt JSON: backs up the broken file as `config.json.corrupt.<ts>` and surfaces a warning
// instead of silently overwriting user sync tokens.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { UI_ASSET_PACKS } from './contracts/api-contract.mjs'
import { writeFileAtomicAsync, writeJsonAtomic } from './lib/fs-atomic.mjs'

export const CONFIG_FILENAME = 'config.json'

/** @type {Map<string, { config: ReturnType<typeof defaultConfig>, warning: { code: string, backup_path: string | null, message: string } | null }>} */
const configCache = new Map()

export function defaultConfig() {
  return {
    schema_version: 1,
    onboarding_completed: false,
    enabled_providers: {},
    custom_nodes: [],
    enabled_collectors: null, // null = auto-enable all detected collectors on startup
    sync: {
      role: 'standalone', // 'standalone' | 'hub' | 'spoke'
      hub_url: null,
      token: null,
      interval_ms: 30_000,
    },
    api_proxy: {
      enabled: false, // strictly opt-in, skipped by default
    },
    retention: {
      mode: 'ledger_only', // 'ledger_only' (2B, Owner default) | 'cold_archive' (2A)
      hot_days: 30,
    },
    ui: {
      safety_line_pct: 80,
      allow_apple_swap: true,
      apple_swap_max_gb: 8,
      asset_pack: 'braun',
    },
  }
}

function normalizeUi(rawUi, fallback) {
  const src = rawUi && typeof rawUi === 'object' ? rawUi : {}
  const pct = Number(src.safety_line_pct)
  const swapMax = Number(src.apple_swap_max_gb)
  return {
    safety_line_pct: Number.isFinite(pct) ? Math.min(95, Math.max(60, Math.trunc(pct))) : fallback.safety_line_pct,
    allow_apple_swap: typeof src.allow_apple_swap === 'boolean' ? src.allow_apple_swap : fallback.allow_apple_swap,
    apple_swap_max_gb: Number.isFinite(swapMax) ? Math.min(64, Math.max(1, Math.trunc(swapMax))) : fallback.apple_swap_max_gb,
    asset_pack: UI_ASSET_PACKS.includes(src.asset_pack) ? src.asset_pack : fallback.asset_pack,
  }
}

export function configPath(yunnaHome) {
  return path.join(yunnaHome, CONFIG_FILENAME)
}

function mergeWithDefaults(raw) {
  const base = defaultConfig()
  return {
    ...base,
    ...raw,
    sync: {
      ...base.sync,
      ...(raw?.sync && typeof raw.sync === 'object' ? raw.sync : {}),
    },
    api_proxy: {
      ...base.api_proxy,
      ...(raw?.api_proxy && typeof raw.api_proxy === 'object' ? raw.api_proxy : {}),
    },
    retention: {
      mode: raw?.retention?.mode === 'cold_archive' ? 'cold_archive' : 'ledger_only',
      hot_days: Number.isFinite(Number(raw?.retention?.hot_days))
        ? Math.min(3650, Math.max(7, Math.trunc(Number(raw.retention.hot_days))))
        : base.retention.hot_days,
    },
    ui: normalizeUi(raw?.ui, base.ui),
  }
}

function backupCorruptConfig(file, err, nowMs = Date.now()) {
  const backupPath = `${file}.corrupt.${Math.trunc(nowMs)}`
  let backedUpTo = null
  try {
    fs.renameSync(file, backupPath)
    backedUpTo = backupPath
  } catch (renameErr) {
    console.warn(`[yunna-config] failed to back up corrupt config ${file}: ${renameErr instanceof Error ? renameErr.message : String(renameErr)}`)
  }
  const detail = err instanceof Error ? err.message : String(err)
  const warning = {
    code: 'YUNNA_CONFIG_CORRUPT',
    backup_path: backedUpTo,
    message: backedUpTo
      ? `Corrupt config.json was backed up to ${backupPath} and reset to defaults (${detail})`
      : `Corrupt config.json could not be parsed (${detail}); using defaults`,
  }
  console.warn(`[yunna-config] ${warning.message}`)
  return warning
}

export function clearConfigCache(yunnaHome = null) {
  if (yunnaHome) configCache.delete(path.resolve(yunnaHome))
  else configCache.clear()
}

export function getConfigWarning(yunnaHome, { publicOnly = false } = {}) {
  const cached = configCache.get(path.resolve(yunnaHome))
  const warning = cached?.warning ?? null
  if (!warning) return null
  if (publicOnly) {
    return {
      code: warning.code,
      backup_file: warning.backup_path ? path.basename(warning.backup_path) : null,
      message: warning.backup_path
        ? `Corrupt config.json was backed up to ${path.basename(warning.backup_path)} and reset to defaults`
        : 'Corrupt config.json could not be parsed; using defaults',
    }
  }
  return warning
}

/**
 * Read config from disk (or memory cache when `cached: true`).
 * If `config.json` is corrupt JSON, backs it up as `config.json.corrupt.<ts>`, records a warning,
 * and falls back to defaults so a headless Hub can still boot without destroying evidence.
 */
export function readConfig(yunnaHome, { cached = false, now = () => Date.now() } = {}) {
  const key = path.resolve(yunnaHome)
  if (cached && configCache.has(key)) {
    return configCache.get(key).config
  }
  const file = configPath(yunnaHome)
  const base = defaultConfig()
  if (!fs.existsSync(file)) {
    configCache.set(key, { config: base, warning: configCache.get(key)?.warning ?? null })
    return base
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      const warning = backupCorruptConfig(file, new Error('root JSON value must be an object'), now())
      configCache.set(key, { config: base, warning })
      return base
    }
    const merged = mergeWithDefaults(raw)
    configCache.set(key, { config: merged, warning: configCache.get(key)?.warning ?? null })
    return merged
  } catch (err) {
    const warning = backupCorruptConfig(file, err, now())
    configCache.set(key, { config: base, warning })
    return base
  }
}

export function writeConfig(yunnaHome, next, { preserveWarning = false } = {}) {
  fs.mkdirSync(yunnaHome, { recursive: true, mode: 0o700 })
  const merged = mergeWithDefaults(next)
  writeJsonAtomic(configPath(yunnaHome), merged, { mkdir: true })
  const key = path.resolve(yunnaHome)
  const prevWarning = preserveWarning ? (configCache.get(key)?.warning ?? null) : null
  configCache.set(key, { config: merged, warning: prevWarning })
  return merged
}

// A running server may have an older cached copy than the owner's hand-edited archive policy.
export async function readSettings(yunnaHome) {
  try {
    const raw = JSON.parse(await fs.promises.readFile(configPath(yunnaHome), 'utf8'))
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return mergeWithDefaults(raw)
  } catch (err) {
    if (err.code === 'ENOENT') return defaultConfig()
    if (!(err instanceof SyntaxError)) throw err
  }
  throw Object.assign(new Error('Invalid local configuration'), { status: 409 })
}

export async function saveSettings(yunnaHome, next) {
  const config = mergeWithDefaults(next)
  await writeFileAtomicAsync(configPath(yunnaHome), JSON.stringify(config, null, 2) + '\n')
  configCache.set(path.resolve(yunnaHome), { config, warning: null })
  return config
}

export function ensureSyncToken(yunnaHome, { preserveWarning = false } = {}) {
  const cfg = readConfig(yunnaHome)
  if (cfg.sync.token && typeof cfg.sync.token === 'string' && cfg.sync.token.length >= 16) {
    return cfg.sync.token
  }
  const token = crypto.randomBytes(24).toString('hex')
  cfg.sync.token = token
  writeConfig(yunnaHome, cfg, { preserveWarning })
  return token
}

export function sanitizeConfigForClient(cfg) {
  return {
    schema_version: cfg.schema_version,
    onboarding_completed: Boolean(cfg.onboarding_completed),
    enabled_collectors: cfg.enabled_collectors,
    enabled_providers: cfg.enabled_providers,
    sync: {
      role: cfg.sync?.role || 'standalone',
      hub_url: cfg.sync?.hub_url || null,
      has_token: Boolean(cfg.sync?.token),
      token_preview: null,
      interval_ms: cfg.sync?.interval_ms ?? 30_000,
    },
    api_proxy: {
      enabled: Boolean(cfg.api_proxy?.enabled),
    },
    retention: {
      mode: cfg.retention?.mode === 'cold_archive' ? 'cold_archive' : 'ledger_only',
      hot_days: Number.isFinite(Number(cfg.retention?.hot_days))
        ? Math.min(3650, Math.max(7, Math.trunc(Number(cfg.retention.hot_days))))
        : 30,
    },
    ui: normalizeUi(cfg.ui, defaultConfig().ui),
  }
}
