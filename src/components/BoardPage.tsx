import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { Check, RefreshCw, Terminal } from 'lucide-react'
import { SUBSCRIPTION_QUOTA_PROVIDERS } from '../../server/contracts/api-contract.mjs'
import {
  buildProgressItems,
  formatFoldSummary,
  isMuseActivity,
  type ProgressTimelineItem,
} from '../lib/event-noise'
import {
  formatClock,
  formatDurationMs,
  formatRelativeTime,
  formatStorageBytes,
  formatToolLabel,
  singleLine,
} from '../lib/format'
import { displayProject, useI18n } from '../lib/i18n'
import { hardwareThumbUrl, inferHardwareKind, type HardwareKind } from '../lib/industrial-assets'
import {
  yunnaApi,
  type BoardSummary,
  type BoardTopic,
  type CausalState,
  type EventFocus,
  type FleetDevice,
  type FleetSnapshot,
  type SubscriptionQuotaSnapshot,
  type TraceEventRow,
  type UiPreferences,
  type Workload,
} from '../lib/stream-client'
import { quotaView } from '../lib/subscription-quota'
import { ComputeAdviceDrawer } from './ComputeAdviceDrawer'
import { HandoffButton } from './HandoffButton'
import { CacheBustBadge } from './LivenessControls'
import { SlideDrawer } from './SlideDrawer'
import { StorageAuditModal } from './StorageAuditModal'
import { SwimlaneDrawer } from './SwimlaneDrawer'

const STATE_ORDER: Record<CausalState, number> = {
  interrupted: 0,
  awaiting_owner: 1,
  running: 2,
  long_compute: 3,
  idle: 4,
}

const PROVIDER_DISPLAY: Record<string, string> = {
  claude: 'Claude',
  antigravity: 'Antigravity',
  codex: 'Codex',
  kimi: 'Kimi',
  grok: 'Grok',
}

type LampTone = 'ok' | 'warn' | 'sig' | 'err' | 'swap' | 'dim'

function VectorHardwareIcon({ kind }: { kind: HardwareKind }) {
  if (kind === 'macmini') {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <rect x="3" y="8" width="18" height="8" rx="1.5" />
        <circle cx="7" cy="12" r="1" />
        <line x1="13" y1="12" x2="18" y2="12" />
      </svg>
    )
  }
  if (kind === 'macbook') {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <rect x="4" y="5" width="16" height="11" rx="1" />
        <path d="M2 18h20" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="5" y="3" width="14" height="18" rx="1" />
      <circle cx="12" cy="9" r="2.5" />
      <circle cx="12" cy="16" r="2.5" />
    </svg>
  )
}

function clampPct(n: number | null | undefined): number {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 0
  return Math.max(0, Math.min(100, Math.round(n)))
}

function formatEtaShort(sec: number | null | undefined, lang: 'zh' | 'en'): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return ''
  if (sec < 60) return lang === 'en' ? `${Math.round(sec)}s` : `${Math.round(sec)} 秒`
  return lang === 'en' ? `${Math.ceil(sec / 60)}m` : `${Math.ceil(sec / 60)}m`
}

function primaryDisk(device: FleetDevice): { freeGb: number; totalGb: number; usedPct: number; mount: string } | null {
  if (!Array.isArray(device.disks) || device.disks.length === 0) return null
  const preferred = device.disks.find(d => d.mount === '/' || d.mount.toUpperCase().startsWith('C')) ?? device.disks[0]
  if (!preferred || !Number.isFinite(preferred.total_gb) || preferred.total_gb <= 0) return null
  const freeGb = Math.max(0, preferred.free_gb)
  const usedPct = clampPct(((preferred.total_gb - freeGb) / preferred.total_gb) * 100)
  return { freeGb, totalGb: preferred.total_gb, usedPct, mount: preferred.mount }
}

function shortReset(isoText: string | null): string {
  if (!isoText) return ''
  return isoText.slice(0, 5)
}

export type OverviewDrawer =
  | null
  | { kind: 'task'; topic: BoardTopic }
  | { kind: 'machine'; deviceId: string }
  | { kind: 'timeline' }
  | { kind: 'advice' }

interface BoardPageProps {
  shown: boolean
  board: BoardSummary | null
  fleetRevision: number
  quotaRevision: number
  loading: boolean
  error: string | null
  windowHours: number
  liveConnected: boolean
  uiPrefs: UiPreferences
  drawerRequest: 'timeline' | 'advice' | 'storage' | null
  onDrawerRequestHandled: () => void
  onShowEvents: (focus: EventFocus | null) => void
  onOpenSettings: () => void
  onChangeWindowHours: (hours: number) => void
  onRefresh: () => void
  onToast: (msg: string) => void
}

export const BoardPage = memo(function BoardPage({
  shown,
  board,
  fleetRevision,
  quotaRevision,
  loading,
  error,
  windowHours,
  liveConnected,
  uiPrefs,
  drawerRequest,
  onDrawerRequestHandled,
  onShowEvents,
  onOpenSettings,
  onChangeWindowHours,
  onRefresh,
  onToast,
}: BoardPageProps) {
  const { lang, t } = useI18n()
  const [fleet, setFleet] = useState<FleetSnapshot | null>(null)
  const [fleetBusy, setFleetBusy] = useState(false)
  const [workload, setWorkload] = useState<Workload>('blender_3d')
  const [quota, setQuota] = useState<SubscriptionQuotaSnapshot | null>(null)
  const [quotaFailed, setQuotaFailed] = useState(false)
  const [quotaRefreshing, setQuotaRefreshing] = useState(false)
  const [taskFilter, setTaskFilter] = useState<'all' | 'alert' | 'muse'>('all')
  const [drawer, setDrawer] = useState<OverviewDrawer>(null)
  const [storageOpen, setStorageOpen] = useState(false)

  // Lazy task step loader for Task Progress drawer
  const [taskSteps, setTaskSteps] = useState<TraceEventRow[]>([])
  const [stepsLoading, setStepsLoading] = useState(false)
  const [expandedFolds, setExpandedFolds] = useState<Record<string, boolean>>({})
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const loadFleet = useCallback(async (refresh = false) => {
    setFleetBusy(true)
    try {
      const snap = await yunnaApi.getFleet(workload, refresh, undefined, lang)
      setFleet(snap)
    } catch (err) {
      console.warn('[yunna-board] fleet probe failed:', err)
    } finally {
      setFleetBusy(false)
    }
  }, [workload, lang])

  const loadQuota = useCallback(async (triggerRefresh = false) => {
    try {
      const snap = await yunnaApi.getSubscriptionQuota(triggerRefresh)
      setQuota(snap)
      setQuotaFailed(false)
    } catch (err) {
      console.warn('[yunna-board] subscription quota failed:', err)
      setQuotaFailed(true)
    }
  }, [])

  useEffect(() => {
    if (!shown) return
    void loadFleet(false)
  }, [shown, fleetRevision, loadFleet])

  useEffect(() => {
    if (!shown) return
    void loadQuota(false)
  }, [shown, quotaRevision, loadQuota])

  // External drawer triggers from Topbar (时间轴 / 算力建议 / 空间体检)
  useEffect(() => {
    if (!drawerRequest) return
    if (drawerRequest === 'storage') setStorageOpen(true)
    else if (drawerRequest === 'timeline') setDrawer({ kind: 'timeline' })
    else if (drawerRequest === 'advice') setDrawer({ kind: 'advice' })
    onDrawerRequestHandled()
  }, [drawerRequest, onDrawerRequestHandled])

  // Load task steps when task drawer opens
  useEffect(() => {
    if (drawer?.kind !== 'task') return
    const sid = drawer.topic.latest_session_id ?? drawer.topic.slices.at(-1)?.session_id ?? null
    if (!sid) {
      setTaskSteps([])
      return
    }
    let alive = true
    setStepsLoading(true)
    void yunnaApi.getEvents({ session_id: sid, limit: 80 }).then(
      res => {
        if (!alive) return
        setTaskSteps(res.events.slice().sort((a, b) => a.ts_ms - b.ts_ms))
        setStepsLoading(false)
      },
      err => {
        console.warn('[yunna-board] failed to load task steps:', err)
        if (alive) {
          setTaskSteps([])
          setStepsLoading(false)
        }
      },
    )
    return () => { alive = false }
  }, [drawer])

  // Sorted topics by urgency (interrupted > awaiting_owner > running > long_compute > idle)
  const sortedTopics = useMemo(() => {
    const raw = board?.topics ?? []
    return raw.slice().sort((a, b) => {
      const sa = STATE_ORDER[a.causal_state ?? 'idle'] ?? 4
      const sb = STATE_ORDER[b.causal_state ?? 'idle'] ?? 4
      if (sa !== sb) return sa - sb
      return (b.last_event_ms || 0) - (a.last_event_ms || 0)
    })
  }, [board])

  const alertCount = useMemo(
    () => sortedTopics.filter(tp => tp.causal_state === 'interrupted' || tp.causal_state === 'awaiting_owner').length,
    [sortedTopics],
  )
  const museCount = useMemo(
    () => sortedTopics.filter(tp => isMuseActivity([tp.project_id, tp.cwd, tp.title])).length,
    [sortedTopics],
  )
  const visibleTopics = useMemo(() => {
    const list = sortedTopics.filter(tp => {
      if (taskFilter === 'alert') return tp.causal_state === 'interrupted' || tp.causal_state === 'awaiting_owner'
      if (taskFilter === 'muse') return isMuseActivity([tp.project_id, tp.cwd, tp.title])
      return true
    })
    return list.slice(0, 24)
  }, [sortedTopics, taskFilter])

  const handleRefreshQuota = async () => {
    setQuotaRefreshing(true)
    try {
      const snap = await yunnaApi.refreshSubscriptionQuota()
      setQuota(snap)
      setQuotaFailed(false)
      await loadFleet(true)
      onToast(t.overview.refreshQuota)
    } catch (err) {
      console.warn('[yunna-board] refresh quota failed:', err)
      setQuotaFailed(true)
    } finally {
      setQuotaRefreshing(false)
    }
  }

  const copyCommand = async (key: string, text: string) => {
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setCopiedId(key)
      onToast(t.common.copied)
      window.setTimeout(() => setCopiedId(cur => (cur === key ? null : cur)), 1600)
    } catch (err) {
      void err
      onToast(t.fleet.prompt.copyManual)
    }
  }

  const evaluateDeviceStatus = (device: FleetDevice): { label: string; tone: LampTone; ramTone: LampTone } => {
    if (!device.online) return { label: t.fleet.states.offline, tone: 'dim', ramTone: 'dim' }
    const ramUsedPct = device.memory_free_pct != null
      ? clampPct(100 - device.memory_free_pct)
      : (device.ram_total_gb && device.ram_free_gb != null
        ? clampPct(((device.ram_total_gb - device.ram_free_gb) / device.ram_total_gb) * 100)
        : 0)
    const vramUsedPct = device.gpu && device.gpu.total_gb > 0
      ? clampPct(((device.gpu.total_gb - device.gpu.free_gb) / device.gpu.total_gb) * 100)
      : null
    const swapGb = device.swap_used_gb ?? 0
    const isApple = device.os === 'macos'
    const ramHot = ramUsedPct >= uiPrefs.safety_line_pct
    const vramHot = vramUsedPct != null && vramUsedPct >= uiPrefs.safety_line_pct

    if (device.eta_s != null && device.eta_s > 0) {
      return {
        label: t.overview.releasingEta(formatEtaShort(device.eta_s, lang)),
        tone: 'sig',
        ramTone: ramHot ? 'sig' : 'ok',
      }
    }
    if (isApple && ramHot && uiPrefs.allow_apple_swap && swapGb <= uiPrefs.apple_swap_max_gb) {
      return {
        label: t.overview.swapAbsorb(swapGb),
        tone: 'swap',
        ramTone: 'swap',
      }
    }
    if (vramHot) return { label: t.overview.vramHot, tone: 'sig', ramTone: ramHot ? 'sig' : 'ok' }
    if (ramHot) return { label: t.overview.overLimit, tone: 'sig', ramTone: 'sig' }
    if (device.state === 'busy' || device.state === 'owner_gaming_or_active') {
      return { label: t.fleet.states[device.state], tone: 'warn', ramTone: 'warn' }
    }
    return { label: t.fleet.states[device.state] ?? t.fleet.states.active, tone: 'ok', ramTone: 'ok' }
  }

  const renderProgressBlock = (items: ProgressTimelineItem[]) => {
    if (items.length === 0) {
      return <div className="ind-mono text-12 text-muted-foreground">{t.overview.noStepsYet}</div>
    }
    return items.map(item => {
      if (item.type === 'fold') {
        const open = Boolean(expandedFolds[item.id])
        const summary = formatFoldSummary(item, t)
        return (
          <div key={item.id}>
            <button
              type="button"
              className="fold-bar"
              aria-expanded={open}
              onClick={() => setExpandedFolds(prev => ({ ...prev, [item.id]: !prev[item.id] }))}
            >
              <span>{open ? '▾' : '▸'} {t.events.fold.bar(item.events.length, summary)}</span>
              {item.totalDurationMs > 0 && <span>{formatDurationMs(item.totalDurationMs)}</span>}
            </button>
            {open && (
              <div className="fold-raw">
                {item.events.map(ev => (
                  <div key={ev.event_id}>
                    {formatClock(ev.ts_ms)} · {ev.kind} · {singleLine(ev.summary_text || ev.model || '—', 120)}
                  </div>
                ))}
              </div>
            )}
          </div>
        )
      }
      return (
        <div key={item.id} className="step-item" data-tone={item.sem.tone}>
          <div className="step-top">
            <span>{item.sem.label}{item.modelSwitchedFrom ? ` · ${item.modelSwitchedFrom} → ${item.event.model}` : ''}</span>
            <span>
              {formatClock(item.event.ts_ms)}
              {item.event.duration_ms ? ` · ${formatDurationMs(item.event.duration_ms)}` : ''}
            </span>
          </div>
          <div className="step-detail">{item.detail}</div>
        </div>
      )
    })
  }

  const nowMs = Date.now()
  const devices = fleet?.devices ?? []
  const macAuditDevices = devices
    .filter(d => d.os === 'macos' && d.online)
    .map(d => ({ id: d.id, name: d.label || d.id, local: d.local }))

  // Unified 3 Cloud & Creative Pools: Google Colab (CU), Google Flow (Credits), Tripo (Credits)
  const colabPool = fleet?.pools.find(p => p.id === 'colab') ?? null
  const flowPool = fleet?.pools.find(p => p.id === 'flow') ?? null
  const tripoService = fleet?.services.find(s => s.kind === 'tripo' || s.id === 'tripo') ?? null

  const cloudRows = useMemo(() => {
    const colabBal = colabPool?.balance_ccu
    const colabFloor = colabPool?.safe_watermark ?? 50
    const colabPct = typeof colabBal === 'number' && Number.isFinite(colabBal)
      ? clampPct((colabBal / Math.max(200, colabFloor * 4)) * 100)
      : 0
    const colabLow = typeof colabBal === 'number' && colabBal <= colabFloor

    const flowBal = flowPool?.balance_credits
    const flowFloor = flowPool?.safe_watermark ?? 200
    const flowPct = typeof flowBal === 'number' && Number.isFinite(flowBal)
      ? clampPct((flowBal / Math.max(1000, flowFloor * 5)) * 100)
      : 0
    const flowLow = typeof flowBal === 'number' && flowBal <= flowFloor

    const tripoBal = tripoService?.balance ?? tripoService?.metrics?.balance ?? null
    const tripoFrozen = tripoService?.frozen ?? tripoService?.metrics?.frozen ?? 0
    const tripoPct = typeof tripoBal === 'number' && Number.isFinite(tripoBal)
      ? clampPct((tripoBal / Math.max(1000, tripoBal)) * 100)
      : 0
    const tripoLow = typeof tripoBal === 'number' && tripoBal <= 100

    return [
      {
        id: 'colab',
        name: t.overview.colabName,
        val: typeof colabBal === 'number' ? `${colabBal.toFixed(1)} ${t.overview.cuUnit}` : (colabPool?.online ? t.fleet.cloudStates.ready : t.fleet.cloudStates.disconnected),
        pct: colabPct,
        tone: !colabPool?.online ? 'dim' : colabLow ? 'sig' : 'ok',
        meta: colabPool?.online
          ? `${(colabPool.active_sessions ?? 0) > 0 ? t.fleet.cloudStates.running : t.fleet.states.idle} · ${t.overview.floorNote(`${colabFloor} ${t.overview.cuUnit}`)}`
          : t.fleet.cloudStates.disconnected,
      },
      {
        id: 'flow',
        name: t.overview.flowName,
        val: typeof flowBal === 'number' ? `${Math.round(flowBal)} ${t.overview.creditsUnit}` : (flowPool?.online ? t.fleet.cloudStates.ready : t.fleet.cloudStates.disconnected),
        pct: flowPct,
        tone: !flowPool?.online ? 'dim' : flowLow ? 'sig' : 'ok',
        meta: flowPool?.online
          ? `${t.fleet.states.idle} · ${t.overview.floorNote(String(flowFloor))}`
          : t.fleet.cloudStates.disconnected,
      },
      {
        id: 'tripo',
        name: t.overview.tripoName,
        val: typeof tripoBal === 'number' ? `${Math.round(tripoBal)} ${t.overview.creditsUnit}` : (tripoService?.online ? t.fleet.service.available : t.fleet.cloudStates.disconnected),
        pct: tripoPct,
        tone: !tripoService?.online ? 'dim' : tripoLow ? 'sig' : 'ok',
        meta: tripoService?.online
          ? `${t.fleet.service.available} · ${t.overview.frozenNote(Math.round(tripoFrozen))}`
          : t.fleet.cloudStates.disconnected,
      },
    ] as const
  }, [colabPool, flowPool, tripoService, t])

  const taskProgressItems = useMemo(
    () => buildProgressItems(taskSteps, lang, t),
    [taskSteps, lang, t],
  )

  const activeMachine = drawer?.kind === 'machine'
    ? devices.find(d => d.id === drawer.deviceId) ?? null
    : null

  return (
    <>
      {error && (
        <div className="audit-warning mx-5 mt-3 flex items-center justify-between gap-3" role="alert">
          <span>{t.board.loadError(error)}</span>
          <button type="button" className="ind-btn" onClick={onRefresh}>{t.common.refresh}</button>
        </div>
      )}

      <div className="ind-overview">
        {/* LEFT COLUMN: C-Style Fine 3-Machine Stack + Direct Source-Agent Tasks */}
        <div className="ind-col-main">
          <div className="ind-sec-head">
            <span className="ind-sec-title">{t.overview.machinesTitle}</span>
            <span className="ind-sec-meta">
              {t.overview.safetyBadge(uiPrefs.safety_line_pct, uiPrefs.allow_apple_swap, uiPrefs.apple_swap_max_gb)}
            </span>
          </div>

          <div className="hw-stack">
            {devices.length === 0 ? (
              <div className="px-6 py-7 text-12 text-muted-foreground">
                {fleetBusy ? t.fleet.probing : t.overview.noMachines}
              </div>
            ) : (
              devices.map(device => {
                const kind = inferHardwareKind(device)
                const st = evaluateDeviceStatus(device)
                const ramUsedPct = device.memory_free_pct != null
                  ? clampPct(100 - device.memory_free_pct)
                  : (device.ram_total_gb && device.ram_free_gb != null
                    ? clampPct(((device.ram_total_gb - device.ram_free_gb) / device.ram_total_gb) * 100)
                    : 0)
                const vramUsedPct = device.gpu && device.gpu.total_gb > 0
                  ? clampPct(((device.gpu.total_gb - device.gpu.free_gb) / device.gpu.total_gb) * 100)
                  : null
                const disk = primaryDisk(device)
                const swapGb = device.swap_used_gb ?? 0
                const isWindowsOrGpu = device.os === 'windows' || device.gpu !== null
                const showSwapRow = device.os === 'macos' && (swapGb >= 0.5 || ramUsedPct >= uiPrefs.safety_line_pct)
                const swapPct = clampPct((swapGb / Math.max(1, uiPrefs.apple_swap_max_gb)) * 100)
                const modelSubtitle = isWindowsOrGpu && device.gpu
                  ? `${device.gpu.name} · ${Math.round(device.gpu.total_gb)}G`
                  : `${device.os === 'macos' ? (kind === 'macmini' ? 'Mac mini' : 'MacBook') : 'Windows'}${device.ram_total_gb ? ` · ${Math.round(device.ram_total_gb)}G` : ''}`

                return (
                  <button
                    key={device.id}
                    type="button"
                    className="hw-row"
                    onClick={() => setDrawer({ kind: 'machine', deviceId: device.id })}
                  >
                    <span className="hw-bay">
                      {uiPrefs.asset_pack === 'vector'
                        ? <VectorHardwareIcon kind={kind} />
                        : <img src={hardwareThumbUrl(uiPrefs.asset_pack, kind)} alt={device.label || device.id} width={44} height={44} />}
                    </span>
                    <span className="hw-body">
                      <span className="hw-top">
                        <i className="ind-lamp" data-tone={st.tone} aria-hidden="true" />
                        <span className="hw-name">{device.label || device.id}</span>
                        <span className="hw-model">{modelSubtitle}</span>
                        <span className="ind-badge" data-tone={st.tone}>{st.label}</span>
                      </span>

                      <span className="hw-metrics">
                        {/* Row 1 (Windows/GPU): VRAM */}
                        {isWindowsOrGpu && (
                          <span className="hw-mrow">
                            <span>{t.overview.vram}</span>
                            <span className="ind-ruler">
                              <i
                                className="ind-ruler-fill"
                                data-tone={!device.online ? 'dim' : (vramUsedPct != null && vramUsedPct >= uiPrefs.safety_line_pct ? 'sig' : 'ok')}
                                style={{ width: `${vramUsedPct ?? 0}%` }}
                              />
                            </span>
                            <b>
                              {device.gpu
                                ? t.overview.vramFreeOf(device.gpu.free_gb, device.gpu.total_gb)
                                : '—'}
                            </b>
                          </span>
                        )}

                        {/* Row (All Machines): RAM */}
                        <span className="hw-mrow">
                          <span>{t.overview.ram}</span>
                          <span className="ind-ruler">
                            <i className="ind-ruler-fill" data-tone={st.ramTone} style={{ width: `${device.online ? ramUsedPct : 0}%` }} />
                          </span>
                          <b>{device.ram_free_gb != null ? t.overview.freeValue(device.ram_free_gb) : '—'}</b>
                        </span>

                        {/* Row (Apple Silicon when Swap active or RAM hot): Swap */}
                        {showSwapRow && (
                          <span className="hw-mrow">
                            <span>{t.overview.swap}</span>
                            <span className="ind-ruler">
                              <i
                                className="ind-ruler-fill"
                                data-tone={swapGb > uiPrefs.apple_swap_max_gb ? 'sig' : 'swap'}
                                style={{ width: `${swapPct}%` }}
                              />
                            </span>
                            <b>{t.overview.swapOfMax(swapGb, uiPrefs.apple_swap_max_gb)}</b>
                          </span>
                        )}

                        {/* Row (All Machines including Windows 3rd row!): Disk */}
                        <span className="hw-mrow">
                          <span>{t.overview.disk}</span>
                          <span className="ind-ruler">
                            <i
                              className="ind-ruler-fill"
                              data-tone={!device.online ? 'dim' : (disk && disk.usedPct >= uiPrefs.safety_line_pct ? 'warn' : 'ok')}
                              style={{ width: `${device.online && disk ? disk.usedPct : 0}%` }}
                            />
                          </span>
                          <b>{disk ? t.overview.diskFreeValue(disk.freeGb) : '—'}</b>
                        </span>
                      </span>
                    </span>
                  </button>
                )
              })
            )}
          </div>

          {/* Active Tasks Section */}
          <div className="ind-sec-head">
            <div className="flex items-center gap-3">
              <span className="ind-sec-title">{t.overview.tasksTitle}</span>
              <div className="ind-filters">
                <button
                  type="button"
                  className="ind-chip"
                  aria-pressed={windowHours === 24}
                  onClick={() => onChangeWindowHours(24)}
                >
                  {t.board.last24h}
                </button>
                <button
                  type="button"
                  className="ind-chip"
                  aria-pressed={windowHours === 168}
                  onClick={() => onChangeWindowHours(168)}
                >
                  {t.board.last7d}
                </button>
              </div>
            </div>
            <div className="ind-filters">
              <button type="button" className="ind-chip" aria-pressed={taskFilter === 'all'} onClick={() => setTaskFilter('all')}>
                {t.overview.filterAll(sortedTopics.length)}
              </button>
              <button type="button" className="ind-chip" aria-pressed={taskFilter === 'alert'} onClick={() => setTaskFilter('alert')}>
                {t.overview.filterAlert(alertCount)}
              </button>
              <button type="button" className="ind-chip" aria-pressed={taskFilter === 'muse'} onClick={() => setTaskFilter('muse')}>
                {t.overview.filterMuse(museCount)}
              </button>
            </div>
          </div>

          <div className="task-stack">
            {visibleTopics.length === 0 ? (
              <div className="ind-mono px-6 py-10 text-center text-12 text-muted-foreground">
                {loading ? t.usage.loading : t.overview.emptyTasks}
              </div>
            ) : (
              visibleTopics.map(topic => {
                const state = topic.causal_state ?? 'idle'
                const tone: LampTone = state === 'interrupted' ? 'err' : state === 'awaiting_owner' ? 'warn' : state === 'running' ? 'ok' : state === 'long_compute' ? 'sig' : 'dim'
                const agentLabel = formatToolLabel(topic.tools[0], lang)
                const isMuse = isMuseActivity([topic.project_id, topic.cwd, topic.title])
                const titleText = singleLine(topic.title, 92) || t.common.sessionSuffix(agentLabel)
                const hostText = topic.hosts.join(' / ') || '—'
                const projectText = displayProject(topic.project_id, lang, true)

                return (
                  <button
                    key={topic.topic_id}
                    type="button"
                    className="task-row"
                    data-state={state}
                    onClick={() => setDrawer({ kind: 'task', topic })}
                  >
                    <i className="ind-lamp" data-tone={tone} aria-hidden="true" />
                    <span className="task-main">
                      <span className="task-line1">
                        <span className="ind-badge">{agentLabel}</span>
                        {isMuse && <span className="ind-badge" data-tone="muse">Muse</span>}
                        <span className="task-title">{titleText}</span>
                        <CacheBustBadge bust={topic.cache_bust} />
                      </span>
                      <span className="task-sub">
                        {projectText} · {t.liveness.states[state]}
                        {topic.session_count > 1 ? ` · ${t.board.segments(topic.session_count)}` : ''}
                      </span>
                    </span>
                    <span className="task-host">{hostText}</span>
                    <span className="task-ago">{formatRelativeTime(topic.last_event_ms, lang)}</span>
                    <span className="task-chev" aria-hidden="true">›</span>
                  </button>
                )
              })
            )}
          </div>

          <div className="ind-foot">
            <div className="ind-foot-links">
              <button type="button" onClick={() => setStorageOpen(true)}>
                {fleet && fleet.reclaim_bytes > 0
                  ? t.overview.storageFoot(formatStorageBytes(fleet.reclaim_bytes))
                  : t.overview.storageFootIdle}
              </button>
              <button type="button" onClick={() => setDrawer({ kind: 'timeline' })}>
                {t.overview.timelineFoot}
              </button>
              <button type="button" onClick={onOpenSettings}>
                {t.overview.settingsFoot}
              </button>
            </div>
            <span className="inline-flex items-center gap-1.5">
              <i className="ind-lamp" data-tone={liveConnected ? 'ok' : 'dim'} aria-hidden="true" />
              <span>{liveConnected ? t.nav.liveOnline : t.nav.reconnecting}</span>
            </span>
          </div>
        </div>

        {/* RIGHT COLUMN: Unified 8-Pool Resource Balances (资源余额) */}
        <aside className="ind-col-side">
          <div className="ind-sec-head ind-side-head">
            <span className="ind-sec-title">{t.overview.balancesTitle}</span>
            <div className="flex items-center gap-2">
              <span className="ind-sec-meta">{t.overview.redlineBadge(uiPrefs.safety_line_pct)}</span>
              <button
                type="button"
                className="ind-btn"
                disabled={quotaRefreshing}
                onClick={() => void handleRefreshQuota()}
              >
                <RefreshCw size={12} className={quotaRefreshing ? 'motion-safe:animate-spin' : ''} />
                <span>{quotaRefreshing ? t.quota.refreshing : t.overview.refreshQuota}</span>
              </button>
            </div>
          </div>

          <div className="pool-body">
            <div className="pool-group-head">
              <span>{t.overview.llmGroup(SUBSCRIPTION_QUOTA_PROVIDERS.length)}</span>
              <span>{t.overview.colRemaining}</span>
            </div>

            <div className="pool-list">
              {SUBSCRIPTION_QUOTA_PROVIDERS.map(spec => {
                const entry = quota?.providers.find(p => p.provider === spec.id)
                const view = quotaView(spec, entry, nowMs, quotaFailed)
                const usedPct = view.percent
                const remPct = usedPct != null ? Math.max(0, Math.round(100 - usedPct)) : null
                const tone: LampTone = usedPct == null
                  ? 'dim'
                  : usedPct >= uiPrefs.safety_line_pct
                    ? 'sig'
                    : usedPct >= uiPrefs.safety_line_pct - 12
                      ? 'warn'
                      : 'ok'
                const reset = shortReset(view.reset)
                const metaText = view.percent !== null
                  ? (reset ? t.overview.usedWithReset(Math.round(view.percent), reset) : t.overview.usedOnly(Math.round(view.percent)))
                  : t.quota[view.state]

                return (
                  <div key={spec.id} className="pool-row">
                    <div>
                      <div className="pool-name">{PROVIDER_DISPLAY[spec.id] ?? spec.id}</div>
                      <div className="pool-meta">{metaText}</div>
                    </div>
                    <div className="ind-ruler">
                      <i
                        className="ind-ruler-fill"
                        data-tone={tone}
                        style={{ width: `${usedPct != null ? clampPct(usedPct) : 0}%` }}
                      />
                    </div>
                    <div className="pool-val" data-tone={tone}>
                      {remPct != null ? t.overview.remainingPct(remPct) : '—'}
                    </div>
                  </div>
                )
              })}
            </div>

            <div className="pool-group-head mt-1">
              <span>{t.overview.cloudGroup(cloudRows.length)}</span>
              <span>{t.overview.colLiveBalance}</span>
            </div>

            <div className="pool-list">
              {cloudRows.map(pool => (
                <div key={pool.id} className="pool-row">
                  <div>
                    <div className="pool-name">{pool.name}</div>
                    <div className="pool-meta">{pool.meta}</div>
                  </div>
                  <div className="ind-ruler">
                    <i className="ind-ruler-fill" data-tone={pool.tone} style={{ width: `${pool.pct}%` }} />
                  </div>
                  <div className="pool-val" data-tone={pool.tone}>{pool.val}</div>
                </div>
              ))}
            </div>
          </div>

          <div className="ind-foot">
            <span>{quota?.observed_at_ms ? formatClock(quota.observed_at_ms) : '—'}</span>
            <button type="button" className="ind-btn" onClick={() => setDrawer({ kind: 'advice' })}>
              {t.nav.advice}
            </button>
          </div>
        </aside>
      </div>

      {/* Native Slide-Over Drawer: Task Progress / Machine Spec */}
      <SlideDrawer
        open={drawer?.kind === 'task' || drawer?.kind === 'machine'}
        title={
          drawer?.kind === 'task'
            ? `${formatToolLabel(drawer.topic.tools[0], lang)} · ${t.overview.taskDrawerTitle}`
            : `${activeMachine?.label || activeMachine?.id || ''} · ${t.overview.machineDrawerTitle}`
        }
        onClose={() => setDrawer(null)}
      >
        {drawer?.kind === 'task' && (() => {
          const topic = drawer.topic
          const sid = topic.latest_session_id ?? topic.slices.at(-1)?.session_id ?? topic.topic_id
          const cmd = topic.teleport_cmd || topic.slices.at(-1)?.teleport_cmd || ''
          const agent = formatToolLabel(topic.tools[0], lang)
          const isMuse = isMuseActivity([topic.project_id, topic.cwd, topic.title])
          return (
            <>
              <div>
                <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                  <span className="ind-badge">{agent}</span>
                  {isMuse && <span className="ind-badge" data-tone="muse">Muse</span>}
                  <span className="ind-mono text-11 text-muted-foreground">
                    {displayProject(topic.project_id, lang, true)} · {topic.hosts.join('/')}
                  </span>
                </div>
                <strong className="text-14 font-semibold">{singleLine(topic.title, 140) || t.common.sessionSuffix(agent)}</strong>
              </div>

              {stepsLoading ? (
                <div className="ind-mono text-12 text-muted-foreground">{t.overview.loadingSteps}</div>
              ) : (
                renderProgressBlock(taskProgressItems)
              )}

              <div className="mt-auto flex flex-wrap gap-2 border-t pt-3">
                {cmd && (
                  <button type="button" className="ind-btn" onClick={() => void copyCommand('task-cmd', cmd)}>
                    {copiedId === 'task-cmd' ? <Check size={12} /> : <Terminal size={12} />}
                    <span>{copiedId === 'task-cmd' ? t.common.copied : t.overview.copyResumeCmd}</span>
                  </button>
                )}
                <HandoffButton sessionId={sid} />
                <button
                  type="button"
                  className="ind-btn ind-btn-sig"
                  onClick={() => {
                    setDrawer(null)
                    onShowEvents({ session_id: sid, title: topic.title, until_ms: null })
                  }}
                >
                  {t.overview.openInEvents}
                </button>
              </div>
            </>
          )
        })()}

        {drawer?.kind === 'machine' && activeMachine && (() => {
          const kind = inferHardwareKind(activeMachine)
          const st = evaluateDeviceStatus(activeMachine)
          return (
            <>
              <div className="flex items-center gap-3">
                <span className="hw-bay">
                  {uiPrefs.asset_pack === 'vector'
                    ? <VectorHardwareIcon kind={kind} />
                    : <img src={hardwareThumbUrl(uiPrefs.asset_pack, kind)} alt={activeMachine.label || activeMachine.id} width={44} height={44} />}
                </span>
                <div>
                  <strong className="text-15 font-semibold">{activeMachine.label || activeMachine.id}</strong>
                  <div className="ind-mono text-11 text-muted-foreground">
                    {activeMachine.os} · {st.label}
                  </div>
                </div>
              </div>

              <div className="step-item">
                <div className="step-top">
                  <span>{t.overview.ram}</span>
                  <span>{activeMachine.ram_free_gb != null ? `${t.overview.freeValue(activeMachine.ram_free_gb)} / ${activeMachine.ram_total_gb ?? '—'}G` : '—'}</span>
                </div>
                <div className="step-detail ind-mono text-11 text-muted-foreground">
                  {activeMachine.os === 'macos'
                    ? `${t.fleet.deviceDetail.swapUsed}: ${(activeMachine.swap_used_gb ?? 0).toFixed(1)} GB (${uiPrefs.allow_apple_swap ? `≤ ${uiPrefs.apple_swap_max_gb} GB` : t.settings.off})`
                    : activeMachine.role}
                </div>
              </div>

              {activeMachine.gpu && (
                <div className="step-item">
                  <div className="step-top">
                    <span>{t.overview.vram}</span>
                    <span>{t.overview.vramFreeOf(activeMachine.gpu.free_gb, activeMachine.gpu.total_gb)}</span>
                  </div>
                  <div className="step-detail">
                    {activeMachine.gpu.name}
                    {activeMachine.gpu.utilization_pct != null ? ` · GPU ${Math.round(activeMachine.gpu.utilization_pct)}%` : ''}
                  </div>
                </div>
              )}

              {activeMachine.disks.map(d => (
                <div key={d.mount} className="step-item">
                  <div className="step-top">
                    <span>{t.fleet.deviceDetail.mountFree(d.mount)}</span>
                    <span>{Math.round(d.free_gb)} / {Math.round(d.total_gb)} GB</span>
                  </div>
                </div>
              ))}

              {activeMachine.processes.length > 0 && (
                <div className="step-item">
                  <div className="step-top"><span>{t.fleet.deviceDetail.jobsSessions}</span><span>{activeMachine.processes.length}</span></div>
                  <div className="fold-raw mt-1">
                    {activeMachine.processes.slice(0, 6).map(p => (
                      <div key={p.pid}>
                        {p.name} ({p.workload}){p.vram_gb ? ` · VRAM ${p.vram_gb.toFixed(1)}G` : p.ram_gb ? ` · RAM ${p.ram_gb.toFixed(1)}G` : ''}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )
        })()}
      </SlideDrawer>

      {/* Real Multi-Machine Swimlane Timeline Drawer (泳道 + 任务 Title + 每一步在干什么) */}
      <SwimlaneDrawer
        open={drawer?.kind === 'timeline'}
        board={board}
        fleet={fleet}
        sortedTopics={sortedTopics}
        windowHours={windowHours}
        assetPack={uiPrefs.asset_pack}
        onChangeWindowHours={onChangeWindowHours}
        onShowEvents={onShowEvents}
        onClose={() => setDrawer(null)}
        onToast={onToast}
      />

      {/* Full Compute Advice & Dispatch Drawer (Pareto 耗时拆解 + 一键派活 Prompt/CLI + 排除原因) */}
      <ComputeAdviceDrawer
        open={drawer?.kind === 'advice'}
        fleet={fleet}
        workload={workload}
        projectName={sortedTopics[0]?.project_id ?? 'yunna'}
        onChangeWorkload={setWorkload}
        onClose={() => setDrawer(null)}
        onToast={onToast}
      />

      {storageOpen && (
        <StorageAuditModal devices={macAuditDevices} onClose={() => setStorageOpen(false)} />
      )}
    </>
  )
})
