export declare const SSE_TRACE_EVENT_NAME: 'trace_event'

export declare const API_PATHS: Readonly<{
  health: '/api/v1/health'
  upgrade: '/api/v1/upgrade'
  stream: '/api/v1/stream'
  config: '/api/v1/config'
  collectorsDetect: '/api/v1/collectors/detect'
  collectorsRescan: '/api/v1/collectors/rescan'
  tailscaleStatus: '/api/v1/tailscale/status'
  tailscalePair: '/api/v1/tailscale/pair'
  boardSummary: '/api/v1/board/summary'
  fleet: '/api/v1/fleet'
  sessions: '/api/v1/sessions'
  sessionsTimeline: '/api/v1/sessions/timeline'
  eventsSearch: '/api/v1/events/search'
  events: '/api/v1/events'
  usageSummary: '/api/v1/usage/summary'
  pricingRefresh: '/api/v1/pricing/refresh'
  otlpTraces: '/v1/traces'
  otlpTracesAlias: '/api/v1/otlp/traces'
  syncStatus: '/api/v1/sync/status'
  syncNow: '/api/v1/sync/now'
  syncHandshake: '/api/v1/sync/handshake'
  syncPull: '/api/v1/sync/pull'
  syncPush: '/api/v1/sync/push'
}>

export interface ApiRouteContract {
  id: string
  methods: readonly string[]
  path?: string
  paths?: readonly string[]
  pattern?: RegExp
  paramNames?: readonly string[]
  auth: 'loopback' | 'public' | 'local_or_hub' | 'sync_token'
  isSse?: boolean
  validateResponse: (data: unknown) => void
}

export declare const API_ROUTES: readonly ApiRouteContract[]
export declare function matchApiRoute(
  method: string | undefined,
  pathname: string,
): { route: ApiRouteContract; params: Record<string, string> } | null
export declare function isRecord(v: unknown): v is Record<string, unknown>
export declare const HANDOFF_LIMITS: Readonly<{ min: number; max: number; recent: number; maxRecent: number }>
export declare function sessionHandoffPath(sessionId: string): string
export declare function sessionTopicCandidatesPath(sessionId: string): string
export declare function sessionTopicLinkPath(sessionId: string): string
export declare function assertRouteResponse<T = Record<string, unknown>>(routeId: string, payload: unknown): T
export declare function isTraceEventEnvelope(value: unknown): value is Record<string, unknown> & {
  event_id: string
  kind: string
  ts_ms: number
}
