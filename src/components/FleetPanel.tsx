import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUpRight, Box, Check, ChevronDown, Clock3, Cloud, CodeXml, Copy, CornerDownRight,
  Cpu, Earth, Film, GitBranch, HardDrive, Images, Laptop, LoaderCircle, Paintbrush,
  ScanSearch, Server, Terminal, Triangle, Video, X, Zap,
} from 'lucide-react'
import { useDismiss } from '../lib/use-dismiss'
import { displayProviderLabel, useI18n, type Locale, type Messages } from '../lib/i18n'
import { dateLocale } from '../lib/locale'
import type { BridgeClient, CloudPool, FleetDevice, FleetService, FleetSnapshot, Workload } from '../lib/stream-client'
import { StorageAuditModal } from './StorageAuditModal'
import { formatClock, formatStorageBytes as volume, formatToolLabel, formatWorkload } from '../lib/format'
import { SelectPopover } from './SelectPopover'

const jobIcons = [
  ['blender_3d', Box], ['video_encode', Film], ['veo_video', Video],
  ['cuda_12g', Cpu], ['cloud_gpu_24g_plus', Zap], ['cpu_build', Cpu],
  ['code_review', ScanSearch],
] as const

type Provider = CloudPool | FleetService
type Node = FleetDevice | Provider
const labels: Record<string, string> = { macbook: 'MacBook', mac_mini: 'Mac mini', mac: 'Mac', windows: 'Windows' }
const seconds = (t: Messages, s?: number | null) => s == null ? '—' : s < 120 ? t.fleet.approxSec(s) : t.fleet.approxMin(Math.ceil(s / 60))
const gb = (n?: number | null) => n == null ? '—' : `${Number(n.toFixed(1))} GB`
const time = (lang: Locale, s?: string | null) => s && Number.isFinite(Date.parse(s)) ? new Date(s).toLocaleString(dateLocale(lang), { hour12: false }) : '—'

function nameOf(node: Node, lang: Locale) {
  if ('role' in node && node.label === node.id) return labels[node.role] || node.label
  return displayProviderLabel(node.id, node.label, lang)
}

export function isPoolBusy(pool: CloudPool) {
  return (pool.active_sessions ?? 0) > 0 || (pool.burn_rate_ccu_per_hour ?? 0) > 0
}

function isProviderWorkbay(node: Provider): boolean {
  if (!('kind' in node)) return true // CloudPool ('colab' | 'flow')
  return node.kind === 'sandbox' || node.kind === 'custom'
}

function isProviderBusy(node: Provider): boolean {
  if (!('kind' in node)) return isPoolBusy(node) || Boolean(node.jobs?.some(j => j.state === 'running'))
  if (node.kind === 'sandbox') {
    return Boolean(node.limited) || (node.activity?.cloud_agents ?? 0) > 0
      || Boolean(node.jobs?.some(j => j.state === 'running'))
  }
  return node.status === 'busy' || Boolean(node.jobs?.some(j => j.state === 'running'))
}

function shellQuoteSingle(value: string): string {
  const clean = value.replace(/[\r\n\0]/g, '')
  if (/^[A-Za-z0-9_./:@=-]+$/.test(clean)) return clean
  return `'${clean.replace(/'/g, "'\\''")}'`
}

function cloudState(pool: CloudPool, t: Messages) {
  if (isPoolBusy(pool)) {
    const hw = pool.active_hardware?.[0]
    return hw ? t.fleet.cloudStates.occupiedWith(hw) : t.fleet.cloudStates.running
  }
  if (!pool.online) return t.fleet.cloudStates.disconnected
  if ((pool.balance_ccu ?? pool.balance_credits ?? 0) <= pool.safe_watermark) return t.fleet.cloudStates.lowBalance
  return t.fleet.cloudStates.ready
}

// A small, two-tone illustration for each station, sharing the hardware's status color.
function StationIcon({ kind }: { kind: string }) {
  const face = 'var(--station-face)'
  const shade = 'var(--station-shade)'
  return (
    <svg className="station-icon" viewBox="0 0 56 56" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
      {kind === 'macbook' ? <>
        <rect x="9" y="9" width="38" height="27" rx="3.5" fill={face} />
        <path d="M13 13h30v19H13z" fill={shade} strokeWidth="1.3" />
        <path d="m19 19 4 3-4 3m8 1h8" strokeWidth="2.2" />
        <path d="M9 36h38l6 7c0 2-2 3-4 3H7c-2 0-4-1-4-3z" fill={face} />
        <path d="M4 43h48M24 39h8" strokeWidth="1.2" />
      </> : kind === 'windows' ? <>
        <path d="m11 10 15-5 19 4v36l-15 6-19-5z" fill={shade} />
        <path d="m11 10 19 4 15-5M30 14v37" />
        <path d="M15 16v24l11 3V19z" fill={face} />
        <ellipse cx="37.5" cy="22" rx="4.4" ry="5.6" fill={face} />
        <ellipse cx="37.5" cy="35" rx="4.4" ry="5.6" fill={face} />
        <path d="m36 44 3-1m-22-6 7 2m-7-6 7 2" />
        <circle cx="37.5" cy="22" r="1.3" fill="currentColor" />
        <circle cx="37.5" cy="35" r="1.3" fill="currentColor" />
      </> : kind === 'colab' ? <>
        <path d="M17 39h-3a10 10 0 0 1-1-20 15 15 0 0 1 29-1A11 11 0 0 1 43 39h-4" fill={face} />
        <path d="M20 16q3-4 8-4" />
        <rect x="17" y="23" width="22" height="22" rx="5" fill={shade} />
        <rect x="23" y="29" width="10" height="10" rx="2" fill={face} />
        <path d="M24 19v4m8-4v4m-8 22v4m8-4v4M13 30h4m-4 8h4m22-8h4m-4 8h4" />
      </> : kind === 'flow' ? <>
        <path d="M7 20h42v22a4 4 0 0 1-4 4H11a4 4 0 0 1-4-4z" fill={face} />
        <path d="m7 21-2-8 40-9 2 8z" fill={shade} />
        <path d="m12 12 6 6m4-8 6 6m4-9 6 6M7 26h42" />
        <path d="m24 31 9 5-9 5z" fill="currentColor" />
      </> : <>
        <path d="M5 20v13q0 4 4 6l16 7q3 1 6 0l16-7q4-2 4-6V20" fill={shade} />
        <path d="M8 17 24 10q4-2 8 0l16 7q6 3 0 6l-16 7q-4 2-8 0L8 23q-6-3 0-6z" fill={face} />
        <path d="m28 17 6 3-6 3-6-3z" fill={shade} />
        <path d="m34 37 3-1m3-1 3-1" strokeWidth="2.5" />
        <circle cx="13" cy="33" r="1" fill="currentColor" />
      </>}
    </svg>
  )
}

interface MeshPoint {
  xPct: number
  yPct: number
  svgX: number
  svgY: number
}

function computeTrianglePositions(devices: FleetDevice[]): MeshPoint[] {
  const n = devices.length
  if (n === 0) return []
  if (n === 1) return [{ xPct: 50, yPct: 50, svgX: 180, svgY: 114 }]
  if (n === 2) {
    return [
      { xPct: 27, yPct: 54, svgX: 97, svgY: 123 },
      { xPct: 73, yPct: 54, svgX: 263, svgY: 123 },
    ]
  }
  if (n === 3) {
    return [
      { xPct: 50, yPct: 22, svgX: 180, svgY: 50 },
      { xPct: 20, yPct: 76, svgX: 72, svgY: 173 },
      { xPct: 80, yPct: 76, svgX: 288, svgY: 173 },
    ]
  }
  return devices.map((_, idx) => {
    const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / n
    const xPct = 50 + Math.cos(angle) * 33
    const yPct = 51 + Math.sin(angle) * 31
    return {
      xPct,
      yPct,
      svgX: (xPct / 100) * 360,
      svgY: (yPct / 100) * 228,
    }
  })
}

function orderDevicesForMesh(raw: FleetDevice[]): FleetDevice[] {
  if (raw.length < 3) return raw
  // Place always-on Hub / Mac mini at the apex, active laptop bottom-left, GPU workstation bottom-right.
  const apexScore = (d: FleetDevice) => (d.role === 'mac_mini' ? 0 : d.role === 'mac' ? 1 : d.role === 'macbook' ? 2 : 3)
  const sorted = raw.slice().sort((a, b) => apexScore(a) - apexScore(b))
  if (sorted.length === 3) {
    const apex = sorted[0]
    const rest = sorted.slice(1).sort((a, b) => (a.role === 'macbook' ? -1 : b.role === 'macbook' ? 1 : 0))
    return [apex, rest[0], rest[1]]
  }
  return sorted
}

function deviceQuickSpec(node: FleetDevice, t: Messages): string {
  if (!node.online) return t.fleet.states.offline
  if (node.gpu && node.gpu.free_gb != null) {
    return `VRAM ${Math.round(node.gpu.free_gb)}G`
  }
  if (node.ram_free_gb != null) {
    return `${t.flow.ram} ${Math.round(node.ram_free_gb)}G`
  }
  return t.fleet.states[node.state]
}

function TriangleMesh({
  devices,
  route,
  leftBayIds,
  rightBayIds,
  expanded,
  onSelect,
}: {
  devices: FleetDevice[]
  route: FleetSnapshot['recommendation']
  leftBayIds: Set<string>
  rightBayIds: Set<string>
  expanded: string | null
  onSelect: (id: string) => void
}) {
  const { lang, t } = useI18n()
  const pts = useMemo(() => computeTrianglePositions(devices), [devices])
  const originIdx = Math.max(0, devices.findIndex(d => d.local))
  const targetDeviceIdx = devices.findIndex(d => d.id === route.target_id)
  const backupDeviceIdx = devices.findIndex(d => d.id === route.fallback_id)
  const targetSide = route.target_id
    ? (leftBayIds.has(route.target_id) ? 'left' : rightBayIds.has(route.target_id) ? 'right' : null)
    : null
  const backupSide = route.fallback_id
    ? (leftBayIds.has(route.fallback_id) ? 'left' : rightBayIds.has(route.fallback_id) ? 'right' : null)
    : null

  const originPt = pts[originIdx] ?? { svgX: 180, svgY: 114 }
  const crossPath = (from: { svgX: number; svgY: number }, side: 'left' | 'right', yTarget: number) => {
    const endX = side === 'left' ? 6 : 354
    const ctrlX = side === 'left' ? Math.min(from.svgX - 28, 72) : Math.max(from.svgX + 28, 288)
    return `M ${from.svgX} ${from.svgY} Q ${ctrlX} ${yTarget} ${endX} ${yTarget}`
  }

  return (
    <div className="star-mesh-stage">
      <div className="star-col-head">
        <span className="star-col-title"><Laptop size={14} />{t.starRing.centerMeshTitle}</span>
        <span className="star-col-sub">{t.starRing.centerMeshSub}</span>
      </div>

      <div className="star-triangle-canvas">
        <svg className="star-triangle-svg" viewBox="0 0 360 228" preserveAspectRatio="none" aria-hidden="true" fill="none">
          {/* Concentric orbital guide rings */}
          <ellipse cx="180" cy="126" rx="134" ry="82" className="star-orbit-ring" />
          <ellipse cx="180" cy="126" rx="76" ry="48" className="star-orbit-ring star-orbit-inner" />

          {/* Structural device mesh edges */}
          {pts.length >= 2 && pts.map((p, i) => {
            const next = pts[(i + 1) % pts.length]
            if (pts.length === 2 && i === 1) return null
            return (
              <line key={`edge-${i}`} x1={p.svgX} y1={p.svgY} x2={next.svgX} y2={next.svgY} className="star-mesh-edge" />
            )
          })}

          {/* Active primary dispatch beam (intra-triangle or cross-tier into Left/Right Cloud Workbay) */}
          {targetDeviceIdx >= 0 && targetDeviceIdx !== originIdx && pts[targetDeviceIdx] && (
            <>
              <line
                x1={originPt.svgX}
                y1={originPt.svgY}
                x2={pts[targetDeviceIdx].svgX}
                y2={pts[targetDeviceIdx].svgY}
                className="track-primary"
              />
              <line
                x1={originPt.svgX}
                y1={originPt.svgY}
                x2={pts[targetDeviceIdx].svgX}
                y2={pts[targetDeviceIdx].svgY}
                className="track-signal"
              />
            </>
          )}
          {targetSide && (
            <g className="star-cross-beam">
              <path d={crossPath(originPt, targetSide, 78)} className="track-primary" />
              <path d={crossPath(originPt, targetSide, 78)} className="track-signal" />
            </g>
          )}

          {/* Backup relay beam */}
          {backupDeviceIdx >= 0 && pts[backupDeviceIdx] && (
            <line
              x1={(targetDeviceIdx >= 0 && pts[targetDeviceIdx] ? pts[targetDeviceIdx] : originPt).svgX}
              y1={(targetDeviceIdx >= 0 && pts[targetDeviceIdx] ? pts[targetDeviceIdx] : originPt).svgY}
              x2={pts[backupDeviceIdx].svgX}
              y2={pts[backupDeviceIdx].svgY}
              className="track-backup"
            />
          )}
          {backupSide && (
            <path
              d={crossPath(targetDeviceIdx >= 0 && pts[targetDeviceIdx] ? pts[targetDeviceIdx] : originPt, backupSide, 152)}
              className="track-backup star-cross-beam"
            />
          )}
        </svg>

        {/* Crisp HTML edge relation pills (never horizontally stretched by SVG preserveAspectRatio) */}
        {pts.length === 3 && pts.map((p, i) => {
          const next = pts[(i + 1) % pts.length]
          const midXPct = (p.xPct + next.xPct) / 2
          const midYPct = (p.yPct + next.yPct) / 2 + (i === 1 ? 6 : -3)
          const edgeLabel = i === 0 ? t.starRing.edgeSync : i === 1 ? t.starRing.edgeRelay : t.starRing.edgeCompute
          return (
            <span
              key={`pill-${i}`}
              className="star-edge-pill"
              style={{ left: `${midXPct}%`, top: `${midYPct}%` }}
              aria-hidden="true"
            >
              {edgeLabel}
            </span>
          )
        })}

        {devices.map((node, idx) => {
          const pt = pts[idx] ?? { xPct: 50, yPct: 50 }
          const primary = node.id === route.target_id
          const backup = node.id === route.fallback_id
          const open = node.id === expanded
          const state = t.fleet.states[node.state]
          const tone = !node.online || node.state === 'unknown' ? 'muted' : node.state === 'idle' ? 'free'
            : node.state === 'active' ? 'light' : node.state === 'releasing' ? 'soon' : 'busy'
          const label = nameOf(node, lang)
          return (
            <button
              key={node.id}
              type="button"
              className="fleet-station star-vertex"
              style={{ left: `${pt.xPct}%`, top: `${pt.yPct}%` }}
              data-node={node.id}
              data-tone={tone}
              data-route={primary ? 'primary' : backup ? 'backup' : undefined}
              aria-label={t.fleet.stationAria(label, state, open)}
              aria-expanded={open}
              onClick={() => onSelect(node.id)}
            >
              <span className="station-orbit">
                <StationIcon kind={node.role} />
                <span className="station-lamp" />
              </span>
              <span className="station-name" title={node.label}>
                <span className="truncate">{label}</span>
                <ChevronDown size={11} className={open ? 'rotate-180' : ''} />
              </span>
              <span className="station-state">{state} · {deviceQuickSpec(node, t)}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function buildDispatchTemplates(
  node: Provider,
  workload: Workload,
  projectName: string | null | undefined,
  lang: Locale,
): { agentPrompt: string; cliCmd: string } {
  const proj = projectName && projectName.trim() ? projectName.trim() : 'current-workspace'
  const safeProjArg = shellQuoteSingle(proj)
  const jobLabel = formatWorkload(workload, lang)

  if (node.id === 'colab') {
    const ready = !('kind' in node) && node.binding.status === 'ready'
    return {
      agentPrompt: lang === 'en'
        ? `Dispatch "${jobLabel}" for project "${proj}" onto Google Colab via yunna-agy-bridge / colab-operator: 1) run preflight CCU balance & active runtime check; 2) execute the job on L4/A100; 3) verify output and immediately disconnect/teardown the Colab VM in postflight.`
        : `请把项目「${proj}」的「${jobLabel}」任务派发到 Google Colab 执行（走 yunna-agy-bridge / colab-operator）：1）前置核验 CCU 余额与当前活跃会话；2）挂载合适 GPU 跑完任务并取回产物；3）后置必须断开并释放 Colab 实例，确认回到 0 燃烧。`,
      cliCmd: ready ? `colab run --project ${safeProjArg} --workload ${workload}` : 'colab auth status',
    }
  }
  if (node.id === 'flow') {
    const ready = !('kind' in node) && node.binding.status === 'ready'
    return {
      agentPrompt: lang === 'en'
        ? `Prepare "${jobLabel}" for project "${proj}" in Google Flow: check live credit balance first, stage prompts/ingredients in checkpoint mode, and pause for confirmation before spending credits.`
        : `请为项目「${proj}」在 Google Flow 准备「${jobLabel}」制作：先核验当前 Credits 水位，按 checkpoint 模式备齐分镜与参数，扣点生成前停下等我确认。`,
      cliCmd: ready ? 'gflow get-credits && gflow list-projects' : 'gflow auth-status',
    }
  }
  if (node.id === 'claude_cloud') {
    const hasCloud = 'kind' in node && Boolean(node.capabilities?.cloud)
    const promptArg = shellQuoteSingle(`Run ${jobLabel} for ${proj}`)
    return {
      agentPrompt: lang === 'en'
        ? `Delegate "${jobLabel}" for "${proj}" to a parallel Claude Cloud session: verify read-only branch state first and return a concise verification summary.`
        : `请将项目「${proj}」的「${jobLabel}」任务分派至 Claude Cloud 并行执行：先只读核对分支状态，完成后带回验证结果与精简摘要。`,
      cliCmd: hasCloud ? `claude --cloud ${promptArg}` : `claude ${promptArg}`,
    }
  }
  if (node.id === 'codex_cloud') {
    const hasCloud = 'kind' in node && Boolean(node.capabilities?.cloud)
    const promptArg = shellQuoteSingle(`Run ${jobLabel} verification for ${proj}`)
    return {
      agentPrompt: lang === 'en'
        ? `Run "${jobLabel}" for "${proj}" in Codex Cloud sandbox: verify tests and constraints before returning the patch report.`
        : `请把项目「${proj}」的「${jobLabel}」提交到 Codex Cloud 沙盒并行跑完测试与审查，完成后汇报核验结论。`,
      cliCmd: hasCloud ? `codex exec --cloud ${promptArg}` : `codex exec ${promptArg}`,
    }
  }
  const label = displayProviderLabel(node.id, node.label, lang)
  return {
    agentPrompt: lang === 'en'
      ? `Dispatch "${jobLabel}" for "${proj}" to ${label}, verifying quota before launch and confirming clean release afterward.`
      : `请将项目「${proj}」的「${jobLabel}」派发至 ${label} 执行，前置核对额度并在结束后确认释放资源。`,
    cliCmd: `# ${label} (${workload})`,
  }
}

function workbayQuotaBadge(node: Provider, t: Messages): string {
  if (!('kind' in node)) {
    const val = node.balance_ccu ?? node.balance_credits
    if (val != null) return `${val.toLocaleString()} ${node.id === 'colab' ? 'CCU' : 'Cr'}`
    return cloudState(node, t)
  }
  if (node.kind === 'sandbox') {
    const win = node.rolling?.windows?.[0]
    if (win) return `${win.used_percent}%`
    if (node.rolling?.calls_5h != null) return `5h · ${node.rolling.calls_5h}`
  }
  return serviceState(node, t)
}

function workbaySlotText(node: Provider, busy: boolean, lang: Locale, t: Messages): string {
  const runningJob = node.jobs?.find(j => j.state === 'running')
  if (runningJob) {
    const jobText = formatWorkload(runningJob.workload, lang)
    return runningJob.project_id ? `${runningJob.project_id} · ${jobText}` : jobText
  }
  if (!('kind' in node) && busy) {
    const hw = node.active_hardware?.[0]
    const rate = node.burn_rate_ccu_per_hour
    if (hw && rate) return `${hw} · ${rate} CCU/h`
    if (hw) return t.fleet.cloudStates.occupiedWith(hw)
    return t.starRing.activeSlot
  }
  if ('kind' in node && node.kind === 'sandbox' && busy) {
    const agents = node.activity?.cloud_agents
    if (agents) return `${t.fleet.service.cloudAgents} ×${agents}`
    if (node.limited) return t.fleet.service.windowFull
    return t.starRing.activeSlot
  }
  if (!node.online || (!('kind' in node) && node.source === 'unverified')) {
    return t.starRing.idleUnverified
  }
  return t.starRing.idleZeroBurn
}

function WorkbayCard({
  node,
  workload,
  projectName,
  primary,
  backup,
  detailOpen,
  dispatchOpen,
  onToggleDetail,
  onToggleDispatch,
  onCloseDispatch,
}: {
  node: Provider
  workload: Workload
  projectName: string | null | undefined
  primary: boolean
  backup: boolean
  detailOpen: boolean
  dispatchOpen: boolean
  onToggleDetail: () => void
  onToggleDispatch: () => void
  onCloseDispatch: () => void
}) {
  const { lang, t } = useI18n()
  const busy = isProviderBusy(node)
  const service = 'kind' in node ? node : null
  const name = service
    ? displayProviderLabel(node.id, node.label, lang)
    : node.id === 'colab' ? 'Google Colab' : 'Google Flow'
  const Icon = service?.kind === 'sandbox'
    ? (node.id === 'codex_cloud' ? Terminal : CodeXml)
    : Server

  return (
    <div
      className="workbay-card"
      data-node={node.id}
      data-online={node.online || busy}
      data-busy={busy || undefined}
      data-route={primary ? 'primary' : backup ? 'backup' : undefined}
    >
      <div className="workbay-head">
        <span className="service-icon">
          {service ? <Icon size={17} /> : <StationIcon kind={node.id} />}
          <i />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-1.5">
            <span className="workbay-name truncate" title={name}>{name}</span>
            <span className="workbay-quota">{workbayQuotaBadge(node, t)}</span>
          </div>
        </div>
      </div>

      <div className="workbay-slot" data-active={busy}>
        <span className="workbay-slot-dot" aria-hidden="true" />
        <span className="truncate">{workbaySlotText(node, busy, lang, t)}</span>
      </div>

      <div className="workbay-actions">
        <button
          type="button"
          className="workbay-btn"
          data-node={node.id}
          aria-expanded={detailOpen}
          onClick={onToggleDetail}
        >
          <span>{t.starRing.detailBtn}</span>
          <ChevronDown size={12} className={detailOpen ? 'rotate-180' : ''} />
        </button>
        <button
          type="button"
          className="workbay-btn workbay-dispatch-trigger"
          aria-expanded={dispatchOpen}
          onClick={onToggleDispatch}
        >
          <span>{busy ? `+ ${t.starRing.appendBtn}` : `+ ${t.starRing.dispatchBtn}`}</span>
          <ArrowUpRight size={12} />
        </button>
      </div>

      {/* Rendered directly below `.workbay-actions` so `+ 派活` preserves 0.0px screen coordinate stability at every width */}
      {dispatchOpen && (
        <DispatchGuideBar
          node={node}
          workload={workload}
          projectName={projectName}
          onClose={onCloseDispatch}
        />
      )}
    </div>
  )
}

function DispatchGuideBar({
  node,
  workload,
  projectName,
  onClose,
}: {
  node: Provider
  workload: Workload
  projectName: string | null | undefined
  onClose: () => void
}) {
  const { lang, t } = useI18n()
  const [copiedKind, setCopiedKind] = useState<'agent' | 'cli' | null>(null)
  const name = 'kind' in node
    ? displayProviderLabel(node.id, node.label, lang)
    : node.id === 'colab' ? 'Google Colab' : 'Google Flow'
  const jobLabel = formatWorkload(workload, lang)
  const { agentPrompt, cliCmd } = useMemo(
    () => buildDispatchTemplates(node, workload, projectName, lang),
    [node, workload, projectName, lang],
  )

  useEffect(() => {
    if (!copiedKind) return
    const id = window.setTimeout(() => setCopiedKind(null), 2200)
    return () => window.clearTimeout(id)
  }, [copiedKind])

  const copyText = async (kind: 'agent' | 'cli', value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKind(kind)
    } catch (err) {
      void err
    }
  }

  return (
    <div className="star-dispatch-bar" role="region" aria-label={t.starRing.dispatchBarTitle(name, jobLabel)}>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-12 font-semibold text-foreground">
          <span>{t.starRing.dispatchBarTitle(name, jobLabel)}</span>
          <span className="star-dispatch-guardrail">{t.starRing.dispatchGuardrail}</span>
        </div>
        <code className="mt-1 block truncate font-mono text-11 text-muted-foreground" title={cliCmd}>
          {cliCmd}
        </code>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="star-dispatch-copy star-dispatch-primary"
          onClick={() => void copyText('agent', agentPrompt)}
        >
          {copiedKind === 'agent' ? <Check size={13} /> : <Copy size={13} />}
          <span>{copiedKind === 'agent' ? t.common.copied : t.starRing.copyAgentPrompt}</span>
        </button>
        <button
          type="button"
          className="star-dispatch-copy"
          onClick={() => void copyText('cli', cliCmd)}
        >
          {copiedKind === 'cli' ? <Check size={13} /> : <Terminal size={13} />}
          <span>{copiedKind === 'cli' ? t.common.copied : t.starRing.copyDirectCli}</span>
        </button>
        <button
          type="button"
          aria-label={t.common.close}
          className="rounded p-1.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </div>
    </div>
  )
}

function Decision({ fleet, nodes }: { fleet: FleetSnapshot; nodes: Node[] }) {
  const { lang, t } = useI18n()
  const route = fleet.recommendation
  const target = nodes.find(n => n.id === route.target_id)
  const backup = nodes.find(n => n.id === route.fallback_id)
  const [lead, second] = route.candidates
  const diverted = route.excluded.find(n => n.reason === 'owner_gaming_or_active' || n.reason === 'offline')
  const lost = nodes.find(n => n.id === diverted?.id)
  const name = target ? nameOf(target, lang) : ''
  const timing = route.mode === 'wait'
    ? (target && 'gpu' in target && target.gpu ? t.fleet.decision.releasingVram(seconds(t, route.wait_s)) : t.fleet.decision.releasingRam(seconds(t, route.wait_s)))
    : route.mode === 'relay' && lost ? `${nameOf(lost, lang)} ${diverted?.reason === 'offline' ? t.fleet.decision.divertedOffline : t.fleet.decision.divertedActive}`
    : lead?.source === 'cloud' ? (lead.wait_s == null ? t.fleet.decision.quotaOk : t.fleet.decision.coldStart(seconds(t, lead.wait_s)))
    : lead?.source === 'sandbox' ? (lead.check_window ? t.fleet.decision.windowUnverified : t.fleet.decision.windowReady)
    : target ? t.fleet.decision.readyNow : t.fleet.decision.noNodes
  const whyText = lead?.score_reason
    ? (() => {
        const cn = lead.score_reason.indexOf('，')
        if (cn >= 0) return lead.score_reason.slice(cn + 1)
        const en = lead.score_reason.indexOf(', ')
        return en >= 0 ? lead.score_reason.slice(en + 2) : lead.score_reason
      })()
    : ''
  return (
    <div className="star-decision-inline" aria-live="polite">
      <span className="star-decision-target">
        {target ? <>{route.mode === 'wait' ? t.fleet.decision.wait : route.mode === 'relay' ? t.fleet.decision.relay : t.fleet.decision.primary} <strong>{name}</strong></> : t.fleet.decision.hold}
      </span>
      <span className="star-decision-chip"><Clock3 size={13} />{timing}</span>
      <span className="star-decision-backup">
        <CornerDownRight size={13} />
        {backup ? t.fleet.decision.backupRelay(nameOf(backup, lang), second?.accelerator ?? '', second?.source === 'cloud' ? second.wait_s : null) : t.fleet.decision.backupNone}
      </span>
      {whyText && <span className="star-decision-why truncate" title={lead?.score_reason}>{whyText}</span>}
    </div>
  )
}

function PromptRow({ prompt, bytes, complete, onAudit, archive = false }: {
  prompt: string | null; bytes: number; complete: boolean; onAudit?: () => void; archive?: boolean
}) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const [feedback, setFeedback] = useState<'copied' | 'failed' | null>(null)
  const root = useRef<HTMLDivElement>(null)
  useDismiss(root, expanded, '.cleanup-text, .fleet-preview, .fleet-copy', () => setExpanded(false))
  useEffect(() => {
    if (!feedback) return
    const id = window.setTimeout(() => setFeedback(null), 2400)
    return () => window.clearTimeout(id)
  }, [feedback])
  const copy = async () => {
    if (!prompt) return
    try {
      await navigator.clipboard.writeText(prompt)
      setFeedback('copied')
    } catch {
      setExpanded(true)
      setFeedback('failed')
    }
  }
  return (
    <div className="fleet-cleanup" ref={root} data-archive={archive}>
      <div className="cleanup-row">
        <div className="flex min-w-0 items-center gap-2">
          <HardDrive size={16} className="shrink-0 text-muted-foreground" />
          <span>{onAudit && <span className="cleanup-category">{t.fleet.prompt.storageCategory}</span>}
            {archive ? prompt ? <>{t.fleet.prompt.archivable} <strong>{volume(bytes)}</strong></> : complete ? t.fleet.prompt.noArchive : t.fleet.scanIncomplete
              : bytes > 0 ? <>{t.fleet.prompt.reclaimable} <strong>{volume(bytes)}</strong></> : complete ? t.fleet.prompt.noReclaim : t.fleet.scanIncomplete}
            {!complete && bytes > 0 && ` · ${t.fleet.prompt.partial}`}
          </span>
        </div>
        <div className="flex items-center gap-1">
          {onAudit && <button className="fleet-preview audit-open" onClick={onAudit} aria-haspopup="dialog">
            <ScanSearch size={14} />{t.fleet.prompt.deepAudit}
          </button>}
          <button className="fleet-preview" disabled={!prompt} aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
            {expanded ? t.common.collapse : t.common.preview} <ChevronDown size={13} className={expanded ? 'rotate-180' : ''} />
          </button>
          <button className="fleet-copy" disabled={!prompt} onClick={copy} aria-live="polite">
            {feedback === 'copied' ? <Check size={14} /> : <Copy size={14} />}
            {feedback === 'copied' ? t.common.copied : feedback === 'failed' ? t.fleet.prompt.copyManual : archive ? t.fleet.prompt.copyArchive : t.fleet.prompt.copyCleanup}
          </button>
        </div>
      </div>
      {expanded && prompt && <pre tabIndex={0} className="cleanup-text">{prompt}</pre>}
    </div>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return <div className="fleet-stat"><span>{label}</span><span>{value}</span></div>
}

function mountConfig(fleet: FleetSnapshot, client: BridgeClient) {
  const mount = fleet.mount ?? { command: 'yunna-agy-bridge', args: ['--stdio'], env: {} }
  if (client === 'claude') return JSON.stringify({ mcpServers: { 'yunna-agy': mount } }, null, 2)
  const env = Object.entries(mount.env)
  return [
    '[mcp_servers.yunna-agy]',
    'command = ' + JSON.stringify(mount.command),
    'args = ' + JSON.stringify(mount.args),
    'env_vars = ["ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN", "ANTIGRAVITY_PROJECT_ID"]',
    ...(env.length ? ['[mcp_servers.yunna-agy.env]', ...env.map(([k, v]) => k + ' = ' + JSON.stringify(v))] : []),
  ].join('\n')
}

function BridgeRow({ fleet, client }: { fleet: FleetSnapshot; client: BridgeClient }) {
  const { t } = useI18n()
  const [feedback, setFeedback] = useState<'copied' | 'failed' | null>(null)
  const name = client === 'claude' ? 'Claude Code' : 'Codex'
  const configured = fleet.access?.configured[client]
  const installed = fleet.access?.cli[client]
  const config = mountConfig(fleet, client)
  useEffect(() => {
    if (feedback !== 'copied') return
    const timer = window.setTimeout(() => setFeedback(null), 2000)
    return () => window.clearTimeout(timer)
  }, [feedback])
  async function copy() {
    try {
      await navigator.clipboard.writeText(config)
      setFeedback('copied')
    } catch {
      setFeedback('failed')
    }
  }
  return (
    <>
      <div className="bridge-row">
        <span>{name}</span>
        <span data-ready={Boolean(installed && configured)}>{installed === false ? t.fleet.bridge.notInstalled
          : installed == null || configured == null ? t.fleet.bridge.unverified : configured ? t.fleet.bridge.configured : t.fleet.bridge.available}</span>
        <button className="bridge-copy" data-mcp={client} aria-label={t.fleet.bridge.copyAria(name)} onClick={copy}>
          {feedback === 'copied' ? <><Check size={12} />{t.common.copied}</> : <><Copy size={12} />{t.fleet.bridge.copyMcp}</>}
        </button>
      </div>
      {feedback === 'failed' && <pre tabIndex={0} className="bridge-config">{config}</pre>}
    </>
  )
}

const presence = (t: Messages, v: boolean | null) => v == null ? t.fleet.presence.unknown : v ? t.fleet.presence.installed : t.fleet.presence.missing

function CloudDetail({ node, fleet }: { node: CloudPool; fleet: FleetSnapshot }) {
  const { lang, t } = useI18n()
  const { access } = fleet
  if (!access) return <div className="p-4 text-12">{t.fleet.cloudDetail.disconnected}</div>
  const { binding } = node
  const colab = node.id === 'colab'
  const cli = colab ? 'colab' : 'gflow'
  const plugin = colab ? 'google-colab' : 'antigravity-flow'
  const account = binding.profile === '[REDACTED_EMAIL]' ? t.fleet.cloudDetail.emailRedacted : binding.profile
  const ready = access.ls_online && access.plugins[node.id] && binding.status === 'ready'
  return (
    <div className="fleet-detail cloud-detail">
      <section>
        <h3>Google {node.label}<span data-ready={binding.status === 'ready'}>{t.fleet.bindingStatus[binding.status]}</span></h3>
        <Stat label={t.fleet.cloudDetail.fixedAccount} value={binding.mode === 'adc' || binding.mode === 'oauth2' ? `--auth=${binding.mode}` : account ?? '—'} />
        <Stat label={cli} value={presence(t, access.cli[cli])} />
        <Stat label={node.online && node.source === 'cli' ? t.fleet.cloudDetail.currentBalance : t.fleet.cloudDetail.lastBalance} value={`${(node.balance_ccu ?? node.balance_credits)?.toLocaleString() ?? '—'} ${colab ? 'CCU' : 'Credits'}`} />
        <Stat label={t.fleet.cloudDetail.safeWatermark} value={String(node.safe_watermark)} />
        {colab ? <>
          <Stat label={t.fleet.cloudDetail.activeSessions} value={String(node.active_sessions ?? '—')} />
          {(isPoolBusy(node) || Boolean(node.active_hardware?.length)) && (
            <Stat label={t.fleet.cloudDetail.activeHardware} value={node.active_hardware?.length ? node.active_hardware.join(', ') : '—'} />
          )}
          <Stat label={t.fleet.cloudDetail.burnRate} value={`${node.burn_rate_ccu_per_hour ?? '—'} CCU/h`} />
        </> : <Stat label={t.fleet.cloudDetail.lastSpend} value={time(lang, node.last_spent_at)} />}
      </section>
      <section>
        <h3>{t.fleet.cloudDetail.quotaLedger}</h3>
        <Stat label={t.fleet.cloudDetail.lastChecked} value={time(lang, node.last_checked_at)} />
        <Stat label={t.fleet.cloudDetail.preflight} value={node.skip_preflight ? t.fleet.cloudDetail.skipPreflight : t.fleet.cloudDetail.needPreflight} />
        <Stat label={t.fleet.cloudDetail.postflight} value={node.postflight_confirmed ? t.fleet.cloudDetail.postflightConfirmed : t.fleet.cloudDetail.postflightAlways} />
        {node.cold_start_s != null && <Stat label={t.fleet.cloudDetail.coldStart} value={seconds(t, node.cold_start_s)} />}
      </section>
      <section>
        <h3>{t.fleet.cloudDetail.agentAccess}</h3>
        <div className="bridge-row">
          <span>Antigravity</span>
          <span data-ready={Boolean(ready)}>{!access.ls_online ? t.fleet.cloudDetail.lsOffline : ready ? t.fleet.cloudDetail.relayReady : t.fleet.cloudDetail.lsOnline}</span>
          <span>agy {presence(t, access.cli.agy)}</span>
        </div>
        <Stat label={plugin} value={presence(t, access.plugins[node.id])} />
        <BridgeRow fleet={fleet} client="claude" />
        <BridgeRow fleet={fleet} client="codex" />
      </section>
    </div>
  )
}

function serviceState(node: Provider, t: Messages) {
  if (!('kind' in node)) return cloudState(node, t)
  if (!node.online) return node.kind === 'port' ? t.fleet.service.unlinked : t.fleet.cloudStates.disconnected
  switch (node.kind) {
    case 'sandbox': return node.limited ? t.fleet.service.windowFull : node.host_sessions ? t.fleet.service.hostSessions(node.host_sessions) : t.fleet.service.detected
    case 'storage': return node.free_bytes == null ? t.fleet.service.connected : t.fleet.service.freePrefix(volume(node.free_bytes))
    case 'images': return t.fleet.service.imagesCount(node.count ?? 0)
    case 'port': return t.fleet.service.projectsCount(node.projects?.length ?? 0)
    case 'egress': return node.domains?.length ? t.fleet.service.egressCount(node.domains.length) : t.fleet.service.detected
    case 'extension': return t.fleet.service.detected
    case 'tripo': return node.balance === 0 ? t.fleet.service.depleted : t.fleet.cloudStates.ready
    default: return node.status === 'busy' ? t.fleet.states.busy : node.status === 'idle' ? t.fleet.states.idle : t.fleet.cloudStates.ready
  }
}

function ServiceDetail({ node, fleet }: { node: FleetService; fleet: FleetSnapshot }) {
  const { lang, t } = useI18n()
  const { capabilities: caps, rolling, activity } = node
  const format = (n?: number | null) => n == null ? '—' : n.toLocaleString()
  const size = (bytes?: number | null) => bytes == null ? '—' : volume(bytes)
  const sums = fleet.archive_candidates.map(group => ({
    name: group.project_id, bytes: group.files.reduce((sum, f) => sum + f.bytes, 0),
  }))
  const metricLabels: Record<string, string> = t.fleet.service.metrics
  const claude = node.host === 'claude'
  const label = displayProviderLabel(node.id, node.label, lang)
  return <>
    <div className="fleet-detail">
      <section>
        <h3>{label} · {serviceState(node, t)}</h3>
        {caps && <>
          <Stat label={claude ? 'claude --cloud' : 'codex exec --cloud'} value={caps.cloud ? t.fleet.service.supported : t.fleet.service.notDetected} />
          {claude ? <>
            <Stat label="--teleport" value={caps.teleport ? t.fleet.service.supported : t.fleet.service.notDetected} />
            <Stat label="ultrareview --json" value={caps.ultrareview ? t.fleet.service.supported : t.fleet.service.notDetected} />
          </> : <Stat label="--env" value={caps.environment ? t.fleet.service.supported : t.fleet.service.notDetected} />}
          <Stat label={t.fleet.service.activeSessions} value={format(node.host_sessions)} />
          <Stat label={claude ? t.fleet.service.activeAgents : t.fleet.service.recentThreads} value={format(activity?.active_agents ?? activity?.recent_threads)} />
          <Stat label={claude ? t.fleet.service.cloudAgents : t.fleet.service.cloudThreads} value={format(activity?.cloud_agents ?? activity?.cloud_threads)} />
        </>}
        {node.kind === 'storage' && <>
          <Stat label={t.fleet.service.usedTotal} value={size(node.used_bytes) + ' / ' + size(node.total_bytes)} />
          <Stat label={t.fleet.service.available} value={size(node.free_bytes)} />
          <Stat label={t.fleet.service.lastCheck} value={node.checked_ms ? formatClock(node.checked_ms) : '—'} />
        </>}
        {node.kind === 'tripo' && <>
          <Stat label={t.fleet.service.balance} value={format(node.balance)} />
          <Stat label={t.fleet.service.frozen} value={format(node.frozen)} />
        </>}
        {node.kind === 'images' && <Stat label="generated_images" value={format(node.count)} />}
        {node.kind === 'extension' && <Stat label={t.fleet.service.host} value="Claude" />}
        {node.projects?.map(p => <Stat key={p} label={p} value={label} />)}
        {node.domains?.map(d => <Stat key={d} label={d} value={fleet.projects.filter(p => p.domains.includes(d)).map(p => p.project_id).join(' · ')} />)}
        {Object.entries(node.metrics ?? {}).map(([key, n]) => <Stat key={key} label={metricLabels[key] ?? key} value={format(n)} />)}
      </section>
      {caps && <section>
        <h3>{claude ? 'Claude' : 'Codex'} · {t.fleet.service.hostWindow}</h3>
        <Stat label={t.fleet.service.calls5h} value={format(rolling?.calls_5h)} />
        <Stat label={t.fleet.service.calls7d} value={format(rolling?.calls_7d)} />
        {!rolling?.windows.length && <Stat label={t.fleet.service.usedRatio} value="—" />}
        {rolling?.windows.map((w, i) => <Stat key={i} label={w.minutes % 60 ? t.fleet.service.minutes(w.minutes) : t.fleet.service.hours(w.minutes / 60)}
          value={`${w.used_percent}% · ${t.fleet.service.resetsAt(time(lang, new Date(w.reset_ms).toISOString()))}`} />)}
      </section>}
      {node.kind === 'storage' && <section>
        <h3>/Project-Archive/</h3>
        {sums.map(p => <Stat key={p.name} label={p.name} value={volume(p.bytes)} />)}
      </section>}
    </div>
    {node.kind === 'storage' && <PromptRow archive prompt={fleet.archive_prompt}
      bytes={sums.reduce((sum, p) => sum + p.bytes, 0)} complete={!fleet.project_error} />}
  </>
}

function EcosystemShelf({
  items,
  domains,
  expanded,
  onSelect,
}: {
  items: FleetService[]
  domains: string[]
  expanded: string | null
  onSelect: (id: string) => void
}) {
  const { lang, t } = useI18n()
  const ports = items.filter(n => n.kind === 'port' || n.kind === 'egress')
  const services = items.filter(n => n.kind !== 'port' && n.kind !== 'egress')
  const extraDomains = [...new Set(domains)].filter(d => !ports.some(n => n.domains?.includes(d)))
  if (!services.length && !ports.length && !extraDomains.length) return null

  return (
    <div className="star-ecosystem-shelf">
      <span className="star-shelf-label">{t.starRing.ecosystemShelf}</span>
      <div className="star-shelf-items">
        {services.map(n => {
          const Icon = n.id === 'drive' ? Triangle : n.id === 'tripo' ? Box : n.kind === 'images' ? Images : Paintbrush
          const name = displayProviderLabel(n.id, n.label, lang)
          return (
            <button
              key={n.id}
              type="button"
              className="star-shelf-chip"
              data-node={n.id}
              data-online={n.online}
              aria-expanded={n.id === expanded}
              onClick={() => onSelect(n.id)}
              title={`${name} · ${serviceState(n, t)}`}
            >
              <Icon size={13} />
              <span className="font-medium text-foreground">{name}</span>
              <span className="text-muted-foreground">{serviceState(n, t)}</span>
            </button>
          )
        })}

        {ports.map(n => (
          <button
            key={n.id}
            type="button"
            className="star-shelf-chip"
            data-node={n.id}
            data-online={n.online}
            aria-expanded={n.id === expanded}
            onClick={() => onSelect(n.id)}
            title={`${n.label} · ${serviceState(n, t)}`}
          >
            {n.kind === 'port' ? <GitBranch size={12} /> : <Earth size={12} />}
            <span>{n.label}</span>
            <span className="text-muted-foreground">{serviceState(n, t)}</span>
            {Boolean(n.domains?.length) && (
              <span className="project-domain truncate">
                {n.domains?.[0]}{n.domains && n.domains.length > 1 ? ` +${n.domains.length - 1}` : ''}
              </span>
            )}
          </button>
        ))}

        {extraDomains.map(domain => (
          <span key={domain} className="project-domain">
            <Earth size={12} />
            <span className="truncate">{domain}</span>
          </span>
        ))}
      </div>
    </div>
  )
}

function NodeDetail({ node, fleet }: { node: Node; fleet: FleetSnapshot }) {
  const { lang, t } = useI18n()
  if ('kind' in node) return <ServiceDetail node={node} fleet={fleet} />
  if (!('os' in node)) return <CloudDetail node={node} fleet={fleet} />
  if (!node.online) return <div className="p-4 text-13">{node.id} · {node.reason === 'ssh_timeout' ? t.fleet.deviceDetail.sshTimeout : node.reason === 'probe_failed' ? t.fleet.deviceDetail.probeFailed : t.fleet.deviceDetail.offline}</div>
  const invKinds: Record<string, string> = t.fleet.inventoryKinds
  return (
    <>
      <div className="fleet-detail">
        <section>
          <h3>{node.id}{node.local && ` · ${t.common.local}`}</h3>
          <Stat label={t.fleet.deviceDetail.ramFree} value={`${gb(node.ram_free_gb)} / ${gb(node.ram_total_gb)}`} />
          <Stat label={t.fleet.deviceDetail.ramFreePct} value={node.memory_free_pct == null ? '—' : `${Math.round(node.memory_free_pct)}%`} />
          {node.os === 'macos' ? <Stat label={t.fleet.deviceDetail.swapUsed} value={gb(node.swap_used_gb)} />
            : <Stat label={t.fleet.deviceDetail.desktop} value={node.locked == null ? '—' : node.locked ? t.fleet.deviceDetail.locked : t.fleet.deviceDetail.unlocked} />}
          {node.gpu && <>
            <Stat label={node.gpu.name} value={node.gpu.utilization_pct == null ? '—' : `${node.gpu.utilization_pct}%`} />
            <Stat label={node.gpu.free_gb != null ? t.fleet.deviceDetail.vramFree : 'VRAM'} value={`${gb(node.gpu.free_gb)} / ${gb(node.gpu.total_gb)}`} />
          </>}
          {node.disks.map(d => <Stat key={d.mount} label={t.fleet.deviceDetail.mountFree(d.mount)} value={`${gb(d.free_gb)} / ${gb(d.total_gb)}`} />)}
        </section>
        <section>
          <h3>{t.fleet.deviceDetail.jobsSessions}</h3>
          <Stat label={t.fleet.deviceDetail.estFree} value={seconds(t, node.eta_s)} />
          {node.releases.map((r, i) => <Stat key={i} label={`${r.name} · ${r.source === 'progress' ? t.fleet.deviceDetail.progress : r.source === 'history' ? t.fleet.deviceDetail.historyAvg : t.fleet.deviceDetail.idleUnload}`}
            value={`${seconds(t, r.eta_s)} · ${gb(r.vram_gb ?? r.ram_gb)}`} />)}
          {node.sessions.map((s, i) => <Stat key={i} label={formatToolLabel(s.source_app, lang)} value={s.project_id ?? '—'} />)}
          {node.models.map(model => <Stat key={model.name} label={'Ollama · ' + model.name}
            value={`${gb(model.size_gb)} · ${model.state === 'resident' ? t.fleet.deviceDetail.resident : model.state === 'idle_unload' ? t.fleet.deviceDetail.idleUnload : '—'}`} />)}
          {node.processes.map(p => <Stat key={p.pid} label={p.name} value={p.on_gpu
            ? `GPU · ${gb(p.vram_gb)}` : `${gb(p.ram_gb)} · CPU ${p.cpu_pct == null ? '—' : p.cpu_pct + '%'}`} />)}
        </section>
        <section>
          <h3>{t.fleet.deviceDetail.reclaimable}</h3>
          {!node.inventory.length && <span className="text-muted-foreground">{node.inventory_complete ? t.fleet.deviceDetail.noneFound : t.fleet.scanIncomplete}</span>}
          {node.inventory.map(item => <Stat key={item.path} label={`${invKinds[item.kind] ?? item.kind} · ${item.path}`} value={volume(item.bytes)} />)}
        </section>
      </div>
      {node.cleanup_prompt && <PromptRow prompt={node.cleanup_prompt} bytes={node.reclaim_bytes} complete={node.inventory_complete} />}
    </>
  )
}

export const FleetPanel = memo(function FleetPanel({
  fleet,
  workload,
  onChange,
  loading,
  failed,
  projectName = null,
}: {
  fleet: FleetSnapshot | null
  workload: Workload
  onChange: (job: Workload) => void
  loading: boolean
  failed: boolean
  projectName?: string | null
}) {
  const { lang, t } = useI18n()
  const [expanded, setExpanded] = useState<string | null>(null)
  const [openDispatches, setOpenDispatches] = useState<Record<string, boolean>>({})
  const [auditOpen, setAuditOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  useDismiss(root, expanded != null, '.fleet-popover, [data-node]', () => setExpanded(null))

  const toggleDetail = (id: string) => setExpanded(cur => cur === id ? null : id)
  const toggleDispatch = (id: string) => setOpenDispatches(cur => ({ ...cur, [id]: !cur[id] }))
  const closeDispatch = (id: string) => setOpenDispatches(cur => ({ ...cur, [id]: false }))

  const devices = useMemo(() => orderDevicesForMesh(fleet?.devices ?? []), [fleet?.devices])
  const providers: Provider[] = useMemo(() => (fleet ? [...fleet.pools, ...fleet.services] : []), [fleet])
  const nodes: Node[] = useMemo(() => [...devices, ...providers], [devices, providers])

  const { leftBays, rightBays, shelfServices } = useMemo((): {
    leftBays: Provider[]
    rightBays: Provider[]
    shelfServices: FleetService[]
  } => {
    if (!fleet) return { leftBays: [], rightBays: [], shelfServices: [] }
    const cloudSet = new Set(fleet.layers.cloud)
    const studioSet = new Set(fleet.layers.studio)
    const left: Provider[] = []
    const right: Provider[] = []
    const shelf: FleetService[] = []

    for (const p of providers) {
      if (isProviderWorkbay(p)) {
        if (studioSet.has(p.id) || p.id === 'flow' || p.id === 'codex_cloud') {
          right.push(p)
        } else if (cloudSet.has(p.id) || !studioSet.has(p.id)) {
          left.push(p)
        }
      } else if ('kind' in p) {
        shelf.push(p)
      }
    }
    return { leftBays: left, rightBays: right, shelfServices: shelf }
  }, [fleet, providers])

  const leftBayIds = useMemo(() => new Set(leftBays.map(b => b.id)), [leftBays])
  const rightBayIds = useMemo(() => new Set(rightBays.map(b => b.id)), [rightBays])

  const expandedNode = nodes.find(n => n.id === expanded) ?? null
  const job = jobIcons.find(([id]) => id === workload) ?? jobIcons[0]
  const Icon = job[1]

  return (
    <section className="fleet-panel star-ring-panel" aria-label={t.fleet.aria} aria-busy={loading}>
      <div ref={root} className="fleet-tier">
        {/* Top Decision & Workload Control Bar */}
        <div className="star-top-bar">
          <SelectPopover
            ariaLabel={t.fleet.workloadAria}
            className="fleet-job"
            value={workload}
            icon={<Icon size={15} />}
            options={jobIcons.map(([id]) => ({ value: id, label: formatWorkload(id, lang) }))}
            onChange={val => {
              const next = jobIcons.find(([id]) => id === val)
              if (next) {
                setExpanded(null)
                onChange(next[0])
              }
            }}
          />

          <div className="min-w-0 flex-1">
            {failed ? (
              <span role="alert" className="text-13 text-destructive">{t.fleet.probeFailed}</span>
            ) : !fleet || fleet.recommendation.workload !== workload ? (
              <span className="inline-flex items-center gap-2 text-13 text-muted-foreground">
                <LoaderCircle size={15} className="animate-spin" />{t.fleet.probing}
              </span>
            ) : (
              <Decision fleet={fleet} nodes={nodes} />
            )}
          </div>

          {fleet && (
            <span className="star-observed">
              {fleet.project_error && `${t.fleet.scanIncomplete} · `}
              {fleet.config_error && `${t.fleet.configError} · `}
              {fleet.cache_error && `${t.fleet.ledgerError} · `}
              {loading ? t.fleet.updating : formatClock(fleet.observed_ms)}
            </span>
          )}
        </div>

        {/* R3-B Concentric Star-Ring Stage: Left Cloud Bays | Center Device Triangle | Right Studio Bays */}
        {fleet && !failed && (
          <div className="star-ring-grid">
            {/* Left Column: Cloud Compute Workbays */}
            <div className="star-workbay-col" data-layer="cloud">
              <div className="star-col-head">
                <span className="star-col-title"><Cloud size={14} />{t.starRing.leftBayTitle}</span>
                <span className="star-col-sub">{t.starRing.leftBaySub}</span>
              </div>
              <div className="star-workbay-list">
                {leftBays.map(bay => (
                  <WorkbayCard
                    key={bay.id}
                    node={bay}
                    workload={workload}
                    projectName={projectName}
                    primary={bay.id === fleet.recommendation.target_id}
                    backup={bay.id === fleet.recommendation.fallback_id}
                    detailOpen={bay.id === expanded}
                    dispatchOpen={Boolean(openDispatches[bay.id])}
                    onToggleDetail={() => toggleDetail(bay.id)}
                    onToggleDispatch={() => toggleDispatch(bay.id)}
                    onCloseDispatch={() => closeDispatch(bay.id)}
                  />
                ))}
              </div>
            </div>

            {/* Center Column: 2D Triangular Personal Device Mesh */}
            <TriangleMesh
              devices={devices}
              route={fleet.recommendation}
              leftBayIds={leftBayIds}
              rightBayIds={rightBayIds}
              expanded={expanded}
              onSelect={toggleDetail}
            />

            {/* Right Column: Studio & Parallel Agent Workbays */}
            <div className="star-workbay-col" data-layer="studio">
              <div className="star-col-head">
                <span className="star-col-title"><Paintbrush size={14} />{t.starRing.rightBayTitle}</span>
                <span className="star-col-sub">{t.starRing.rightBaySub}</span>
              </div>
              <div className="star-workbay-list">
                {rightBays.map(bay => (
                  <WorkbayCard
                    key={bay.id}
                    node={bay}
                    workload={workload}
                    projectName={projectName}
                    primary={bay.id === fleet.recommendation.target_id}
                    backup={bay.id === fleet.recommendation.fallback_id}
                    detailOpen={bay.id === expanded}
                    dispatchOpen={Boolean(openDispatches[bay.id])}
                    onToggleDetail={() => toggleDetail(bay.id)}
                    onToggleDispatch={() => toggleDispatch(bay.id)}
                    onCloseDispatch={() => closeDispatch(bay.id)}
                  />
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Ecosystem & Egress Shelf (Drive, Tripo, Nano Banana, GitHub, Egress Domains) */}
        {fleet && !failed && (
          <EcosystemShelf
            items={shelfServices}
            domains={fleet.projects.flatMap(p => p.domains)}
            expanded={expanded}
            onSelect={toggleDetail}
          />
        )}

        {/* Node Detail Popover */}
        {!failed && expandedNode && fleet && (
          <div className="fleet-popover" role="region" aria-label={t.fleet.detailAria(nameOf(expandedNode, lang))}>
            <NodeDetail key={expandedNode.id} node={expandedNode} fleet={fleet} />
          </div>
        )}
      </div>

      {fleet && (
        <PromptRow
          key={fleet.observed_ms}
          prompt={fleet.cleanup_prompt}
          bytes={fleet.reclaim_bytes}
          complete={fleet.inventory_complete}
          onAudit={() => setAuditOpen(true)}
        />
      )}
      {auditOpen && (
        <StorageAuditModal
          devices={devices.filter(d => d.os === 'macos' && d.online)
            .map(d => ({ id: d.id, name: nameOf(d, lang), local: d.local }))}
          onClose={() => setAuditOpen(false)}
        />
      )}
    </section>
  )
})
