// Yunna runtime orchestrator: HostDb + CollectorRegistry + PricingService + SyncLoop + HTTP/SSE Server.
// Zero external runtime npm dependencies (pure Node.js >= 24 + node:sqlite).

import fs from 'node:fs'
import os from 'node:os'
import { ensureSyncToken, readConfig, writeConfig } from './config.mjs'
import { createBuiltinCollectors, createCollectorRegistry, startCollectorManager } from './collectors/registry.mjs'
import { probeSubscriptionQuota } from './collectors/subscription-quota-probe.mjs'
import { openHostDb } from './core-db/host-db.mjs'
import { resolveHostDbPath, resolveYunnaHome } from './lib/paths.mjs'
import { HOST_IDENTITY_KV_KEY, HOST_IDENTITY_KV_PLUGIN_ID } from './core-db/host-identity.mjs'
import { createPricingService } from './pricing/pricing-service.mjs'
import { startRecallSocketServer } from './recall-socket.mjs'
import { createYunnaServer } from './server.mjs'
import { createSubscriptionQuota } from './subscription-quota.mjs'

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
 *   realtimeSync?: boolean,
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
 *     probeSubscriptionQuota?: (opts: {provider: string, now: Date, signal: AbortSignal, yunnaHome: string}) => Promise<object>,
 *     probeStorage?: (opts: object, signal: AbortSignal) => Promise<object>,
 *     probeProcesses?: (() => Promise<string>) | null,
 *     museLabDir?: string | null,
 *     openMuseShowcase?: (() => Promise<{ ok: boolean, opened: boolean }>) | null,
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
  realtimeSync = watch,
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

  // Resolve once, after reading the persisted ID. Collectors, default event
  // origins and local subscription activity must all use the same identity.
  const hostDb = openHostDb({ dbPath: resolvedDbPath, hostId, allowSystemProbe: allowSystemHostProbe })
  const resolvedHostId = hostDb.hostId
  const persistedHostId = hostDb.pluginKvGet(HOST_IDENTITY_KV_PLUGIN_ID, HOST_IDENTITY_KV_KEY)
  if (resolvedHostId !== persistedHostId) {
    hostDb.pluginKvSet(HOST_IDENTITY_KV_PLUGIN_ID, HOST_IDENTITY_KV_KEY, resolvedHostId)
  }

  const pricingService = createPricingService({ hostDb, network: effectiveNetworkPricing, now: effectiveNow })
  if (effectiveNetworkPricing) pricingService.startBackgroundRefresh()

  const collectorRegistry = createCollectorRegistry([...createBuiltinCollectors(), ...extraCollectors])

  let syncTimer = null
  let syncDebounceTimer = null
  let hubWatchAbort = null
  let syncInFlight = null
  let syncPendingFollowup = false
  let syncState = {
    last_sync_ms: null,
    last_sync_ok: null,
    last_error: null,
    last_result: null,
  }

  let collectorManager = null
  let subscriptionQuota = null

  function scheduleRealtimeSpokeSync(delayMs = 250) {
    if (!realtimeSync) return
    const currentCfg = readConfig(yunnaHome, { cached: true, now: effectiveNow })
    if (currentCfg.sync?.role !== 'spoke' || !currentCfg.sync?.hub_url) return
    if (syncDebounceTimer) return
    syncDebounceTimer = setTimeout(() => {
      syncDebounceTimer = null
      if (syncInFlight) {
        syncPendingFollowup = true
        return
      }
      void runSyncOnce().catch(err => {
        console.warn(`[yunna] realtime spoke sync failed: ${err instanceof Error ? err.message : String(err)}`)
      })
    }, delayMs)
    syncDebounceTimer.unref?.()
  }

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
    onLocalEventsCommitted: () => {
      scheduleRealtimeSpokeSync(250)
      subscriptionQuota?.onLocalEventsCommitted()
    },
    getSubscriptionQuota: () => subscriptionQuota,
    getSyncState: () => syncState,
    now: effectiveNow,
    probeTailscale: effectiveProbeTailscale,
    probeFleet: probes.probeFleet,
    probeStorage: probes.probeStorage,
    probeProcesses: probes.probeProcesses ?? null,
    upgradeService: probes.upgradeService,
    museLabDir: probes.museLabDir ?? null,
    openMuseShowcase: probes.openMuseShowcase ?? null,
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
        if (syncPendingFollowup) {
          syncPendingFollowup = false
          scheduleRealtimeSpokeSync(120)
        }
      }
    })()
    return syncInFlight
  }

  function stopHubWatcher() {
    if (hubWatchAbort) {
      hubWatchAbort.abort()
      hubWatchAbort = null
    }
  }

  function startHubStreamWatcher(currentCfg) {
    stopHubWatcher()
    if (!realtimeSync || currentCfg.sync?.role !== 'spoke' || !currentCfg.sync?.hub_url) return
    const ac = new AbortController()
    hubWatchAbort = ac
    const hubBase = String(currentCfg.sync.hub_url).replace(/\/+$/, '')
    const headers = currentCfg.sync.token ? { Authorization: `Bearer ${currentCfg.sync.token}` } : {}
    ;(async () => {
      let lastHubLatestId = null
      let backoffMs = 1_000
      while (!ac.signal.aborted) {
        try {
          const res = await fetch(`${hubBase}/api/v1/stream?views=all`, { headers, signal: ac.signal })
          if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
          backoffMs = 1_000
          const reader = res.body.getReader()
          const decoder = new TextDecoder()
          let buf = ''
          while (!ac.signal.aborted) {
            const { value, done } = await reader.read()
            if (done) break
            buf += decoder.decode(value, { stream: true })
            const frames = buf.split('\n\n')
            buf = frames.pop() ?? ''
            for (const block of frames) {
              const evLine = block.split('\n').find(l => l.startsWith('event:'))
              const dataLine = block.split('\n').find(l => l.startsWith('data:'))
              if (!evLine || !dataLine) continue
              const evName = evLine.slice(6).trim()
              if (evName === 'trace_event') {
                const parsed = JSON.parse(dataLine.slice(5).trim())
                if (Number.isFinite(parsed?.id)) {
                  lastHubLatestId = Math.max(lastHubLatestId ?? 0, parsed.id)
                }
                // Ignore echoes of our own spoke events
                if (parsed?.origin_host && parsed.origin_host !== resolvedHostId) {
                  scheduleRealtimeSpokeSync(80)
                }
              } else if (evName === 'connected' || evName === 'heartbeat') {
                const parsed = JSON.parse(dataLine.slice(5).trim())
                if (Number.isFinite(parsed?.latest_id)) {
                  if (lastHubLatestId !== null && parsed.latest_id > lastHubLatestId) {
                    scheduleRealtimeSpokeSync(120)
                  }
                  lastHubLatestId = parsed.latest_id
                }
              }
            }
          }
        } catch (err) {
          if (ac.signal.aborted) break
          void err
        }
        await new Promise(resolve => {
          const onAbort = () => { clearTimeout(t); resolve(undefined) }
          const t = setTimeout(() => {
            ac.signal.removeEventListener('abort', onAbort)
            resolve(undefined)
          }, backoffMs)
          t.unref?.()
          ac.signal.addEventListener('abort', onAbort, { once: true })
        })
        backoffMs = Math.min(30_000, backoffMs * 2)
      }
    })()
  }

  function restartSyncLoop(currentCfg) {
    if (syncTimer) { clearInterval(syncTimer); syncTimer = null }
    if (syncDebounceTimer) { clearTimeout(syncDebounceTimer); syncDebounceTimer = null }
    startHubStreamWatcher(currentCfg)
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
  subscriptionQuota = createSubscriptionQuota({
    hostDb, yunnaHome, pricingService, clock: effectiveNow,
    publishControl: yunnaServer.sseHub.publishControl,
    fetcher: probes.probeSubscriptionQuota ?? (watch === true ? probeSubscriptionQuota : null),
  })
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
    const quotaClosed = subscriptionQuota.close()
    stopHubWatcher()
    if (syncDebounceTimer) { clearTimeout(syncDebounceTimer); syncDebounceTimer = null }
    if (syncTimer) { clearInterval(syncTimer); syncTimer = null }
    if (collectorManager) { await collectorManager.close(); collectorManager = null }
    await recallSocket.close()
    await quotaClosed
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
    subscriptionQuota,
    collectorRegistry,
    yunnaServer,
    runSyncOnce,
    close,
  }
}
