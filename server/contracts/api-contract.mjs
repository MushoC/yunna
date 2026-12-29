// Single source of truth for Yunna HTTP & SSE API routes and response boundary contracts.
// Consumed by:
//   1. server/server.mjs (route matching & auth policy)
//   2. src/lib/stream-client.ts (typed client paths & runtime boundary assertions)
//   3. scripts/verify-pipelines.mjs (100% route contract verification)

/** @param {unknown} v @returns {v is Record<string, any>} */
export function isRecord(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

/** @param {string} routeId @param {string} reason @returns {never} */
function contractFail(routeId, reason) {
  /** @type {Error & { code?: string }} */
  const err = new Error(`YUNNA_CONTRACT_VIOLATION [${routeId}]: ${reason}`)
  err.code = 'YUNNA_CONTRACT_VIOLATION'
  throw err
}

/** @param {unknown} cond @param {string} routeId @param {string} reason */
function expect(cond, routeId, reason) {
  if (!cond) contractFail(routeId, reason)
}

export const SSE_TRACE_EVENT_NAME = 'trace_event'

export const API_PATHS = Object.freeze({
  health: '/api/v1/health',
  upgrade: '/api/v1/upgrade',
  stream: '/api/v1/stream',
  config: '/api/v1/config',
  collectorsDetect: '/api/v1/collectors/detect',
  collectorsRescan: '/api/v1/collectors/rescan',
  tailscaleStatus: '/api/v1/tailscale/status',
  tailscalePair: '/api/v1/tailscale/pair',
  boardSummary: '/api/v1/board/summary',
  fleet: '/api/v1/fleet',
  sessions: '/api/v1/sessions',
  sessionsTimeline: '/api/v1/sessions/timeline',
  eventsSearch: '/api/v1/events/search',
  events: '/api/v1/events',
  usageSummary: '/api/v1/usage/summary',
  pricingRefresh: '/api/v1/pricing/refresh',
  otlpTraces: '/v1/traces',
  otlpTracesAlias: '/api/v1/otlp/traces',
  syncStatus: '/api/v1/sync/status',
  syncNow: '/api/v1/sync/now',
  syncHandshake: '/api/v1/sync/handshake',
  syncPull: '/api/v1/sync/pull',
  syncPush: '/api/v1/sync/push',
})

export const HANDOFF_LIMITS = Object.freeze({ min: 256, max: 4000, recent: 6, maxRecent: 12 })

/** @param {string} sessionId */
export function sessionHandoffPath(sessionId) {
  return `${API_PATHS.sessions}/${encodeURIComponent(sessionId)}/handoff`
}

/** @param {string} sessionId */
export function sessionTopicCandidatesPath(sessionId) {
  return `/api/v1/sessions/${encodeURIComponent(sessionId)}/topic-candidates`
}

/** @param {string} sessionId */
export function sessionTopicLinkPath(sessionId) {
  return `/api/v1/sessions/${encodeURIComponent(sessionId)}/topic-link`
}

/**
 * Canonical route contract table.
 * auth values:
 *   - 'public'           : always allowed (e.g. /api/v1/health)
 *   - 'local_or_hub'     : loopback always allowed; remote allowed only in hub mode with a valid sync token (any method)
 *   - 'loopback'         : local socket and same origin only. Sync tokens never authorize upgrades.
 *   - 'sync_token'       : requires valid sync token (or loopback when no token configured)
 */
export const API_ROUTES = Object.freeze([
  {
    id: 'health',
    methods: ['GET'],
    path: API_PATHS.health,
    auth: 'public',
    validateResponse(d) {
      expect(isRecord(d) && d.ok === true && d.service === 'yunna' && typeof d.host_id === 'string' && typeof d.events_count === 'number', 'health', 'expected { ok:true, service:"yunna", host_id, events_count }')
    },
  },
  {
    id: 'upgrade.status',
    methods: ['GET'],
    path: API_PATHS.upgrade,
    auth: 'loopback',
    validateResponse(d) {
      expect(isRecord(d) && typeof d.current === 'string' && (d.latest === null || typeof d.latest === 'string') &&
        typeof d.available === 'boolean' && typeof d.code === 'string', 'upgrade.status', 'expected release status')
    },
  },
  {
    id: 'upgrade.install',
    methods: ['POST'],
    path: API_PATHS.upgrade,
    auth: 'loopback',
    validateResponse(d) {
      expect(isRecord(d) && typeof d.ok === 'boolean' && typeof d.code === 'string', 'upgrade.install', 'expected { ok, code }')
    },
  },
  {
    id: 'stream',
    methods: ['GET'],
    path: API_PATHS.stream,
    auth: 'local_or_hub',
    isSse: true,
    validateResponse() {},
  },
  {
    id: 'config.get',
    methods: ['GET'],
    path: API_PATHS.config,
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && typeof d.host_id === 'string' && isRecord(d.config) && Array.isArray(d.collectors) &&
        Array.isArray(d.providers) && d.providers.every(p => isRecord(p) && typeof p.id === 'string' && typeof p.enabled === 'boolean'), 'config.get', 'expected { host_id, config, collectors[], providers[] }')
    },
  },
  {
    id: 'config.put',
    methods: ['PUT'],
    path: API_PATHS.config,
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && d.ok === true && isRecord(d.config), 'config.put', 'expected { ok:true, config }')
    },
  },
  {
    id: 'collectors.detect',
    methods: ['GET'],
    path: API_PATHS.collectorsDetect,
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && Array.isArray(d.collectors), 'collectors.detect', 'expected { collectors[] }')
    },
  },
  {
    id: 'collectors.rescan',
    methods: ['POST'],
    path: API_PATHS.collectorsRescan,
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && d.ok === true, 'collectors.rescan', 'expected { ok:true }')
    },
  },
  {
    id: 'tailscale.status',
    methods: ['GET'],
    path: API_PATHS.tailscaleStatus,
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && typeof d.available === 'boolean' && typeof d.running === 'boolean' && typeof d.current_role === 'string', 'tailscale.status', 'expected { available, running, current_role }')
    },
  },
  {
    id: 'tailscale.pair',
    methods: ['POST'],
    path: API_PATHS.tailscalePair,
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && d.ok === true && typeof d.role === 'string', 'tailscale.pair', 'expected { ok:true, role }')
    },
  },
  {
    id: 'board.summary',
    methods: ['GET'],
    path: API_PATHS.boardSummary,
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && Array.isArray(d.topics) && Array.isArray(d.projects) && Array.isArray(d.known_hosts) && isRecord(d.totals), 'board.summary', 'expected { topics[], projects[], known_hosts[], totals }')
    },
  },
  {
    id: 'fleet.status',
    methods: ['GET'],
    path: API_PATHS.fleet,
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && Number.isFinite(d.observed_ms) &&
        Array.isArray(d.devices) && d.devices.every(node => isRecord(node) && typeof node.id === 'string'
          && typeof node.online === 'boolean' && Array.isArray(node.inventory) && Array.isArray(node.releases)
          && (node.eta_s === null || Number.isFinite(node.eta_s))) &&
        Array.isArray(d.pools) && d.pools.every(p => isRecord(p) && ['colab', 'flow'].includes(p.id) && typeof p.online === 'boolean') &&
        Array.isArray(d.services) && d.services.every(s => isRecord(s) && ['cloud','studio'].includes(s.layer)
          && typeof s.id === 'string' && typeof s.online === 'boolean'
          && (s.kind !== 'sandbox' || !('balance' in s || 'balance_credits' in s || 'balance_ccu' in s))) &&
        isRecord(d.layers) && ['personal','cloud','studio'].every(layer => Array.isArray(d.layers[layer])
          && d.layers[layer].every(id => typeof id === 'string')) &&
        Array.isArray(d.projects) && d.projects.every(p => isRecord(p) && typeof p.project_id === 'string' && Array.isArray(p.domains)) &&
        Array.isArray(d.archive_candidates) && (d.archive_prompt === null || typeof d.archive_prompt === 'string') &&
        isRecord(d.recommendation) && Array.isArray(d.recommendation.candidates) && Array.isArray(d.recommendation.excluded) &&
        Number.isFinite(d.reclaim_bytes) && (d.cleanup_prompt === null || typeof d.cleanup_prompt === 'string'),
      'fleet.status', 'expected opted-in layers, projects, route and manifests')
    },
  },
  {
    id: 'sessions.list',
    methods: ['GET'],
    path: API_PATHS.sessions,
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && typeof d.host_id === 'string' && Array.isArray(d.sessions), 'sessions.list', 'expected { host_id, sessions[] }')
    },
  },
  {
    id: 'sessions.timeline',
    methods: ['GET'],
    path: API_PATHS.sessionsTimeline,
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && Array.isArray(d.session_ids) && isRecord(d.segments) && isRecord(d.flow), 'sessions.timeline', 'expected { session_ids[], segments, flow }')
    },
  },
  {
    id: 'sessions.handoff',
    methods: ['GET'],
    pattern: /^\/api\/v1\/sessions\/([^/]+)\/handoff$/,
    paramNames: ['sessionId'],
    auth: 'local_or_hub',
    validateResponse(d) {
      const optional = v => v === null || typeof v === 'string'
      const item = v => isRecord(v) && Number.isFinite(v.ts_ms) && typeof v.text === 'string' && typeof v.kind === 'string'
      expect(isRecord(d) && ['session_id', 'origin_host', 'source_app', 'goal', 'prompt'].every(k => typeof d[k] === 'string' && d[k])
        && d.prompt.length <= HANDOFF_LIMITS.max && typeof d.truncated === 'boolean'
        && ['project_id', 'git_branch', 'worktree', 'last_tool', 'last_path'].every(k => optional(d[k]))
        && Number.isFinite(d.started_ms) && Number.isFinite(d.last_ms) && d.last_ms >= d.started_ms
        && Array.isArray(d.progress) && d.progress.length <= HANDOFF_LIMITS.maxRecent && d.progress.every(item)
        && Array.isArray(d.errors) && d.errors.length <= 3 && d.errors.every(item),
      'sessions.handoff', 'expected session metadata, bounded progress, errors and prompt')
    },
  },
  {
    id: 'sessions.topicCandidates',
    methods: ['GET'],
    pattern: /^\/api\/v1\/sessions\/([^/]+)\/topic-candidates$/,
    paramNames: ['sessionId'],
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && typeof d.session_id === 'string' && Array.isArray(d.candidates), 'sessions.topicCandidates', 'expected { session_id, candidates[] }')
    },
  },
  {
    id: 'sessions.topicLink',
    methods: ['POST'],
    pattern: /^\/api\/v1\/sessions\/([^/]+)\/topic-link$/,
    paramNames: ['sessionId'],
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && d.ok === true && typeof d.session_id === 'string', 'sessions.topicLink', 'expected { ok:true, session_id }')
    },
  },
  {
    id: 'events.search',
    methods: ['GET'],
    path: API_PATHS.eventsSearch,
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && Array.isArray(d.events) && typeof d.total === 'number', 'events.search', 'expected { events[], total }')
    },
  },
  {
    id: 'events.list',
    methods: ['GET'],
    path: API_PATHS.events,
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && Array.isArray(d.events) && (d.next_cursor === null || typeof d.next_cursor === 'string'), 'events.list', 'expected { events[], next_cursor }')
    },
  },
  {
    id: 'usage.summary',
    methods: ['GET'],
    path: API_PATHS.usageSummary,
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(
        isRecord(d)
          && isRecord(d.totals)
          && typeof d.totals.calls === 'number'
          && typeof d.totals.api_cost_usd === 'number'
          && typeof d.totals.sub_cost_usd === 'number'
          && Array.isArray(d.by_day)
          && Array.isArray(d.by_model_family)
          && Array.isArray(d.by_tool),
        'usage.summary',
        'expected { totals: { calls, api_cost_usd, sub_cost_usd, ... }, by_day[], by_model_family[], by_tool[] }'
      )
    },
  },
  {
    id: 'pricing.refresh',
    methods: ['POST'],
    path: API_PATHS.pricingRefresh,
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && typeof d.refreshed === 'boolean', 'pricing.refresh', 'expected { refreshed: boolean }')
    },
  },
  {
    id: 'otlp.traces',
    methods: ['POST'],
    paths: [API_PATHS.otlpTraces, API_PATHS.otlpTracesAlias],
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && typeof d.ingested_events === 'number' && typeof d.ingested_links === 'number', 'otlp.traces', 'expected { ingested_events, ingested_links }')
    },
  },
  {
    id: 'sync.status',
    methods: ['GET'],
    path: API_PATHS.syncStatus,
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && typeof d.host_id === 'string' && typeof d.role === 'string' && isRecord(d.watermarks), 'sync.status', 'expected { host_id, role, watermarks }')
    },
  },
  {
    id: 'sync.now',
    methods: ['POST'],
    path: API_PATHS.syncNow,
    auth: 'local_or_hub',
    validateResponse(d) {
      expect(isRecord(d) && typeof d.ok === 'boolean', 'sync.now', 'expected { ok: boolean }')
    },
  },
  {
    id: 'sync.handshake',
    methods: ['POST'],
    path: API_PATHS.syncHandshake,
    auth: 'sync_token',
    validateResponse(d) {
      expect(isRecord(d) && typeof d.host === 'string' && isRecord(d.cursors), 'sync.handshake', 'expected { host, cursors }')
    },
  },
  {
    id: 'sync.pull',
    methods: ['GET', 'POST'],
    path: API_PATHS.syncPull,
    auth: 'sync_token',
    validateResponse(d) {
      expect(isRecord(d) && d.ok === true && Array.isArray(d.events), 'sync.pull', 'expected { ok:true, events[] }')
    },
  },
  {
    id: 'sync.push',
    methods: ['POST'],
    path: API_PATHS.syncPush,
    auth: 'sync_token',
    validateResponse(d) {
      expect(isRecord(d) && typeof d.inserted === 'number' && typeof d.ignored === 'number', 'sync.push', 'expected { inserted, ignored }')
    },
  },
])

const ROUTES_BY_ID = new Map(API_ROUTES.map(r => [r.id, r]))

/**
 * Match an HTTP request method + pathname against the single route contract table.
 * @param {string | undefined} method
 * @param {string} pathname
 * @returns {{ route: (typeof API_ROUTES)[number], params: Record<string, string> } | null}
 */
export function matchApiRoute(method, pathname) {
  const m = String(method || '').toUpperCase()
  for (const route of API_ROUTES) {
    if (!route.methods.includes(m)) continue
    if ('path' in route && route.path === pathname) {
      return { route, params: {} }
    }
    if ('paths' in route && Array.isArray(route.paths) && /** @type {readonly string[]} */ (route.paths).includes(pathname)) {
      return { route, params: {} }
    }
    if ('pattern' in route && route.pattern instanceof RegExp) {
      const match = pathname.match(route.pattern)
      if (match) {
        /** @type {Record<string, string>} */
        const params = {}
        const names = route.paramNames || []
        names.forEach((name, idx) => {
          params[name] = decodeURIComponent(match[idx + 1] ?? '')
        })
        return { route, params }
      }
    }
  }
  return null
}

/**
 * Validate a decoded JSON response against the canonical route contract.
 * Throws `YUNNA_CONTRACT_VIOLATION` on drift (never returns null).
 * @param {string} routeId
 * @param {unknown} payload
 */
export function assertRouteResponse(routeId, payload) {
  const route = ROUTES_BY_ID.get(routeId)
  if (!route) contractFail(routeId, 'unknown route id')
  route.validateResponse(payload)
  return payload
}

/**
 * Runtime guard for a TraceEventRow frame received over SSE.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isTraceEventEnvelope(value) {
  return isRecord(value)
    && typeof value.event_id === 'string'
    && typeof value.kind === 'string'
    && typeof value.ts_ms === 'number'
}
