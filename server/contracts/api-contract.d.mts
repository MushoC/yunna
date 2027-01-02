export declare const SSE_TRACE_EVENT_NAME: 'trace_event'
export declare const SSE_HEARTBEAT_EVENT_NAME: 'heartbeat'
export declare const SSE_RESYNC_EVENT_NAME: 'resync.required'
export declare const SSE_CONNECTED_EVENT_NAME: 'connected'
export declare const SSE_QUOTA_UPDATED_EVENT_NAME: 'quota.updated'

export interface QuotaProviderSpec {
  id: string
  cliName: string
  source: 'cli' | 'auto'
  sourceApps: readonly string[]
  vendors: readonly string[]
  displayWindow: 'weekly' | 'monthly'
  weeklyLabel: string
  weeklyMinutes: number | null
}
export declare const SUBSCRIPTION_QUOTA_PROVIDERS: readonly QuotaProviderSpec[]
export type QuotaErrorCode = 'not_installed' | 'logged_out' | 'timeout' | 'no_windows' | 'probe_failed' | 'disabled'
export interface QuotaWindow {
  key: string | null
  label: string | null
  used_percent: number
  window_minutes: number | null
  resets_at: string | null
  expired: boolean
}
export declare function isWeeklyWindow(window: QuotaWindow, spec: QuotaProviderSpec): boolean
export declare function pickWeeklyWindow(windows: readonly QuotaWindow[], spec: QuotaProviderSpec, nowMs: number): QuotaWindow | null
export declare function pickDisplayWindow(windows: readonly QuotaWindow[], spec: QuotaProviderSpec, nowMs: number): (QuotaWindow & { period?: 'monthly' | '5h' }) | null
export interface SubscriptionQuotaEntry {
  provider: string
  status: 'pending' | 'disabled' | 'ok' | 'error'
  windows: QuotaWindow[]
  stale: boolean
  expired: boolean
  refreshing: boolean
  plan: string | null
  source: string | null
  auth_status?: 'logged_out'
  error_code: QuotaErrorCode | null
  detail: string | null
  fetched_at_ms: number | null
  snapshot_age_ms: number | null
  window_start_ms: number
  window_kind: 'reset_aligned' | 'rolling_7d'
  weekly_est_usd: number | null
  weekly_calls: number
  weekly_unpriced_calls: number
}
export interface SubscriptionQuotaSnapshot {
  host_id: string
  usage_scope: 'synced_hosts'
  observed_at_ms: number
  snapshot_age_ms: number | null
  expired: boolean
  disabled: boolean
  providers: SubscriptionQuotaEntry[]
}

export type RetentionMode = 'ledger_only' | 'cold_archive'
export type UiAssetPack = 'braun' | 'te' | 'vector'
export type MusePhase = 'active' | 'idle' | 'paused' | 'unavailable'
export type CausalState = 'running' | 'awaiting_owner' | 'long_compute' | 'interrupted' | 'idle'
export type PresenceMood = 'idle' | 'focused' | 'awaiting' | 'heavy_compute' | 'alert'

export declare const RETENTION_MODES: readonly RetentionMode[]
export declare const UI_ASSET_PACKS: readonly UiAssetPack[]
export declare const MUSE_PHASES: readonly MusePhase[]
export declare const CAUSAL_STATES: readonly CausalState[]
export declare const PRESENCE_MOODS: readonly PresenceMood[]

export interface UiPreferences {
  safety_line_pct: number
  allow_apple_swap: boolean
  apple_swap_max_gb: number
  asset_pack: UiAssetPack
}

export interface MuseStatus {
  available: boolean
  paused: boolean
  phase: MusePhase
  active_run_id: string | null
  latest_run_title: string | null
  latest_run_status: string | null
  shown_count: number
  active_providers: number
  updated_at: string | null
  showcase_available: boolean
}

export interface PresenceSnapshot {
  ok: true
  host_id: string
  observed_ms: number
  active_agents: number
  awaiting_owner: number
  long_compute: number
  interrupted: number
  cache_bust_sessions: number
  primary_compute_target: string | null
  mood: PresenceMood
}

export interface LedgerStatusResponse {
  ok: true
  mode: RetentionMode
  hot_days: number
  db_bytes: number
  wal_bytes: number
  total_events: number
  hot_events: number
  prunable_events: number
  source_files_count: number
  cold_archives_count: number
  cold_archives_bytes: number
}

export interface LedgerCompactResponse {
  ok: true
  mode: RetentionMode
  hot_days: number
  before_bytes: number
  after_bytes: number
  pruned_events: number
  archived_events: number
  compressed_rows: number
  archive_files: string[]
}

export declare const API_PATHS: Readonly<{
  health: '/api/v1/health'
  presence: '/api/v1/presence'
  upgrade: '/api/v1/upgrade'
  stream: '/api/v1/stream'
  config: '/api/v1/config'
  ledgerStatus: '/api/v1/ledger/status'
  ledgerCompact: '/api/v1/ledger/compact'
  collectorsDetect: '/api/v1/collectors/detect'
  collectorsRescan: '/api/v1/collectors/rescan'
  tailscaleStatus: '/api/v1/tailscale/status'
  tailscalePair: '/api/v1/tailscale/pair'
  boardSummary: '/api/v1/board/summary'
  subscriptionQuota: '/api/v1/quota/subscriptions'
  subscriptionQuotaRefresh: '/api/v1/quota/subscriptions/refresh'
  fleet: '/api/v1/fleet'
  storageAudit: '/api/v1/fleet/storage-audit'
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
  museStatus: '/api/v1/muse/status'
  musePause: '/api/v1/muse/pause'
  museOpen: '/api/v1/muse/open'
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

export type StorageKind = 'apps' | 'dev' | 'personal' | 'projects' | 'other'
type StorageItem = { id: string; path: string; bytes: number }
export type StorageProject = StorageItem & {
  project_id: string; zone: 'hot' | 'local'; other_volume: boolean; last_commit_ms: number | null; last_session_ms: number | null
  idle_days: number | null; git_dirty: boolean | null; git_unpushed: boolean | null; active_session: boolean
  in_mutagen: boolean | null; build_bytes: number; build_ratio: number | null; transfer_bytes: number
  blocked: boolean; reasons: string[]
}
export type CleanupItem = StorageItem & { kind: string; risk: 'safe_cache' | 'rebuildable_deps'; impact: string }
export type ColdItem = StorageItem & { project_id: string; file_count: number }
export interface StorageAudit {
  host: string
  observed_ms: number | null
  status: 'not_scanned' | 'unsupported_os' | 'unreachable' | 'timeout' | 'ready'
  warnings: string[]
  complete: boolean
  volume: { total_bytes: number; used_bytes: number; free_bytes: number } | null
  snapshots: number | null
  largest: { kind: StorageKind; path: string; bytes: number }[]
  categories: { kind: StorageKind; bytes: number }[]
  projects: StorageProject[]
  cleanup: CleanupItem[]
  cold: ColdItem[]
  warm_archive: null | { status: 'invalid_config' } | {
    status: 'missing' | 'unavailable' | 'not_mounted' | 'ready'
    path: string; host: string; require_mount: boolean; mounted: boolean; free_bytes: number | null; total_bytes: number | null
  }
}
export type StorageTotals = { reclaim_bytes: number; transfer_bytes: number; archive_bytes: number }
export declare function hasWarmCapacity(target: StorageAudit['warm_archive'], transferBytes: number): boolean
export declare function storageSelection(audit: StorageAudit, ids: string[]): StorageTotals & {
  issue: 'invalid_selection' | 'project_blocked' | 'insufficient_space' | 'overlap' | null
}
