// Yunna runtime orchestrator: HostDb + CollectorRegistry + PricingService + SyncLoop + HTTP/SSE Server.
// Zero external runtime npm dependencies (pure Node.js >= 24 + node:sqlite).

import fs from 'node:fs'
import os from 'node:os'
import { ensureSyncToken, readConfig, writeConfig } from './config.mjs'
import { createBuiltinCollectors, createCollectorRegistry, startCollectorManager } from './collectors/registry.mjs'
import { openHostDb } from './core-db/host-db.mjs'
import { resolveHostDbPath, resolveYunnaHome } from './lib/paths.mjs'
import { HOST_IDENTITY_KV_KEY, HOST_IDENTITY_KV_PLUGIN_ID, resolveDefaultHostId } from './core-db/host-identity.mjs'
import { createPricingService } from './pricing/pricing-service.mjs'
import { startRecallSocketServer } from './recall-socket.mjs'
import { createYunnaServer } from './server.mjs'

/**
 * @param {{
 *   yunnaHome?: string,
 *   dbPath?: string | null,
 *   hostId?: string | null,
 *   port?: number,
 *   autoRetryPort?: boolean,
 *   bindHost?: string | null,
 *   hubMode?: boolean,
 *   homeDir?: string,
 *   watch?: boolean,
 *   networkPricing?: boolean,
 *   distDir?: string,
 *   extraCollectors?: any[],
 *   now?: () => number,
 *   probes?: {
 *     networkPricing?: boolean,
 *     now?: () => number,
 *     probeTailscale?: (opts?: any) => Promise<any>,
 *     allowSystemHostProbe?: boolean,
 *     upgradeService?: { check: () => Promise<object>, upgrade: (opts: object) => Promise<object> },
 *     probeFleet?: (opts?: object) => Promise<object>,
 *     probeStorage?: (opts: object, signal: AbortSignal) => Promise<object>,
 *   },
 * }} [opts]
 */
export async function startYunnaStack({
  yunnaHome = resolveYunnaHome(),
  dbPath = null,
  hostId = null,
  port = 18900,
  autoRetryPort = false,
  bindHost = null,
  hubMode = false,
  homeDir = os.homedir(),
  watch = true,
  networkPricing = true,
  distDir = undefined,
  extraCollectors = [],
  now = () => Date.now(),
  probes = {},
} = {}) {
  const effectiveNetworkPricing = probes.networkPricing ?? networkPricing
  const effectiveNow = probes.now ?? now
  const effectiveProbeTailscale = probes.probeTailscale ?? undefined
  const allowSystemHostProbe = probes.allowSystemHostProbe ?? true
  fs.mkdirSync(yunnaHome, { recursive: true, mode: 0o700 })

  const resolvedDbPath = resolveHostDbPath({
    dbPath,
    deskHome: yunnaHome,
    respectHostDbEnv: !dbPath && yunnaHome === resolveYunnaHome(),
  })
  const cfg = readConfig(yunnaHome)
  if (hubMode && cfg.sync.role !== 'hub') {
    cfg.sync.role = 'hub'
    cfg.sync.token = ensureSyncToken(yunnaHome, { preserveWarning: true })
    writeConfig(yunnaHome, cfg, { preserveWarning: true })
  }

  const effectiveBindHost = bindHost ?? (hubMode || cfg.sync.role === 'hub' ? '0.0.0.0' : '127.0.0.1')

  // Open SQLite WAL host.db
  const initialHostId = resolveDefaultHostId({ explicit: hostId, allowSystemProbe: allowSystemHostProbe })
  const hostDb = openHostDb({ dbPath: resolvedDbPath, hostId: initialHostId })

  // Restore persisted stable host_id if available
  const persistedHostId = hostDb.pluginKvGet(HOST_IDENTITY_KV_PLUGIN_ID, HOST_IDENTITY_KV_KEY)
  const resolvedHostId = resolveDefaultHostId({ explicit: hostId, persisted: persistedHostId, allowSystemProbe: allowSystemHostProbe })
  if (resolvedHostId !== persistedHostId) {
    hostDb.pluginKvSet(HOST_IDENTITY_KV_PLUGIN_ID, HOST_IDENTITY_KV_KEY, resolvedHostId)
  }

  const pricingService = createPricingService({ hostDb, network: effectiveNetworkPricing, now: effectiveNow })
  if (effectiveNetworkPricing) pricingService.startBackgroundRefresh()

  const collectorRegistry = createCollectorRegistry([...createBuiltinCollectors(), ...extraCollectors])

  let syncTimer = null
  let syncInFlight = null
  let syncState = {
    last_sync_ms: null,
    last_sync_ok: null,
    last_error: null,
    last_result: null,
  }

  let collectorManager = null

  const yunnaServer = createYunnaServer({
    hostDb,
    yunnaHome,
    homeDir,
    collectorRegistry,
    pricingService,
    distDir,
    port,
    autoRetryPort,
    bindHost: effectiveBindHost,
    onConfigUpdated: async nextCfg => {
      await restartCollectors(nextCfg)
      restartSyncLoop(nextCfg)
    },
    onTriggerRescan: async () => {
      if (collectorManager) await collectorManager.bootstrap()
    },
    onTriggerSyncNow: async () => runSyncOnce(),
    getSyncState: () => syncState,
    now: effectiveNow,
    probeTailscale: effectiveProbeTailscale,
    probeFleet: probes.probeFleet,
    probeStorage: probes.probeStorage,
    upgradeService: probes.upgradeService,
  })

  async function restartCollectors(currentCfg) {
    if (collectorManager) {
      await collectorManager.close()
      collectorManager = null
    }
    const enabledMap = currentCfg?.enabled_collectors
    const enabledIds = enabledMap && typeof enabledMap === 'object'
      ? Object.entries(enabledMap).filter(([, on]) => Boolean(on)).map(([id]) => id)
      : null

    collectorManager = startCollectorManager({
      registry: collectorRegistry,
      hostDb,
      hostId: resolvedHostId,
      pricingService,
      homeDir,
      enabledIds,
      watch,
      onEventsCommitted: yunnaServer.onEventsCommitted,
    })
    collectorManager.startWatchers()
    // Non-blocking hot bootstrap: the HTTP server keeps answering while old logs are read
    void collectorManager.bootstrap().catch(err => {
      console.warn(`[yunna] collector bootstrap failed: ${err instanceof Error ? err.message : String(err)}`)
    })
  }

  async function runSyncOnce() {
    const currentCfg = readConfig(yunnaHome)
    if (currentCfg.sync?.role !== 'spoke' || !currentCfg.sync?.hub_url) {
      return { ok: false, skipped: true, reason: 'not_in_spoke_mode' }
    }
    if (syncInFlight) return syncInFlight
    syncInFlight = (async () => {
      try {
        const headers = currentCfg.sync.token
          ? { Authorization: `Bearer ${currentCfg.sync.token}` }
          : {}
        const res = await yunnaServer.syncEngine.syncWithPeer(currentCfg.sync.hub_url, { headers })
        syncState = {
          last_sync_ms: Date.now(),
          last_sync_ok: Boolean(res?.ok),
          last_error: null,
          last_result: res,
        }
        return res
      } catch (err) {
        // last_sync_ms 仍指上一次成功：界面只显示它，失败的尝试不能冒充刚同步过
        syncState = { ...syncState, last_sync_ok: false, last_error: err?.message || String(err), last_result: null }
        throw err
      } finally {
        syncInFlight = null
      }
    })()
    return syncInFlight
  }

  function restartSyncLoop(currentCfg) {
    if (syncTimer) { clearInterval(syncTimer); syncTimer = null }
    if (currentCfg.sync?.role === 'spoke' && currentCfg.sync?.hub_url) {
      const interval = Math.max(5_000, Number(currentCfg.sync.interval_ms) || 30_000)
      const newest = hostDb.db.prepare('SELECT MAX(seq) AS seq FROM trace_events')
      let seen = null
      let quiet = 0
      syncTimer = setInterval(() => {
        if (syncInFlight) return // 上一轮还没完：它可能没带上刚写入的事件，留给下一拍认出来
        const seq = newest.get()?.seq
        quiet = seq === seen && yunnaServer.sseHub.stats().active_clients === 0 ? quiet + 1 : 0
        seen = seq
        // 库没动、界面也没人看：每 4 拍才联机一次（默认 2 分钟）；对端离线时的重试也按这个节奏
        if (quiet % 4) return
        void runSyncOnce().catch(err => {
          console.warn(`[yunna] scheduled sync failed: ${err instanceof Error ? err.message : String(err)}`)
        })
      }, interval)
      syncTimer.unref?.()
    }
  }

  const latestCfg = readConfig(yunnaHome)
  const endpoint = await yunnaServer.listen()
  const recallSocket = await startRecallSocketServer({
    yunnaHome,
    dbPath: resolvedDbPath,
    hostId: resolvedHostId,
    port: endpoint.port,
    now: effectiveNow,
    probeFleet: probes.probeFleet,
  })
  await restartCollectors(latestCfg)
  restartSyncLoop(latestCfg)

  async function close() {
    if (syncTimer) { clearInterval(syncTimer); syncTimer = null }
    if (collectorManager) { await collectorManager.close(); collectorManager = null }
    await recallSocket.close()
    pricingService.close()
    await yunnaServer.close()
    hostDb.close()
  }

  return {
    yunnaHome,
    hostId: resolvedHostId,
    endpoint,
    recallSocketPath: recallSocket.socketPath,
    role: latestCfg.sync?.role || 'standalone',
    syncToken: latestCfg.sync?.role === 'hub' ? latestCfg.sync.token : null,
    hostDb,
    pricingService,
    collectorRegistry,
    yunnaServer,
    runSyncOnce,
    close,
  }
}
