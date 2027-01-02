// Lightweight, read-only observability & Tailscale sync HTTP server for Yunna.
// Replaces ~5,300 lines of multi-purpose daemon with a focused ~650-line control & static server.

import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pkg from '../package.json' with { type: 'json' }
import { queryCacheAnalytics } from './cache-analytics.mjs'
import { ensureSyncToken, getConfigWarning, readConfig, readSettings, sanitizeConfigForClient, saveSettings, writeConfig } from './config.mjs'
import { isRecord, matchApiRoute, RETENTION_MODES, UI_ASSET_PACKS } from './contracts/api-contract.mjs'
import { SUBSCRIPTION_QUOTA_IDS } from './contracts/subscription-quota.mjs'
import { customNodes, providerFlags, providerSetup, setupCollectors } from './collectors/providers.mjs'
import { ingestNormalized } from './collectors/normalizers-common.mjs'
import { normalizeOtlpTracesPayload } from './collectors/otlp-normalizer.mjs'
import { COMPUTE_WORKLOADS } from './contracts/recall-tools.mjs'
import { createUpgrade } from './upgrade.mjs'
import { createFleet, createStorageAudit, fleetForBoard } from './fleet.mjs'
import { readFleetActivity } from './projections/fleet.mjs'
import { createProjectResolver } from './lib/canonical-project.mjs'
import { redactEgressJson } from './lib/egress-redact.mjs'
import { openMuseShowcaseFile, readMuseStatus, setMusePaused } from './lib/muse-bridge.mjs'
import { resolveLedgerArchivesDir } from './lib/paths.mjs'
import { randomSpanId, randomTraceId } from './lib/trace-ids.mjs'
import { ulid } from './lib/ulid.mjs'
import { buildBoardSummary, projectSessions } from './projections/board-summary.mjs'
import { buildPresenceSnapshot, refreshAgentProcesses } from './projections/liveness.mjs'
import { readStorageActivity } from './projections/storage-audit.mjs'
import { buildSessionHandoff } from './projections/session-handoff.mjs'
import { projectSessionFlow } from './projections/session-flow.mjs'
import { createSseHub, SSE_REPLAY_LIMIT } from './sse-hub.mjs'
import { createSyncDeltaEngine, decodeSyncBody, gzipJson } from './sync-delta.mjs'
import { probeTailscaleStatus } from './tailscale.mjs'
import { rankTopicCandidates, TOPIC_STRONG_CANDIDATE_SCORE } from './topic-candidates.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_DIST_DIR = path.resolve(__dirname, '..', 'dist')
const YUNNA_VERSION = typeof pkg?.version === 'string' && pkg.version ? pkg.version : '0.1.0'

const MAX_BODY_BYTES = 16 * 1024 * 1024
// 事件列表与实时推送用同一组列
const EVENT_COLUMNS = `seq AS id, seq, event_id, trace_id, span_id, parent_span_id, origin_host, origin_seq,
  source_kind, source_app, project_id, session_id, kind, actor, provider, model,
  status, ts_ms, duration_ms, billing_source, tokens_in, tokens_out,
  tokens_cache_rd, tokens_cache_wr, tokens_reasoning, cost_usd, summary_text, attrs_json`

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
}

function timingSafeMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

function isLoopbackAddress(addr) {
  if (!addr) return false
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function sendJson(res, status, data, extraHeaders = {}, issuedPairingToken = undefined) {
  const payload = redactEgressJson(data).value
  // Only the local pairing action issues a credential to the Sync Devices screen.
  if (issuedPairingToken && isLoopbackAddress(res.socket?.remoteAddress)) payload.sync_token = issuedPairingToken
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

async function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) {
      /** @type {Error & { status?: number }} */
      const err = new Error(`Request body exceeds ${maxBytes} bytes`)
      err.status = 413
      throw err
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i

function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return true
  return LOOPBACK_HOST_RE.test(hostHeader.trim())
}

function isStateChangingMethod(method) {
  return method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE'
}

function isOriginAllowedForRequest(req) {
  const origin = req.headers.origin
  if (!origin || typeof origin !== 'string') return true
  if (LOOPBACK_ORIGIN_RE.test(origin)) return true
  const host = typeof req.headers.host === 'string' ? req.headers.host.trim() : ''
  if (host && (origin === `http://${host}` || origin === `https://${host}`)) return true
  return false
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const buf = await readRawBody(req, maxBytes)
  if (buf.length === 0) return {}
  const ct = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].toLowerCase() : ''
  if (ct && !ct.includes('application/json') && !ct.includes('+json')) {
    /** @type {Error & { status?: number }} */
    const err = new Error('Unsupported Media Type: application/json required')
    err.status = 415
    throw err
  }
  try {
    return JSON.parse(buf.toString('utf8'))
  } catch (parseErr) {
    /** @type {Error & { status?: number }} */
    const err = new Error(`Invalid JSON body: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`)
    err.status = 400
    throw err
  }
}

function parseIntParam(url, key, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = url.searchParams.get(key)
  if (raw === null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

export function createYunnaServer({
  hostDb = undefined,
  yunnaHome = undefined,
  homeDir = os.homedir(),
  collectorRegistry = undefined,
  pricingService = undefined,
  distDir = DEFAULT_DIST_DIR,
  port = 18900,
  autoRetryPort = false,
  bindHost = '127.0.0.1',
  onConfigUpdated = null,
  onTriggerRescan = null,
  onTriggerSyncNow = null,
  onLocalEventsCommitted = null,
  getSyncState = null,
  getSubscriptionQuota = null,
  now = () => Date.now(),
  probeTailscale = opts => probeTailscaleStatus(opts),
  probeFleet = undefined,
  probeStorage = undefined,
  probeProcesses = null,
  upgradeService = createUpgrade(),
  museLabDir = null,
  openMuseShowcase = null,
} = {}) {
  const effectiveMuseLabDir = museLabDir ?? path.join(homeDir, 'muse-lab')
  const effectiveOpenMuseShowcase = openMuseShowcase ?? (() => openMuseShowcaseFile(effectiveMuseLabDir))
  const startedAtMs = now()
  const getFleet = probeFleet ?? createFleet({
    yunnaHome, homeDir, hostId: hostDb.hostId, now, probeTailscale,
    activity: (ts,selected) => readFleetActivity(hostDb.db, ts,selected),
  })
  const storage = createStorageAudit({
    yunnaHome, homeDir, hostId: hostDb.hostId, now, probeTailscale, probe: probeStorage,
    activity: () => readStorageActivity(hostDb.db),
  })
  const resolveProject = createProjectResolver()

  // 看板和用量汇总要扫几万行。库没有新写入（本连接看 total_changes，别的进程看 data_version）且仍在同一分钟内，直接用上一份
  const dbStamp = hostDb.db.prepare('SELECT total_changes() AS own, data_version AS others FROM pragma_data_version')
  const summaries = new Map()
  function reuseSummary(key, build, slot = key) {
    const { own, others } = dbStamp.get()
    const stamp = `${own}:${others}:${Math.floor(now() / 60_000)}`
    const kept = summaries.get(slot)
    if (kept?.stamp === stamp && kept.key === key) return kept.value
    const value = build()
    if (!kept && summaries.size >= 4) summaries.clear()
    summaries.set(slot, { stamp, key, value })
    return value
  }

  function enrichEventsAttribution(rawRows) {
    if (!Array.isArray(rawRows) || rawRows.length === 0 || !hostDb?.db) return rawRows
    const hydratedRows = typeof hostDb.hydrateEvent === 'function'
      ? rawRows.map(r => hostDb.hydrateEvent(r))
      : rawRows
    const sids = new Set()
    const tids = new Set()
    for (const r of hydratedRows) {
      if (typeof r.session_id === 'string' && r.session_id && r.session_id !== 'default') sids.add(r.session_id)
      if (typeof r.trace_id === 'string' && r.trace_id) tids.add(r.trace_id)
    }
    const bySession = new Map()
    const byTrace = new Map()
    try {
      if (sids.size > 0) {
        const found = hostDb.db.prepare(`
          SELECT sv.session_id, sv.trace_id, sv.parent_session_id, sv.project_id, sv.cwd,
                 sv.source_app, sv.title, sv.first_preview, sv.last_model
          FROM json_each(?) AS j
          JOIN sessions_view AS sv ON sv.session_id = j.value
        `).all(JSON.stringify([...sids]))
        for (const sv of found) {
          bySession.set(sv.session_id, sv)
          if (sv.trace_id && !byTrace.has(sv.trace_id)) byTrace.set(sv.trace_id, sv)
        }
        // Hop parent_session_id up to 3 levels so subagent turns inherit root conversation title & project
        for (let hop = 0; hop < 3; hop += 1) {
          const missingParents = []
          for (const sv of bySession.values()) {
            if (sv.parent_session_id && !bySession.has(sv.parent_session_id)) missingParents.push(sv.parent_session_id)
          }
          if (missingParents.length === 0) break
          const parents = hostDb.db.prepare(`
            SELECT sv.session_id, sv.trace_id, sv.parent_session_id, sv.project_id, sv.cwd,
                   sv.source_app, sv.title, sv.first_preview, sv.last_model
            FROM json_each(?) AS j
            JOIN sessions_view AS sv ON sv.session_id = j.value
          `).all(JSON.stringify([...new Set(missingParents)]))
          if (parents.length === 0) break
          for (const p of parents) bySession.set(p.session_id, p)
        }
      }
      const unmappedTraces = [...tids].filter(t => !byTrace.has(t))
      if (unmappedTraces.length > 0) {
        const byTr = hostDb.db.prepare(`
          SELECT sv.session_id, sv.trace_id, sv.parent_session_id, sv.project_id, sv.cwd,
                 sv.source_app, sv.title, sv.first_preview, sv.last_model
          FROM json_each(?) AS j
          JOIN sessions_view AS sv ON sv.trace_id = j.value
        `).all(JSON.stringify(unmappedTraces))
        for (const sv of byTr) {
          if (!bySession.has(sv.session_id)) bySession.set(sv.session_id, sv)
          if (sv.trace_id && !byTrace.has(sv.trace_id)) byTrace.set(sv.trace_id, sv)
        }
      }
    } catch (err) {
      console.warn(`[yunna-events] session attribution lookup skipped: ${err instanceof Error ? err.message : String(err)}`)
    }

    const rootOf = sid => {
      let cur = sid
      const seen = new Set([cur])
      while (bySession.has(cur)) {
        const next = bySession.get(cur)?.parent_session_id
        if (!next || seen.has(next)) break
        seen.add(next)
        cur = next
      }
      return cur
    }

    return hydratedRows.map((r, idx) => {
      const sid = typeof r.session_id === 'string' && r.session_id && r.session_id !== 'default' ? r.session_id : null
      const sv = (sid ? bySession.get(sid) : null) ?? (r.trace_id ? byTrace.get(r.trace_id) : null) ?? null
      const rootSid = sid ? rootOf(sid) : (sv?.session_id ? rootOf(sv.session_id) : null)
      const rootSv = rootSid ? bySession.get(rootSid) ?? sv : sv
      const rawTitle = (rootSv?.title || sv?.title || rootSv?.first_preview || sv?.first_preview || '').trim()
      const sessionTitle = rawTitle && rawTitle !== sid && rawTitle !== rootSid ? rawTitle : null
      const sessionModel = r.model || sv?.last_model || rootSv?.last_model || null
      let attrCwd = null
      if (!rootSv?.cwd && !sv?.cwd && typeof r.attrs_json === 'string' && r.attrs_json.includes('"cwd"')) {
        try {
          const parsed = JSON.parse(r.attrs_json)
          if (typeof parsed?.cwd === 'string') attrCwd = parsed.cwd
        } catch (err) {
          void err
        }
      }
      const resolvedProject = resolveProject(
        rootSv?.project_id ?? sv?.project_id ?? r.project_id,
        rootSv?.cwd ?? sv?.cwd ?? attrCwd,
      )
      let estCostUsd = typeof r.cost_usd === 'number' && r.cost_usd > 0 ? r.cost_usd : null
      if (estCostUsd === null && sessionModel && pricingService?.priceUsage &&
          (r.tokens_in || r.tokens_out || r.tokens_cache_rd || r.tokens_cache_wr)) {
        const priced = pricingService.priceUsage(sessionModel, r)
        if (priced.priced && typeof priced.usd === 'number' && priced.usd > 0) estCostUsd = priced.usd
      }
      return {
        id: typeof r.id === 'number' ? r.id : (typeof r.seq === 'number' ? r.seq : idx + 1),
        ...r,
        root_session_id: rootSid,
        session_title: sessionTitle,
        session_model: sessionModel,
        resolved_project: resolvedProject ?? r.project_id ?? null,
        est_cost_usd: estCostUsd,
      }
    })
  }

  const hasAttrsZstCol = Boolean(hostDb.db.prepare("SELECT 1 FROM pragma_table_info('trace_events') WHERE name = 'attrs_zst'").get())
  const eventColsSql = hasAttrsZstCol ? `${EVENT_COLUMNS}, attrs_zst` : EVENT_COLUMNS
  const newestSeq = hostDb.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM trace_events')
  const newestAfter = hostDb.db.prepare(`SELECT ${eventColsSql} FROM trace_events WHERE seq > ? ORDER BY seq DESC LIMIT ${SSE_REPLAY_LIMIT}`)
  const sseHub = createSseHub({
    latestId: () => newestSeq.get().seq,
    eventsAfter: seq => enrichEventsAttribution(newestAfter.all(seq).reverse()),
  })
  const onEventsCommitted = (events = undefined) => {
    sseHub.announce()
    if (typeof onLocalEventsCommitted === 'function') onLocalEventsCommitted(events)
  }

  // Incoming remote delta sync broadcasts locally over SSE without re-triggering outbound spoke push loops.
  const syncEngine = createSyncDeltaEngine({ hostDb, onEventsCommitted: sseHub.announce })

  function isSyncAuthorized(req) {
    const cfg = readConfig(yunnaHome, { cached: true, now })
    const expected = cfg.sync?.token
    if (!expected) return isLoopbackAddress(req.socket?.remoteAddress)
    const auth = req.headers.authorization || ''
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : null
    const headerTok = typeof req.headers['x-yunna-sync-token'] === 'string'
      ? req.headers['x-yunna-sync-token'].trim()
      : null
    return timingSafeMatch(bearer, expected) || timingSafeMatch(headerTok, expected)
  }

  function isLocalOrAuthorized(req, pathname, matched) {
    const auth = matched?.route.auth ?? null
    if (auth === 'public') return true
    if (auth === 'loopback') {
      const { host, origin, forwarded } = req.headers
      return isLoopbackAddress(req.socket?.remoteAddress) && !!host && isLoopbackHostHeader(host) &&
        forwarded === undefined && req.headers['x-forwarded-for'] === undefined &&
        (origin === undefined || origin === `http://${host}` || origin === `https://${host}`)
    }
    if (auth === 'sync_token') return isSyncAuthorized(req)
    if (isLoopbackAddress(req.socket?.remoteAddress)) return true
    const cfg = readConfig(yunnaHome, { cached: true, now })
    if (cfg.sync?.role !== 'hub') return false
    if (auth === 'local_or_hub') {
      return isSyncAuthorized(req)
    }
    // Unmatched non-API static SPA asset GET in Hub mode
    return req.method === 'GET' && !pathname.startsWith('/api/') && pathname !== '/v1/traces'
  }

  async function serveStatic(req, res, pathname) {
    const cleanPath = pathname === '/' ? '/index.html' : pathname
    const normalized = path.posix.normalize(cleanPath).replace(/^(\.\.(\/|\\|$))+/, '')
    let filePath = path.join(distDir, normalized)

    if (!filePath.startsWith(distDir)) {
      return sendJson(res, 403, { error: 'Forbidden' })
    }
    let isFile = false
    try {
      const st = await fsp.stat(filePath)
      isFile = st.isFile()
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        console.warn(`[yunna-static] stat failed for ${filePath}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (!isFile) {
      const indexFile = path.join(distDir, 'index.html')
      try {
        await fsp.stat(indexFile)
        filePath = indexFile
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          console.warn(`[yunna-static] index stat failed: ${err instanceof Error ? err.message : String(err)}`)
        }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Yunna backend is running. Run `npm run build` to build the web UI, or `npm run dev:web` for Vite dev server.\n')
        return
      }
    }

    const ext = path.extname(filePath).toLowerCase()
    const mime = MIME_TYPES[ext] || 'application/octet-stream'
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
    })
    fs.createReadStream(filePath).pipe(res)
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    const pathname = url.pathname

    // Basic CORS for local dev Vite proxy
    const origin = req.headers.origin
    const cors = origin && LOOPBACK_ORIGIN_RE.test(origin)
      ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Yunna-Sync-Token' }
      : {}

    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors)
      return res.end()
    }

    if (isLoopbackAddress(req.socket?.remoteAddress) && !isLoopbackHostHeader(req.headers.host)) {
      return sendJson(res, 403, { error: 'Forbidden: invalid Host header for loopback request' }, cors)
    }
    if (isStateChangingMethod(req.method) && !isOriginAllowedForRequest(req)) {
      return sendJson(res, 403, { error: 'Forbidden: cross-origin state-changing request rejected' }, cors)
    }

    const matched = matchApiRoute(req.method, pathname)
    if (!isLocalOrAuthorized(req, pathname, matched)) {
      return sendJson(res, 401, { error: 'Unauthorized: valid sync token or localhost required' }, cors)
    }

    try {
      const routeId = matched?.route.id ?? null
      const routeParams = matched?.params ?? {}

      if (routeId === 'muse.status') {
        return sendJson(res, 200, await readMuseStatus(effectiveMuseLabDir), cors)
      }
      if (routeId === 'muse.pause') {
        const body = await readJsonBody(req, 1024)
        if (!body || typeof body.paused !== 'boolean') {
          return sendJson(res, 400, { error: 'Expected { paused: boolean }' }, cors)
        }
        return sendJson(res, 200, await setMusePaused(effectiveMuseLabDir, body.paused, now()), cors)
      }
      if (routeId === 'muse.open') {
        return sendJson(res, 200, await effectiveOpenMuseShowcase(), cors)
      }

      if (routeId === 'upgrade.status') {
        return sendJson(res, 200, await upgradeService.check(false, { fresh: url.searchParams.get('fresh') === '1' }))
      }
      if (routeId === 'upgrade.install') {
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '') || url.search) {
          return sendJson(res, 400, { error: 'Expected local release version' })
        }
        const body = await readJsonBody(req, 256)
        if (!body || Object.keys(body).length !== 1 || typeof body.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(body.version)) {
          return sendJson(res, 400, { error: 'Expected local release version' })
        }
        return sendJson(res, 200, await upgradeService.upgrade({ version: body.version }))
      }

      // 1. Health
      if (routeId === 'health') {
        const privileged = isLoopbackAddress(req.socket?.remoteAddress) || isSyncAuthorized(req)
        if (!privileged) {
          return sendJson(res, 200, { ok: true, service: 'yunna' }, cors)
        }
        const cfg = readConfig(yunnaHome, { cached: true, now })
        const counts = hostDb.db.prepare(`SELECT (SELECT COUNT(*) FROM trace_events) AS events,
          (SELECT COUNT(*) FROM sessions_view WHERE state = 'active') AS sessions`).get()
        return sendJson(res, 200, {
          ok: true,
          service: 'yunna',
          version: YUNNA_VERSION,
          host_id: hostDb.hostId,
          role: cfg.sync?.role || 'standalone',
          uptime_ms: Math.max(0, now() - startedAtMs),
          events_count: counts?.events,
          sessions_count: counts?.sessions,
          sse: sseHub.stats(),
          config_warning: getConfigWarning(yunnaHome, { publicOnly: true }),
        }, cors)
      }

      // 1b. Sanitized ambient presence snapshot (Tauri menu bar tray & desktop companions)
      if (routeId === 'presence') {
        const nowMs = now()
        await refreshAgentProcesses({ nowMs, probeFn: probeProcesses })
        const sessions = projectSessions(hostDb, pricingService, resolveProject, { limit: null, nowMs })
        return sendJson(res, 200, buildPresenceSnapshot({
          hostId: hostDb.hostId,
          sessions,
          nowMs,
        }), cors)
      }

      // 2. SSE live stream
      if (routeId === 'stream') {
        return sseHub.handleStream(req, res, url)
      }

      // 3. Config & onboarding
      if (routeId === 'config.get') {
        const cfg = await readSettings(yunnaHome)
        const setup = await providerSetup({ homeDir, yunnaHome, config: cfg })
        return sendJson(res, 200, {
          host_id: hostDb.hostId,
          version: YUNNA_VERSION, local: isLoopbackAddress(req.socket.remoteAddress),
          config: { ...sanitizeConfigForClient(cfg), custom_nodes: setup.custom },
          providers: setup.catalog, provider_error: setup.error,
          config_warning: getConfigWarning(yunnaHome, { publicOnly: true }),
          collectors: await setupCollectors(collectorRegistry, homeDir, cfg.enabled_collectors),
        }, cors)
      }

      if (routeId === 'config.put') {
        const body = await readJsonBody(req)
        if ((body.enabled_providers || body.custom_nodes) && !isLoopbackAddress(req.socket.remoteAddress)) {
          return sendJson(res, 403, { error: 'Local provider settings only' }, cors)
        }
        const custom = body.custom_nodes && customNodes(body.custom_nodes)
        if (custom && (!Array.isArray(body.custom_nodes) || custom.length !== body.custom_nodes.length)) {
          return sendJson(res, 400, { error: 'Invalid custom nodes' }, cors)
        }
        if (body.retention !== undefined) {
          if (!body.retention || typeof body.retention !== 'object' || Array.isArray(body.retention)) {
            return sendJson(res, 400, { error: 'Invalid retention settings' }, cors)
          }
          if (body.retention.mode !== undefined && !RETENTION_MODES.includes(body.retention.mode)) {
            return sendJson(res, 400, { error: 'Invalid retention mode' }, cors)
          }
          if (
            body.retention.hot_days !== undefined
            && (typeof body.retention.hot_days !== 'number' || !Number.isSafeInteger(body.retention.hot_days) || body.retention.hot_days < 7 || body.retention.hot_days > 3650)
          ) {
            return sendJson(res, 400, { error: 'hot_days must be an integer between 7 and 3650' }, cors)
          }
        }
        if (body.ui !== undefined) {
          if (!body.ui || typeof body.ui !== 'object' || Array.isArray(body.ui)) {
            return sendJson(res, 400, { error: 'Invalid ui settings' }, cors)
          }
          if (
            body.ui.safety_line_pct !== undefined
            && (typeof body.ui.safety_line_pct !== 'number' || !Number.isSafeInteger(body.ui.safety_line_pct) || body.ui.safety_line_pct < 60 || body.ui.safety_line_pct > 95)
          ) {
            return sendJson(res, 400, { error: 'safety_line_pct must be an integer between 60 and 95' }, cors)
          }
          if (body.ui.allow_apple_swap !== undefined && typeof body.ui.allow_apple_swap !== 'boolean') {
            return sendJson(res, 400, { error: 'allow_apple_swap must be a boolean' }, cors)
          }
          if (
            body.ui.apple_swap_max_gb !== undefined
            && (typeof body.ui.apple_swap_max_gb !== 'number' || !Number.isSafeInteger(body.ui.apple_swap_max_gb) || body.ui.apple_swap_max_gb < 1 || body.ui.apple_swap_max_gb > 64)
          ) {
            return sendJson(res, 400, { error: 'apple_swap_max_gb must be an integer between 1 and 64' }, cors)
          }
          if (body.ui.asset_pack !== undefined && !UI_ASSET_PACKS.includes(body.ui.asset_pack)) {
            return sendJson(res, 400, { error: 'Invalid asset_pack' }, cors)
          }
        }
        const cur = await readSettings(yunnaHome)
        let nextSync = cur.sync
        if (body.sync && typeof body.sync === 'object') {
          const prevRole = cur.sync?.role || 'standalone'
          const nextRole = ['standalone', 'hub', 'spoke'].includes(body.sync.role) ? body.sync.role : prevRole
          const prevHub = typeof cur.sync?.hub_url === 'string' ? cur.sync.hub_url.trim().replace(/\/+$/, '') : null
          const nextHub = body.sync.hub_url !== undefined
            ? (typeof body.sync.hub_url === 'string' && body.sync.hub_url.trim() ? body.sync.hub_url.trim().replace(/\/+$/, '') : null)
            : prevHub
          const explicitTok = typeof body.sync.token === 'string' && body.sync.token.trim() ? body.sync.token.trim() : null
          const canReuseTok = nextRole === prevRole && (nextRole !== 'spoke' || (Boolean(prevHub) && nextHub === prevHub))
          nextSync = {
            ...cur.sync,
            ...body.sync,
            role: nextRole,
            hub_url: nextRole === 'spoke' ? nextHub : null,
            token: explicitTok ?? (canReuseTok ? cur.sync?.token : null),
          }
        }
        const next = {
          ...cur,
          ...(body.enabled_providers ? { enabled_providers: providerFlags(body.enabled_providers) } : {}),
          ...(custom ? { custom_nodes: custom } : {}),
          ...(typeof body.onboarding_completed === 'boolean' ? { onboarding_completed: body.onboarding_completed } : {}),
          ...(body.enabled_collectors && typeof body.enabled_collectors === 'object' ? { enabled_collectors: body.enabled_collectors } : {}),
          sync: nextSync,
          api_proxy: {
            ...cur.api_proxy,
            ...(body.api_proxy && typeof body.api_proxy === 'object' ? body.api_proxy : {}),
          },
          retention: {
            ...cur.retention,
            ...(body.retention && typeof body.retention === 'object' ? body.retention : {}),
          },
          ui: {
            ...cur.ui,
            ...(body.ui && typeof body.ui === 'object' ? body.ui : {}),
          },
        }
        const saved = await saveSettings(yunnaHome, next)
        if (onConfigUpdated) await onConfigUpdated(saved)
        return sendJson(res, 200, { ok: true, config: sanitizeConfigForClient(saved) }, cors)
      }

      if (routeId === 'ledger.status') {
        const cfg = readConfig(yunnaHome, { cached: true, now })
        const archivesDir = yunnaHome ? resolveLedgerArchivesDir({ yunnaHome }) : null
        const status = hostDb.getLedgerStatus({
          mode: cfg.retention?.mode || 'ledger_only',
          hotDays: cfg.retention?.hot_days ?? 30,
          archivesDir,
          nowMs: now(),
        })
        return sendJson(res, 200, status, cors)
      }

      if (routeId === 'ledger.compact') {
        const body = await readJsonBody(req, 64 * 1024)
        if (body.mode !== undefined && !RETENTION_MODES.includes(body.mode)) {
          return sendJson(res, 400, { error: 'Invalid retention mode' }, cors)
        }
        if (
          body.hot_days !== undefined
          && (typeof body.hot_days !== 'number' || !Number.isSafeInteger(body.hot_days) || body.hot_days < 7 || body.hot_days > 3650)
        ) {
          return sendJson(res, 400, { error: 'hot_days must be an integer between 7 and 3650' }, cors)
        }
        const cur = yunnaHome ? await readSettings(yunnaHome) : null
        const requestedMode = body.mode !== undefined ? body.mode : (cur?.retention?.mode || 'ledger_only')
        const hotDays = body.hot_days !== undefined ? body.hot_days : (cur?.retention?.hot_days ?? 30)
        if (yunnaHome && cur && body.persist_mode !== false && (body.mode !== undefined || body.hot_days !== undefined)) {
          const saved = await saveSettings(yunnaHome, {
            ...cur,
            retention: { mode: requestedMode, hot_days: hotDays },
          })
          if (onConfigUpdated) await onConfigUpdated(saved)
        }
        const archivesDir = yunnaHome ? resolveLedgerArchivesDir({ yunnaHome }) : null
        const report = hostDb.compactLedger({
          mode: requestedMode,
          hotDays,
          archivesDir,
          nowMs: now(),
          vacuum: body.vacuum !== false,
        })
        summaries.clear()
        return sendJson(res, 200, report, cors)
      }

      // 4. Collectors detection & rescan
      if (routeId === 'collectors.detect') {
        const cfg = readConfig(yunnaHome)
        return sendJson(res, 200, {
          collectors: collectorRegistry.detectAll({ homeDir, enabledMap: cfg.enabled_collectors }),
        }, cors)
      }

      if (routeId === 'collectors.rescan') {
        if (onTriggerRescan) await onTriggerRescan()
        return sendJson(res, 200, { ok: true }, cors)
      }

      // 5. Tailscale auto-detection & 3-step pairing
      if (routeId === 'tailscale.status') {
        const ts = await probeTailscale({ port: activePort })
        const cfg = readConfig(yunnaHome, { cached: true, now })
        return sendJson(res, 200, {
          ...ts,
          current_role: cfg.sync?.role || 'standalone',
          current_hub_url: cfg.sync?.hub_url || null,
          has_sync_token: Boolean(cfg.sync?.token),
        }, cors)
      }

      if (routeId === 'tailscale.pair') {
        const body = await readJsonBody(req)
        const role = ['standalone', 'hub', 'spoke'].includes(body.role) ? body.role : 'standalone'
        const cur = readConfig(yunnaHome)
        const prevRole = cur.sync?.role || 'standalone'
        const prevHubUrl = typeof cur.sync?.hub_url === 'string' ? cur.sync.hub_url.trim().replace(/\/+$/, '') : null
        const hubUrl = role === 'spoke' && typeof body.hub_url === 'string' && body.hub_url.trim()
          ? body.hub_url.trim().replace(/\/+$/, '')
          : (role === 'spoke' ? prevHubUrl : null)
        const hubChanged = role === 'spoke' && Boolean(hubUrl) && (prevRole !== 'spoke' || !prevHubUrl || hubUrl !== prevHubUrl)
        const explicitToken = typeof body.token === 'string' && body.token.trim() ? body.token.trim() : null
        // Never reuse a token across role switches or different Hub URLs.
        const canReusePrevToken = role === prevRole && (role !== 'spoke' || (!hubChanged && Boolean(prevHubUrl)))
        let token = explicitToken ?? (canReusePrevToken ? cur.sync?.token : null)
        if (role === 'hub' && !token) token = ensureSyncToken(yunnaHome)

        const saved = writeConfig(yunnaHome, {
          ...cur,
          sync: {
            ...cur.sync,
            role,
            hub_url: hubUrl,
            token: role === 'standalone' ? null : token,
          },
        })
        if (onConfigUpdated) await onConfigUpdated(saved)

        let syncResult = null
        if (role === 'spoke' && hubUrl) {
          if (hubChanged && !explicitToken) {
            syncResult = { ok: false, error: 'Hub 地址已变更，请重新输入新 Hub 的同步令牌。' }
          } else if (onTriggerSyncNow) {
            try { syncResult = await onTriggerSyncNow() } catch (e) { syncResult = { ok: false, error: e.message } }
          }
        }
        return sendJson(res, 200, {
          ok: true,
          role,
          hub_url: hubUrl,
          config: sanitizeConfigForClient(saved),
          sync_result: syncResult,
        }, cors, role === 'hub' ? token : undefined)
      }

      // 6. Board summary
      if (routeId === 'board.summary') {
        const windowHours = parseIntParam(url, 'window_hours', 168, { min: 1, max: 24 * 90 })
        await refreshAgentProcesses({ nowMs: now(), probeFn: probeProcesses })
        return sendJson(res, 200, reuseSummary(`board:${windowHours}`,
          () => buildBoardSummary(hostDb, pricingService, resolveProject, { windowHours, nowMs: now() })), cors)
      }

      if (routeId === 'quota.subscriptions' || routeId === 'quota.subscriptions.refresh') {
        const quota = getSubscriptionQuota?.()
        if (!quota) return sendJson(res, 503, { error: 'quota_unavailable' }, cors)
        if (routeId === 'quota.subscriptions.refresh') {
          const body = await readJsonBody(req)
          if (!isRecord(body) || (body.provider !== undefined && !SUBSCRIPTION_QUOTA_IDS.includes(body.provider))) {
            return sendJson(res, 400, { error: 'invalid_provider' }, cors)
          }
          return sendJson(res, 200, await quota.refresh({ provider: body.provider }), cors)
        }
        return sendJson(res, 200, quota.getSnapshot({
          triggerStaleRefresh: url.searchParams.get('trigger_refresh') === '1', reuseSummary,
        }), cors)
      }

      if (routeId === 'fleet.storageAudit' || routeId === 'fleet.storagePrompt') {
        const body = routeId === 'fleet.storagePrompt' ? await readJsonBody(req, 64 * 1024) : null
        const host = routeId === 'fleet.storagePrompt' ? body?.host : url.searchParams.get('host') ?? hostDb.hostId
        if (typeof host !== 'string' || !host.trim() || host.length > 255) {
          return sendJson(res, 400, { error: 'invalid_host' }, cors)
        }
        const result = body ? await storage.prompt(body) : await storage.audit(host, url.searchParams.get('refresh') === '1')
        return sendJson(res, result.error ? (result.error === 'stale_snapshot' ? 409 : 400) : 200, result, cors)
      }

      if (routeId === 'fleet.status') {
        const workload = url.searchParams.get('workload') ?? 'blender_3d'
        const postflight = url.searchParams.get('postflight')
        const lang = url.searchParams.get('lang') === 'en' ? 'en' : 'zh'
        if (!Object.hasOwn(COMPUTE_WORKLOADS, workload) || (postflight && !['colab', 'flow'].includes(postflight))) {
          return sendJson(res, 400, { error: 'Unknown workload or cloud provider' }, cors)
        }
        const project_id = url.searchParams.get('project_id')
        if (project_id != null && (!project_id.trim() || project_id.length > 160 || /[\\/\x00-\x1f]/.test(project_id))) {
          return sendJson(res, 400, { error:'Invalid project' }, cors)
        }
        const snapshot = await getFleet({ refresh: url.searchParams.get('refresh') === 'true', postflight, project_id, lang,
          board:isLoopbackAddress(req.socket.remoteAddress) })
        // A worktree checkout is usable without a global install. Only this machine can use its local paths.
        const mount = isLoopbackAddress(req.socket.remoteAddress) ? {
          command: process.execPath, args: [path.resolve(__dirname, '../bin/yunna-agy-bridge.mjs'), '--stdio'],
          env: { YUNNA_HOME: yunnaHome, YUNNA_PORT: String(req.socket.localPort) },
        } : undefined
        return sendJson(res, 200, fleetForBoard(snapshot, { workload, project_id, lang }, mount), cors)
      }

      // 7. Sessions & timelines & topic linking
      if (routeId === 'sessions.list') {
        const limit = parseIntParam(url, 'limit', 200, { min: 1, max: 1000 })
        const state = url.searchParams.get('state') || 'all'
        const projectId = url.searchParams.get('project_id') || null
        const sessions = projectSessions(hostDb, pricingService, resolveProject, { limit, state, projectId })
        return sendJson(res, 200, {
          host_id: hostDb.hostId,
          strong_candidate_score: TOPIC_STRONG_CANDIDATE_SCORE,
          sessions,
        }, cors)
      }

      if (routeId === 'sessions.timeline') {
        const rawIds = (url.searchParams.get('session_ids') || url.searchParams.get('session_id') || '')
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)
          .slice(0, 50)
        const gapMs = parseIntParam(url, 'gap_ms', 30 * 60_000, { min: 1_000, max: 24 * 60 * 60_000 })
        const segments = Object.fromEntries(rawIds.map(sid => [sid, []]))
        if (rawIds.length > 0) {
          for (const row of hostDb.querySessionSegments(rawIds, gapMs)) {
            if (!segments[row.session_id]) segments[row.session_id] = []
            segments[row.session_id].push(row)
          }
        }
        const flow = projectSessionFlow(hostDb.querySessionCalls(rawIds), { context: url.searchParams.get('context') === '1' })
        return sendJson(res, 200, { session_ids: rawIds, segments, flow }, cors)
      }

      if (routeId === 'sessions.handoff') {
        const lang = url.searchParams.get('lang') === 'en' ? 'en' : 'zh'
        const handoff = buildSessionHandoff(hostDb.db, routeParams.sessionId, {
          limit: url.searchParams.get('limit'), max_chars: url.searchParams.get('max_chars'), lang,
        })
        if (!handoff) return sendJson(res, 404, { error: 'Session not found' }, cors)
        return sendJson(res, 200, handoff, cors)
      }

      if (routeId === 'sessions.topicCandidates') {
        const targetId = routeParams.sessionId
        const allRows = hostDb.querySessionsView({ limit: 500 })
        const target = allRows.find(r => r.session_id === targetId)
        if (!target) return sendJson(res, 404, { error: 'Session not found' }, cors)
        const candidates = rankTopicCandidates({
          target,
          rows: allRows,
          lastActivityBefore: (sid, ts) => hostDb.lastSessionActivityBefore(sid, ts),
          limit: 6,
        })
        return sendJson(res, 200, {
          session_id: targetId,
          git_branch: hostDb.getSessionGitBranch(targetId),
          candidates,
        }, cors)
      }

      if (routeId === 'sessions.topicLink') {
        const sessionId = routeParams.sessionId
        const body = await readJsonBody(req)
        const parentSessionId = typeof body.parent_session_id === 'string' && body.parent_session_id.trim()
          ? body.parent_session_id.trim()
          : null
        if (parentSessionId === sessionId) {
          return sendJson(res, 400, { error: 'Cannot link a session to itself' }, cors)
        }
        const nowMs = now()
        const ev = {
          event_id: ulid(nowMs),
          trace_id: randomTraceId(),
          span_id: randomSpanId(),
          parent_span_id: null,
          link_confidence: 'exact',
          source_kind: 'yunna',
          source_app: 'yunna',
          origin_host: hostDb.hostId,
          session_id: sessionId,
          kind: 'session.topic.linked',
          actor: 'user',
          status: 'ok',
          ts_ms: nowMs,
          summary_text: parentSessionId ? `Linked to topic ${parentSessionId}` : 'Unlinked from topic',
          attrs_json: JSON.stringify({ parent_session_id: parentSessionId }),
        }
        hostDb.appendEventsBatch([ev])
        onEventsCommitted()
        return sendJson(res, 200, { ok: true, session_id: sessionId, parent_session_id: parentSessionId }, cors)
      }

      // 8. Events & FTS search
      if (routeId === 'events.search') {
        const q = (url.searchParams.get('q') || '').trim()
        const limit = parseIntParam(url, 'limit', 100, { min: 1, max: 500 })
        if (!q) return sendJson(res, 200, { events: [], total: 0 }, cors)
        const hits = enrichEventsAttribution(hostDb.searchEventsFts(q, limit))
        return sendJson(res, 200, { events: hits, total: hits.length }, cors)
      }

      if (routeId === 'events.list') {
        const limit = parseIntParam(url, 'limit', 150, { min: 1, max: 500 })
        const cursor = url.searchParams.get('cursor') || null
        const sourceApp = url.searchParams.get('source_app') || null
        const originHost = url.searchParams.get('origin_host') || null
        const sessionId = url.searchParams.get('session_id') || null
        const status = url.searchParams.get('status') || null
        const kind = url.searchParams.get('kind') || null

        const where = ["kind NOT LIKE 'gov.%'"]
        const params = []
        if (sourceApp) { where.push('source_app = ?'); params.push(sourceApp) }
        if (originHost) { where.push('+origin_host = ?'); params.push(originHost) } // + 号不走主机索引：走了要给整台机器的事件排序
        if (sessionId) { where.push('session_id = ?'); params.push(sessionId) }
        if (status) { where.push('status = ?'); params.push(status) }
        if (kind) { where.push('kind = ?'); params.push(kind) }
        if (cursor) {
          if (cursor.includes(':')) {
            const [rawTs, rawSeq] = cursor.split(':')
            const cursorTs = Number(rawTs)
            const cursorSeq = Number(rawSeq)
            if (Number.isFinite(cursorTs) && Number.isFinite(cursorSeq)) {
              where.push('(ts_ms < ? OR (ts_ms = ? AND seq < ?))')
              params.push(cursorTs, cursorTs, cursorSeq)
            }
          } else {
            const cursorSeq = Number(cursor)
            if (Number.isFinite(cursorSeq)) { where.push('seq < ?'); params.push(cursorSeq) }
          }
        }
        const rows = hostDb.db.prepare(`
          SELECT ${eventColsSql} FROM trace_events
          WHERE ${where.join(' AND ')}
          ORDER BY ts_ms DESC, seq DESC
          LIMIT ?
        `).all(...params, limit)
        const lastRow = rows.length === limit ? rows[rows.length - 1] : null
        const nextCursor = lastRow ? `${lastRow.ts_ms}:${lastRow.seq}` : null
        return sendJson(res, 200, { events: enrichEventsAttribution(rows), next_cursor: nextCursor }, cors)
      }

      // 9. Usage & Cache Analytics (two strictly separated ledgers + full-denominator cache hit rate)
      if (routeId === 'usage.summary') {
        const days = parseIntParam(url, 'days', 30, { min: 1, max: 365 })
        const projectId = url.searchParams.get('project_id') || null
        const sourceApp = url.searchParams.get('source_app') || null
        const lang = url.searchParams.get('lang') === 'en' ? 'en' : 'zh'
        return sendJson(res, 200, reuseSummary(`usage:${JSON.stringify([days, projectId, sourceApp, lang])}`, () => {
          const untilMs = now()
          const sinceMs = untilMs - days * 24 * 3_600_000
          return {
            days,
            since_ms: sinceMs,
            until_ms: untilMs,
            pricing_validated_at: pricingService?.getCatalog?.()?.validated_at ?? null,
            ...queryCacheAnalytics(hostDb, pricingService, { sinceMs, untilMs, projectId, sourceApp, resolveProject, lang }),
          }
        }), cors)
      }

      if (routeId === 'pricing.refresh') {
        const resRefresh = pricingService ? await pricingService.refresh({ force: true }) : { refreshed: false }
        return sendJson(res, 200, resRefresh, cors)
      }

      // 10. OTLP HTTP/JSON receiver (zero-proxy direct API / SDK ingestion)
      if (routeId === 'otlp.traces') {
        const payload = await readJsonBody(req)
        const normalized = normalizeOtlpTracesPayload(payload, {
          originHost: hostDb.hostId,
        })
        const ingested = ingestNormalized(hostDb, normalized)
        if (ingested.events.inserted > 0) onEventsCommitted()
        return sendJson(res, 200, {
          partialSuccess: {},
          ingested_events: ingested.events.inserted,
          ingested_links: ingested.links.inserted,
        }, cors)
      }

      // 11. Cross-device Tailscale Delta Sync (read-only event aggregation, no session leases)
      if (routeId === 'sync.status') {
        const cfg = readConfig(yunnaHome, { cached: true, now })
        const state = getSyncState ? getSyncState() : {}
        return sendJson(res, 200, {
          host_id: hostDb.hostId,
          role: cfg.sync?.role || 'standalone',
          hub_url: cfg.sync?.hub_url || null,
          has_token: Boolean(cfg.sync?.token),
          watermarks: syncEngine.getEffectiveWatermarks(),
          ...state,
        }, cors)
      }

      if (routeId === 'sync.now') {
        if (!onTriggerSyncNow) return sendJson(res, 400, { error: 'Sync loop not configured' }, cors)
        const result = await onTriggerSyncNow()
        return sendJson(res, 200, result, cors)
      }

      if (routeId === 'sync.handshake') {
        if (!isSyncAuthorized(req)) return sendJson(res, 401, { error: 'Invalid sync token' }, cors)
        const body = await readJsonBody(req)
        return sendJson(res, 200, syncEngine.handshake(body), cors)
      }

      if (routeId === 'sync.pull') {
        if (!isSyncAuthorized(req)) return sendJson(res, 401, { error: 'Invalid sync token' }, cors)
        const body = req.method === 'POST' ? await readJsonBody(req) : {}
        let cursors = body.cursors || {}
        const rawCursors = url.searchParams.get('cursors')
        if (rawCursors && req.method === 'GET') {
          try {
            const parsed = JSON.parse(rawCursors)
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              return sendJson(res, 400, { error: 'cursors must be a JSON object', code: 'YUNNA_SYNC_INVALID_CURSOR' }, cors)
            }
            cursors = parsed
          } catch (err) {
            return sendJson(res, 400, {
              error: `Invalid cursors JSON: ${err instanceof Error ? err.message : String(err)}`,
              code: 'YUNNA_SYNC_INVALID_CURSOR',
            }, cors)
          }
        }
        const limit = parseIntParam(url, 'limit', body.limit ?? 500, { min: 1, max: 2000 })
        const includeLinks = !['0', 'leases'].includes(url.searchParams.get('include_state') ?? '')
        const delta = syncEngine.pullDelta({ cursors, limit, includeLinks })
        const acceptGzip = String(req.headers['accept-encoding'] || '').includes('gzip')
        if (acceptGzip) {
          const gz = await gzipJson(delta)
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', ...cors })
          return res.end(gz)
        }
        return sendJson(res, 200, delta, cors)
      }

      if (routeId === 'sync.push') {
        if (!isSyncAuthorized(req)) return sendJson(res, 401, { error: 'Invalid sync token' }, cors)
        const raw = await readRawBody(req)
        const payload = await decodeSyncBody(raw, req.headers['content-encoding'])
        const applied = await syncEngine.applyIncomingDelta(payload.events ?? [], {
          peerHost: payload.peer_host ?? null,
          traceLinks: Array.isArray(payload.trace_links) ? payload.trace_links : [],
        })
        return sendJson(res, 200, applied, cors)
      }

      // 12. Static frontend SPA hosting
      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        return await serveStatic(req, res, pathname)
      }

      return sendJson(res, 404, { error: `Route not found: ${req.method} ${pathname}` }, cors)
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500
      return sendJson(res, status, { error: err?.message || 'Internal Server Error', code: err?.code }, cors)
    }
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res)
  })

  let activePort = port

  async function listenOnce(candidatePort) {
    await new Promise((resolve, reject) => {
      const onErr = err => { server.off('listening', onOk); reject(err) }
      const onOk = () => { server.off('error', onErr); resolve() }
      server.once('error', onErr)
      server.once('listening', onOk)
      server.listen(candidatePort, bindHost)
    })
    const addr = server.address()
    activePort = typeof addr === 'object' && addr ? addr.port : candidatePort
    return {
      host: bindHost,
      port: activePort,
      url: `http://${bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost}:${activePort}`,
    }
  }

  async function listen() {
    const maxAttempts = autoRetryPort && port > 0 ? 20 : 1
    let lastErr = null
    for (let i = 0; i < maxAttempts; i += 1) {
      try {
        return await listenOnce(port + i)
      } catch (err) {
        lastErr = err
        if (err?.code !== 'EADDRINUSE' || i === maxAttempts - 1) throw err
      }
    }
    throw lastErr
  }

  async function close() {
    sseHub.close()
    const closed = new Promise(resolve => server.close(() => resolve()))
    server.closeAllConnections() // 不等进行中的请求：机队探测要好几秒，桌面壳退出时只等 2 秒
    await closed
  }

  return {
    server,
    sseHub,
    syncEngine,
    onEventsCommitted,
    listen,
    close,
  }
}
