// Lightweight REST + SSE client for Yunna.
// Consumes the shared route & boundary contract from server/contracts/api-contract.mjs.

import {
  API_PATHS,
  SSE_CONNECTED_EVENT_NAME,
  SSE_HEARTBEAT_EVENT_NAME,
  SSE_QUOTA_UPDATED_EVENT_NAME,
  SSE_RESYNC_EVENT_NAME,
  SSE_TRACE_EVENT_NAME,
  type CausalState,
  type LedgerCompactResponse,
  type LedgerStatusResponse,
  type MusePhase,
  type MuseStatus,
  type PresenceMood,
  type PresenceSnapshot,
  type RetentionMode,
  type StorageAudit,
  type StorageTotals,
  type SubscriptionQuotaSnapshot,
  type UiAssetPack,
  type UiPreferences,
  assertRouteResponse,
  isRecord,
  isTraceEventEnvelope,
  sessionHandoffPath,
  sessionTopicCandidatesPath,
  sessionTopicLinkPath,
} from '../../server/contracts/api-contract.mjs'
import type { Locale } from './locale.ts'

export type {
  CausalState,
  LedgerCompactResponse,
  LedgerStatusResponse,
  MusePhase,
  MuseStatus,
  PresenceMood,
  PresenceSnapshot,
  RetentionMode,
  SubscriptionQuotaSnapshot,
  UiAssetPack,
  UiPreferences,
}

export type PageId = 'board' | 'events' | 'usage' | 'settings'

export interface EventFocus {
  session_id: string
  title: string
  until_ms: number | null
}

export interface CollectorRootInfo {
  path: string
  label: string
  exists: boolean
  recentFiles: number | null
}

export interface CollectorInfo {
  id: string
  name: string
  vendor: string
  kind: 'jsonl' | 'custom'
  source_app: string
  description: string
  found: boolean
  enabled: boolean
  roots: CollectorRootInfo[]
}

export interface CustomNode {
  id: string
  label: string
  layer: 'cloud' | 'studio'
}

export interface ProviderChoice {
  id: string
  label: string
  layer: 'personal' | 'cloud' | 'studio'
  host?: string
  independent: boolean
  detected: boolean
  enabled: boolean
}

export interface ReleaseStatus {
  current: string
  latest: string | null
  available: boolean
  code: string
}

export interface YunnaConfigResponse {
  version: string
  local: boolean
  providers: ProviderChoice[]
  provider_error: string | null
  host_id: string
  config: {
    schema_version: number
    onboarding_completed: boolean
    enabled_collectors: Record<string, boolean> | null
    enabled_providers: Record<string, boolean>
    custom_nodes: CustomNode[]
    sync: {
      role: 'standalone' | 'hub' | 'spoke'
      hub_url: string | null
      has_token: boolean
      token_preview: string | null
      interval_ms: number
    }
    api_proxy: {
      enabled: boolean
    }
    retention?: {
      mode: RetentionMode
      hot_days: number
    }
    ui?: UiPreferences
  }
  collectors: CollectorInfo[]
}

export interface WaveformBucket {
  index: number
  start_ms: number
  end_ms: number
  total: number
  by_tool: Record<string, number>
}

export interface CacheBustInfo {
  prev_hit_rate: number
  curr_hit_rate: number
  drop_pp: number
  ts_ms: number
}

export interface TopicSlice {
  session_id: string
  parent_session_id: string | null
  project_id: string | null
  title: string
  source_app: string
  origin_host: string
  state: 'active' | 'idle' | 'error' | 'archived'
  causal_state?: CausalState
  freshness_phi?: number
  cache_bust?: CacheBustInfo | null
  teleport_cmd?: string
  first_event_ms: number
  last_event_ms: number
  tokens_in?: number
  tokens_out?: number
  tokens_cache_rd?: number
  tokens_cache_wr?: number
  api_cost_usd: number
  sub_cost_usd: number
  cache_hit_rate: number | null
  manually_linked: boolean
}

export interface BoardTopic {
  topic_id: string
  title: string
  project_id: string | null
  cwd: string | null
  state: 'active' | 'idle' | 'error' | 'archived'
  causal_state?: CausalState
  freshness_phi?: number
  cache_bust?: CacheBustInfo | null
  teleport_cmd?: string
  latest_session_id?: string
  session_count: number
  cross_device: boolean
  cross_tool: boolean
  hosts: string[]
  tools: string[]
  first_event_ms: number
  last_event_ms: number
  api_cost_usd: number
  sub_cost_usd: number
  tokens_in: number
  tokens_out: number
  tokens_cache_rd: number
  tokens_cache_wr: number
  cache_hit_rate: number | null
  slices: TopicSlice[]
}

export interface BoardProject {
  project_id: string | null
  name: string
  session_count: number
  active_count: number
  hosts: string[]
  tools: string[]
  api_cost_usd: number
  sub_cost_usd: number
  last_event_ms: number
}

export interface BoardSummary {
  generated_ms: number
  host_id: string
  known_hosts: string[]
  window_hours: number
  totals: {
    topics: number
    sessions: number
    active_sessions: number
    cross_device_topics: number
    total_tokens: number
    api_cost_usd: number
    sub_cost_usd: number
    cache_hit_rate: number | null
    net_savings_usd: number | null
  }
  waveform: WaveformBucket[]
  projects: BoardProject[]
  topics: BoardTopic[]
}

export type Workload = 'code_review' | 'cpu_build' | 'video_encode' | 'blender_3d' | 'cuda_12g' | 'cloud_gpu_24g_plus' | 'veo_video'

export interface FleetDevice {
  id: string
  label: string
  role: string
  os: 'macos' | 'windows'
  local: boolean
  online: boolean
  reason: string | null
  state: 'idle' | 'active' | 'busy' | 'owner_gaming_or_active' | 'releasing' | 'offline' | 'unknown'
  ram_total_gb: number | null
  ram_free_gb: number | null
  memory_free_pct: number | null
  swap_used_gb: number | null
  locked: boolean | null
  gpu: { name: string; free_gb: number; total_gb: number; utilization_pct: number | null } | null
  disks: { mount: string; total_gb: number; free_gb: number }[]
  models: { name: string; size_gb: number; state: string; unload_in_s: number | null }[]
  processes: { name: string; pid: number; workload: string; ram_gb: number | null; vram_gb: number | null; cpu_pct: number | null; on_gpu?: boolean }[]
  sessions: { source_app: string; project_id: string | null; last_ms: number }[]
  releases: { name: string; eta_s: number; source: string; ram_gb: number | null; vram_gb: number | null }[]
  jobs?: DeviceJob[]
  eta_s: number | null
  inventory: { kind: string; path: string; bytes: number; repo: string | null }[]
  inventory_complete: boolean
  reclaim_bytes: number
  cleanup_prompt: string | null
}

export interface DeviceJob { // Reported by an agent, or a heavy program that runs now
  workload: string
  project_id: string | null
  pid?: number | null
  start_ms: number
  end_ms: number
  state: 'running' | 'done' | 'failed'
  eta_s: number | null
}

export interface SessionTimeline {
  segments: Record<string, { start_ms: number; end_ms: number; events: number }[]>
  flow: Record<string, {
    calls: number
    compactions: number
    peak_tokens: number
    agents: { start_ms: number; end_ms: number; calls: number }[]
    compaction_ms?: number[]
    context?: [ts_ms: number, tokens: number][]
  }>
}

export type BridgeClient = 'claude' | 'codex'
export interface CloudAccess {
  cli: Record<string, boolean | null>
  plugins: Record<'colab' | 'flow', boolean | null>
  configured: Record<BridgeClient, boolean | null>
  ls_online: boolean
  colab_profile_supported: boolean | null
}

export interface CloudPool {
  id: 'colab' | 'flow'
  label: string
  online: boolean
  source: 'cli' | 'ledger' | 'unverified'
  balance_ccu?: number | null
  balance_credits?: number | null
  active_sessions?: number | null
  burn_rate_ccu_per_hour?: number | null
  active_hardware?: string[]
  safe_watermark: number
  last_checked_at: string | null
  binding: {
    mode: 'adc' | 'oauth2' | 'profile' | 'unbound' | 'invalid'
    profile: string | null
    status: 'ready' | 'unbound' | 'invalid' | 'unsupported' | 'cli_missing' | 'unverified'
  }
  last_spent_at?: string | null
  skip_preflight: boolean
  postflight_confirmed: boolean
  cold_start_s: number | null
  jobs?: DeviceJob[]
}

export interface FleetProject {
  project_id: string
  code_port: string | null
  domains: string[]
}

export interface FleetService extends CustomNode {
  kind: 'sandbox' | 'port' | 'egress' | 'storage' | 'images' | 'extension' | 'tripo' | 'custom'
  online: boolean
  jobs?: DeviceJob[]
  host?: string
  host_sessions?: number
  limited?: boolean
  capabilities?: { cloud: boolean; ultrareview: boolean; teleport: boolean; environment: boolean }
  activity?: { active_agents?: number; cloud_agents?: number; recent_threads?: number; cloud_threads?: number | null } | null
  rolling?: { calls_5h: number; calls_7d: number; windows: { minutes: number; used_percent: number; reset_ms: number }[] } | null
  projects?: string[]
  domains?: string[]
  installed?: boolean
  count?: number
  total_bytes?: number | null
  used_bytes?: number
  free_bytes?: number | null
  checked_ms?: number
  balance?: number
  frozen?: number | null
  status?: string | null
  metrics?: Record<string, number>
}

export interface FleetSnapshot {
  layers: { personal: string[]; cloud: string[]; studio: string[] }
  services: FleetService[]
  projects: FleetProject[]
  project_error: string | null
  archive_prompt: string | null
  archive_candidates: { project_id: string; root: string; files: { path: string; bytes: number }[] }[]
  observed_ms: number
  devices: FleetDevice[]
  pools: CloudPool[]
  access: CloudAccess | null
  mount?: { command: string; args: string[]; env: Record<string, string> }
  inventory_complete: boolean
  reclaim_bytes: number
  cleanup_prompt: string | null
  cache_error: string | null
  config_error: string | null
  recommendation: {
    route_mode: 'direct_cli' | 'antigravity_relay' | 'local_host' | null
    workload: Workload
    host_cli: string | null
    mode: 'sandbox' | 'wait' | 'ready' | 'cloud' | 'relay' | 'unavailable'
    target_id: string | null
    fallback_id: string | null
    wait_s: number | null
    candidates: {
      id: string; wait_s: number | null; source: string; accelerator?: string | null; check_window?: boolean; exec_source: 'history' | 'estimate'
      est_wait_s: number; risk_s: number; est_sync_s: number; est_exec_s: number; headroom_penalty_s: number
      quota_penalty_s: number; subscription_dividend_s: number; wall_time_s: number; opportunity_cost_s: number; pareto_optimal: boolean
      quota_pace_ratio?: number; quota_waste_prob?: number; effective_eta_s: number; score_reason: string
    }[]
    excluded: { id: string; reason: string }[]
  }
}

export interface TopicCandidate {
  session_id: string
  title: string
  source_app: string
  origin_host: string
  location: 'cwd' | 'repo' | 'project' | 'none'
  gap_ms: number | null
  title_similarity: number
  score: number
  is_strong: boolean
}

export interface TraceEventRow {
  id: number
  event_id: string
  trace_id: string
  span_id: string
  parent_span_id: string | null
  origin_host: string | null
  source_kind: string
  source_app: string
  project_id: string | null
  session_id: string | null
  kind: string
  actor: string
  provider: string | null
  model: string | null
  status: string
  ts_ms: number
  duration_ms: number | null
  billing_source: string | null
  tokens_in: number | null
  tokens_out: number | null
  tokens_cache_rd: number | null
  tokens_cache_wr: number | null
  tokens_reasoning: number | null
  cost_usd: number | null
  est_cost_usd?: number | null
  summary_text: string | null
  attrs_json: string | null
  root_session_id?: string | null
  session_title?: string | null
  session_model?: string | null
  resolved_project?: string | null
}

export interface CacheBucketMetrics {
  calls: number
  cache_reported_calls: number
  tokens_in: number
  tokens_out: number
  tokens_cache_rd: number
  tokens_cache_wr: number
  tokens_reasoning: number
  total_input_tokens: number
  cache_covered_input_tokens: number
  cache_hit_rate: number | null
  api_cost_usd: number
  sub_cost_usd: number
  net_savings_usd: number | null
  gross_savings_usd: number | null
  write_premium_usd: number | null
  has_write_cost: boolean
  savings_coverage: number | null
}

export interface ModelFamilyMetrics extends CacheBucketMetrics {
  family: string
  variant_count: number
  variants: Array<{ model: string } & CacheBucketMetrics>
}

export interface CacheInsight {
  kind: 'savings' | 'warn' | 'info'
  title: string
  detail: string
}

export interface UsageCacheResponse {
  days: number
  since_ms: number
  until_ms: number
  pricing_validated_at: string | null
  formula: string
  savings_note: string
  totals: CacheBucketMetrics
  by_day: Array<{ day: string } & CacheBucketMetrics>
  by_model: Array<{ model: string; family?: string } & CacheBucketMetrics>
  by_model_family: ModelFamilyMetrics[]
  by_tool: Array<{ source_app: string } & CacheBucketMetrics>
  by_project: Array<{ project: string } & CacheBucketMetrics>
  insights: CacheInsight[]
}

export interface TailscaleNode {
  host_name: string | null
  dns_name: string | null
  ip: string | null
  os: string | null
  online: boolean
  suggested_https_url: string | null
  suggested_http_url: string | null
}

export interface TailscaleStatusResponse {
  available: boolean
  running: boolean
  reason?: string
  backend_state?: string | null
  self: TailscaleNode | null
  peers: TailscaleNode[]
  suggested_hub_urls: Array<{ host_name: string | null; https_url: string | null; http_url: string | null }>
  current_role: 'standalone' | 'hub' | 'spoke'
  current_hub_url: string | null
  has_sync_token: boolean
}

export interface SyncStatusResponse {
  host_id: string
  role: 'standalone' | 'hub' | 'spoke'
  hub_url: string | null
  has_token: boolean
  watermarks: Record<string, number>
  last_sync_ms: number | null
  last_sync_ok: boolean | null
  last_error: string | null
}

async function apiJson<T>(routeId: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const err: unknown = await res.json()
      if (isRecord(err) && typeof err.error === 'string' && err.error) msg = err.error
    } catch (parseErr) {
      // Non-JSON error body: fall back to HTTP status text.
      void parseErr
    }
    throw new Error(msg)
  }
  const payload: unknown = await res.json()
  return assertRouteResponse<T>(routeId, payload)
}

function isTraceEventRow(value: unknown): value is TraceEventRow {
  return isTraceEventEnvelope(value)
    && typeof value.id === 'number'
    && typeof value.trace_id === 'string'
    && typeof value.span_id === 'string'
}

export const yunnaApi = {
  getPresence: () => apiJson<PresenceSnapshot>('presence', API_PATHS.presence),
  getLedgerStatus: () => apiJson<LedgerStatusResponse>('ledger.status', API_PATHS.ledgerStatus),
  compactLedger: (body: { mode?: RetentionMode; hot_days?: number; persist_mode?: boolean; vacuum?: boolean } = {}) =>
    apiJson<LedgerCompactResponse>('ledger.compact', API_PATHS.ledgerCompact, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getRelease: (fresh = false) =>
    apiJson<ReleaseStatus>('upgrade.status', fresh ? `${API_PATHS.upgrade}?fresh=1` : API_PATHS.upgrade),
  installRelease: (version: string) => apiJson<{ ok: boolean; code: string }>('upgrade.install', API_PATHS.upgrade, {
    method: 'POST', body: JSON.stringify({ version }),
  }),
  getConfig: () => apiJson<YunnaConfigResponse>('config.get', API_PATHS.config),
  updateConfig: (body: Record<string, unknown>) =>
    apiJson<{ ok: boolean; config: YunnaConfigResponse['config'] }>('config.put', API_PATHS.config, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  getFleet: (workload: Workload, refresh = false, project?: string | null, lang: Locale = 'zh') => {
    const params = new URLSearchParams({ workload, refresh: String(refresh) })
    if (project && project.length <= 160) params.set('project_id', project)
    if (lang === 'en') params.set('lang', 'en')
    return apiJson<FleetSnapshot>('fleet.status', API_PATHS.fleet + '?' + params)
  },
  getStorageAudit: (host: string, refresh = false) =>
    apiJson<StorageAudit>('fleet.storageAudit', API_PATHS.storageAudit + '?' + new URLSearchParams({ host, refresh: refresh ? '1' : '0' })),
  getStoragePrompt: (host: string, observed_ms: number, selected: string[], lang: Locale = 'zh') =>
    apiJson<StorageTotals & { prompt: string }>('fleet.storagePrompt', API_PATHS.storageAudit, {
      method: 'POST', body: JSON.stringify({ host, observed_ms, selected, ...(lang === 'en' ? { lang: 'en' } : {}) }),
    }),
  getBoardSummary: (windowHours = 168) =>
    apiJson<BoardSummary>('board.summary', `${API_PATHS.boardSummary}?window_hours=${windowHours}`),
  getSubscriptionQuota: (triggerRefresh = false) =>
    apiJson<SubscriptionQuotaSnapshot>('quota.subscriptions', API_PATHS.subscriptionQuota + (triggerRefresh ? '?trigger_refresh=1' : '')),
  refreshSubscriptionQuota: (provider?: string) =>
    apiJson<SubscriptionQuotaSnapshot>('quota.subscriptions.refresh', API_PATHS.subscriptionQuotaRefresh, {
      method: 'POST', body: JSON.stringify({ provider }),
    }),
  // The route takes 50 sessions at a time
  getTimeline: async (ids: string[], gapMs: number, context: boolean): Promise<SessionTimeline> => {
    const parts = await Promise.all(Array.from({ length: Math.ceil(ids.length / 50) }, (_, i) => apiJson<SessionTimeline>(
      'sessions.timeline',
      `${API_PATHS.sessionsTimeline}?${new URLSearchParams({
        session_ids: ids.slice(i * 50, i * 50 + 50).join(','), gap_ms: String(gapMs), context: context ? '1' : '0',
      })}`,
    )))
    return {
      segments: Object.assign({}, ...parts.map(p => p.segments)),
      flow: Object.assign({}, ...parts.map(p => p.flow)),
    }
  },
  getHandoff: (sessionId: string, lang: Locale = 'zh') => {
    const path = sessionHandoffPath(sessionId)
    return apiJson<{ prompt: string; truncated: boolean }>('sessions.handoff', lang === 'en' ? `${path}?lang=en` : path)
  },
  getTopicCandidates: (sessionId: string) =>
    apiJson<{ session_id: string; git_branch: string | null; candidates: TopicCandidate[] }>(
      'sessions.topicCandidates',
      sessionTopicCandidatesPath(sessionId)
    ),
  linkSessionTopic: (sessionId: string, parentSessionId: string | null) =>
    apiJson<{ ok: boolean }>('sessions.topicLink', sessionTopicLinkPath(sessionId), {
      method: 'POST',
      body: JSON.stringify({ parent_session_id: parentSessionId }),
    }),
  getEvents: (params: {
    limit?: number
    cursor?: string | null
    source_app?: string
    origin_host?: string
    status?: string
    session_id?: string
  } = {}) => {
    const q = new URLSearchParams()
    if (params.limit) q.set('limit', String(params.limit))
    if (params.cursor) q.set('cursor', params.cursor)
    if (params.source_app) q.set('source_app', params.source_app)
    if (params.origin_host) q.set('origin_host', params.origin_host)
    if (params.status) q.set('status', params.status)
    if (params.session_id) q.set('session_id', params.session_id)
    return apiJson<{ events: TraceEventRow[]; next_cursor: string | null }>('events.list', `${API_PATHS.events}?${q.toString()}`)
  },
  searchEvents: (q: string, limit = 100) =>
    apiJson<{ events: TraceEventRow[]; total: number }>(
      'events.search',
      `${API_PATHS.eventsSearch}?q=${encodeURIComponent(q)}&limit=${limit}`
    ),
  getUsageSummary: (days = 30, sourceApp?: string, lang: Locale = 'zh') => {
    const q = new URLSearchParams({ days: String(days) })
    if (sourceApp) q.set('source_app', sourceApp)
    if (lang === 'en') q.set('lang', 'en')
    return apiJson<UsageCacheResponse>('usage.summary', `${API_PATHS.usageSummary}?${q.toString()}`)
  },
  refreshPricing: () => apiJson<{ refreshed: boolean; count?: number }>('pricing.refresh', API_PATHS.pricingRefresh, { method: 'POST' }),
  getTailscaleStatus: () => apiJson<TailscaleStatusResponse>('tailscale.status', API_PATHS.tailscaleStatus),
  pairTailscale: (body: { role: 'standalone' | 'hub' | 'spoke'; hub_url?: string; token?: string }) =>
    apiJson<{
      ok: boolean
      role: string
      hub_url: string | null
      sync_token?: string
      sync_result?: { ok?: boolean; error?: string; reason?: string } | null
    }>('tailscale.pair', API_PATHS.tailscalePair, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getSyncStatus: () => apiJson<SyncStatusResponse>('sync.status', API_PATHS.syncStatus),
  triggerSyncNow: () => apiJson<Record<string, unknown>>('sync.now', API_PATHS.syncNow, { method: 'POST' }),
  getMuseStatus: () => apiJson<MuseStatus>('muse.status', API_PATHS.museStatus),
  setMusePaused: (paused: boolean) =>
    apiJson<MuseStatus>('muse.pause', API_PATHS.musePause, {
      method: 'POST',
      body: JSON.stringify({ paused }),
    }),
  openMuseShowcase: () =>
    apiJson<{ ok: boolean; opened: boolean }>('muse.open', API_PATHS.museOpen, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
}

// Keep arrival order across SSE reconnects. A replay replaces its entry without consuming a second slot.
export function batchTraceEvents(publish: (rows: TraceEventRow[]) => void) {
  const recent = new Map<string, TraceEventRow>()
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    push(row: TraceEventRow) {
      recent.delete(row.event_id)
      recent.set(row.event_id, row)
      if (recent.size > 200) {
        const oldest = recent.keys().next()
        if (!oldest.done) recent.delete(oldest.value)
      }
      if (timer === undefined) {
        timer = setTimeout(() => {
          timer = undefined
          publish([...recent.values()].reverse())
        }, 100)
      }
    },
    close() {
      clearTimeout(timer)
      recent.clear()
    },
  }
}

export interface LiveStreamOptions {
  watchdogMs?: number
  onResync?: () => void
  onQuotaUpdated?: () => void
}

export function subscribeLiveStream(
  onTraceEvent: (ev: TraceEventRow) => void,
  onStateChange?: (connected: boolean) => void,
  options?: LiveStreamOptions,
): () => void {
  let closed = false
  let es: EventSource | null = null
  let retryTimer: number | null = null
  let watchdogTimer: number | null = null
  let retryDelayMs = 3000
  let lastFrameMs = Date.now()
  let isConnected = false
  // 出错后会新建 EventSource，浏览器自带的 Last-Event-ID 随之丢失：自己记住游标，重连时让服务端补发断线窗口
  let lastEventId = ''

  const watchdogMs = options ? Math.max(5_000, options.watchdogMs ?? 35_000) : 0

  const clearWatchdog = () => {
    if (watchdogTimer !== null) {
      window.clearTimeout(watchdogTimer)
      watchdogTimer = null
    }
  }

  const clearRetry = () => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const scheduleReconnect = (delayMs: number) => {
    if (closed) return
    clearWatchdog()
    clearRetry()
    retryTimer = window.setTimeout(connect, delayMs)
  }

  const armWatchdog = () => {
    lastFrameMs = Date.now()
    if (!watchdogMs || closed) return
    clearWatchdog()
    watchdogTimer = window.setTimeout(() => {
      watchdogTimer = null
      if (closed) return
      isConnected = false
      onStateChange?.(false)
      es?.close()
      scheduleReconnect(Math.min(15_000, retryDelayMs))
      retryDelayMs = Math.min(15_000, Math.round(retryDelayMs * 1.8))
    }, watchdogMs)
  }

  const connect = () => {
    if (closed) return
    clearRetry()
    clearWatchdog()
    const resume = lastEventId ? `&last_event_id=${encodeURIComponent(lastEventId)}` : ''
    es = new EventSource(`${API_PATHS.stream}?views=all${resume}`)
    armWatchdog()
    es.onopen = () => {
      isConnected = true
      retryDelayMs = options ? 1200 : 3000
      armWatchdog()
      onStateChange?.(true)
    }
    es.onerror = () => {
      isConnected = false
      clearWatchdog()
      onStateChange?.(false)
      es?.close()
      if (!closed) {
        const delayMs = options ? retryDelayMs : 3000
        if (options) retryDelayMs = Math.min(15_000, Math.round(retryDelayMs * 1.8))
        retryTimer = window.setTimeout(connect, delayMs)
      }
    }
    es.addEventListener(SSE_TRACE_EVENT_NAME, (msg: MessageEvent) => {
      armWatchdog()
      if (msg.lastEventId) lastEventId = msg.lastEventId
      try {
        const parsed: unknown = JSON.parse(String(msg.data))
        const ev = isRecord(parsed) && 'event' in parsed ? parsed.event : parsed
        if (isTraceEventRow(ev)) onTraceEvent(ev)
      } catch (parseErr) {
        console.warn('[yunna-sse] ignored malformed frame', parseErr)
      }
    })
    if (options) {
      es.addEventListener(SSE_CONNECTED_EVENT_NAME, (msg: MessageEvent) => {
        armWatchdog()
        if (!lastEventId) {
          try {
            const parsed: unknown = JSON.parse(String(msg.data))
            if (isRecord(parsed) && typeof parsed.latest_id === 'number' && Number.isFinite(parsed.latest_id)) {
              lastEventId = String(parsed.latest_id)
            }
          } catch (err) {
            void err
          }
        }
      })
      es.addEventListener(SSE_HEARTBEAT_EVENT_NAME, () => {
        armWatchdog()
      })
      es.addEventListener(SSE_QUOTA_UPDATED_EVENT_NAME, () => {
        armWatchdog()
        options.onQuotaUpdated?.()
      })
      es.addEventListener(SSE_RESYNC_EVENT_NAME, () => {
        armWatchdog()
        options.onResync?.()
      })
    }
  }

  const handleWake = () => {
    if (closed) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    const stale = watchdogMs > 0 && Date.now() - lastFrameMs > watchdogMs
    if (!isConnected || stale) {
      es?.close()
      retryDelayMs = 1000
      connect()
      options?.onResync?.()
    }
  }

  if (options) {
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', handleWake)
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', handleWake)
    }
  }

  connect()
  return () => {
    closed = true
    clearWatchdog()
    clearRetry()
    if (options) {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', handleWake)
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', handleWake)
      }
    }
    es?.close()
  }
}
