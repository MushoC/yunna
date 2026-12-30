import { memo, useEffect, useRef, useState } from 'react'
import {
  Box, Check, ChevronDown, Clock3, Copy, CornerDownRight,
  Cpu, Film, HardDrive, LoaderCircle, Video, Zap, Cloud, CodeXml, Earth, GitBranch, Images,
  Laptop, Paintbrush, ScanSearch, Server, Terminal, Triangle,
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

function Station({ node, primary, backup, open, onSelect }: {
  node: FleetDevice; primary: boolean; backup: boolean; open: boolean; onSelect: () => void
}) {
  const { lang, t } = useI18n()
  const state = t.fleet.states[node.state]
  const tone = !node.online || node.state === 'unknown' ? 'muted' : node.state === 'idle' ? 'free'
    : node.state === 'active' ? 'light' : node.state === 'releasing' ? 'soon' : 'busy'
  const label = nameOf(node, lang)
  return (
    <button type="button" className="fleet-station" data-node={node.id} data-tone={tone}
      data-route={primary ? 'primary' : backup ? 'backup' : undefined}
      aria-label={t.fleet.stationAria(label, state, open)}
      aria-expanded={open} onClick={onSelect}>
      <span className="station-orbit">
        <StationIcon kind={node.role} />
        <span className="station-lamp" />
      </span>
      <span className="station-name" title={node.label}>
        <span className="truncate">{label}</span>
        <ChevronDown size={12} className={open ? 'rotate-180' : ''} />
      </span>
      <span className="station-state">{state}</span>
    </button>
  )
}

function Tracks({ nodes, route }: { nodes: Node[]; route: FleetSnapshot['recommendation'] }) {
  const position = (idx: number) => (idx + 0.5) * 1000 / nodes.length
  const origin = Math.max(0, nodes.findIndex(n => 'local' in n && n.local))
  const target = nodes.findIndex(n => n.id === route.target_id)
  const backup = nodes.findIndex(n => n.id === route.fallback_id)
  const segment = (a: number, b: number, y: number) => {
    const x1 = position(a), x2 = position(b)
    const curve = Math.sign(x2 - x1) * Math.min(65, Math.abs(x2 - x1) / 3)
    if (Math.abs(a - b) <= 1) return `M ${x1} 60 C ${x1 + curve} 60 ${x2 - curve} 60 ${x2} 60`
    return `M ${x1} 60 C ${x1 + curve} 60 ${x1 + curve * .5} ${y} ${x1 + curve * 1.6} ${y} H ${x2 - curve * 1.6} C ${x2 - curve * .5} ${y} ${x2 - curve} 60 ${x2} 60`
  }
  return (
    <svg className="fleet-tracks" viewBox="0 0 1000 120" preserveAspectRatio="none" aria-hidden="true" fill="none">
      <path d={`M ${position(0)} 60 H ${position(nodes.length - 1)}`} stroke="currentColor" strokeWidth="2" />
      {target >= 0 && origin !== target && <>
        <path d={segment(origin, target, 9)} className="track-primary" />
        <path d={segment(origin, target, 9)} className="track-signal" />
      </>}
      {target >= 0 && backup >= 0 && <path d={segment(target, backup, 109)} className="track-backup" />}
    </svg>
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
    <div className="fleet-choice" aria-live="polite">
      <div className="fleet-target">
        {target ? <>{route.mode === 'wait' ? t.fleet.decision.wait : route.mode === 'relay' ? t.fleet.decision.relay : t.fleet.decision.primary} <strong>{name}</strong></> : t.fleet.decision.hold}
      </div>
      <div className="fleet-time"><Clock3 size={14} />{timing}</div>
      <div className="fleet-backup">
        <CornerDownRight size={15} />
        {backup ? t.fleet.decision.backupRelay(nameOf(backup, lang), second?.accelerator ?? '', second?.source === 'cloud' ? second.wait_s : null) : t.fleet.decision.backupNone}
      </div>
      {whyText && <p className="fleet-why" title={lead?.score_reason}>{whyText}</p>}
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

function ServiceLayer({ layer, nodes, route, expanded, onSelect, domains }: {
  layer: 'cloud' | 'studio'; nodes: Provider[]; route: FleetSnapshot['recommendation']
  expanded: string | null; onSelect: (id: string) => void; domains: string[]
}) {
  const { lang, t } = useI18n()
  const cloud = layer === 'cloud'
  const endpoint = (n: Provider): n is FleetService => 'kind' in n && (n.kind === 'port' || n.kind === 'egress')
  const ports = nodes.filter(endpoint)
  const extra = cloud ? [...new Set(domains)].filter(d => !ports.some(n => n.domains?.includes(d))) : []
  const tools = nodes.filter(n => !ports.some(p => p.id === n.id))
  const trigger = (n: Provider) => {
    const busy = 'kind' in n
      ? (n.kind === 'sandbox' ? Boolean(n.limited) : n.status === 'busy')
      : isPoolBusy(n)
    return {
      'aria-expanded': n.id === expanded,
      'data-node': n.id,
      'data-online': n.online || busy,
      'data-tone': busy ? 'busy' : undefined,
      onClick: () => onSelect(n.id),
    }
  }
  return (
    <div className="service-layer">
      <h3 className="tier-name">{cloud ? <Cloud size={16} /> : <Paintbrush size={15} />}{cloud ? t.fleet.cloudTier : t.fleet.studioTier}</h3>
      <div className="min-w-0">
        {tools.length > 0 && <div className="service-nodes">
          {tools.map(n => {
            const primary = n.id === route.target_id, backup = n.id === route.fallback_id
            const service = 'kind' in n ? n : null
            const Icon = n.id === 'drive' ? Triangle : n.id === 'tripo' ? Box : service?.kind === 'sandbox'
              ? n.id === 'codex_cloud' ? Terminal : CodeXml
              : service?.kind === 'images' ? Images : cloud ? Server : Paintbrush
            const name = service ? displayProviderLabel(n.id, n.label, lang) : n.id === 'colab' ? 'Google Colab' : 'Google Flow'
            return (
              <button key={n.id} className="service-node" {...trigger(n)} title={name}
                data-route={primary ? 'primary' : backup ? 'backup' : undefined}>
                <span className="service-icon">{service ? <Icon size={18} /> : <StationIcon kind={n.id} />}<i /></span>
                <span className="min-w-0">
                  <span className="service-name truncate">{name}</span>
                  <span className="service-state truncate">{primary ? t.fleet.service.primaryPrefix : backup ? t.fleet.service.backupPrefix : ''}{serviceState(n, t)}</span>
                </span>
              </button>
            )
          })}
        </div>}
        {(ports.length > 0 || extra.length > 0) && <div className="port-strip">
          {ports.map(n => <button key={n.id} className="port-node" {...trigger(n)} title={n.label + ' · ' + serviceState(n, t)}>
            {n.kind === 'port' ? <GitBranch size={12} /> : <Earth size={12} />}{n.label}
            {!!n.domains?.length && <span className="project-domain truncate">{n.domains[0]}{n.domains.length > 1 && ' +' + (n.domains.length - 1)}</span>}
          </button>)}
          {extra.map(domain => <span key={domain} className="project-domain"><Earth size={12} /><span className="truncate">{domain}</span></span>)}
        </div>}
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
            <Stat label={t.fleet.deviceDetail.vramFree} value={`${gb(node.gpu.free_gb)} / ${gb(node.gpu.total_gb)}`} />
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

export const FleetPanel = memo(function FleetPanel({ fleet, workload, onChange, loading, failed }: {
  fleet: FleetSnapshot | null; workload: Workload; onChange: (job: Workload) => void; loading: boolean; failed: boolean
}) {
  const { lang, t } = useI18n()
  const [expanded, setExpanded] = useState<string | null>(null)
  const [auditOpen, setAuditOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  useDismiss(root, expanded != null, '.fleet-popover, [data-node]', () => setExpanded(null))
  const toggle = (id: string) => setExpanded(cur => cur === id ? null : id)
  const rank: Record<string, number> = { macbook: 1, mac_mini: 2, windows: 4 }
  const devices = fleet?.devices.slice().sort((a, b) => (rank[a.role] ?? 3) - (rank[b.role] ?? 3)) ?? []
  const providers: Provider[] = fleet ? [...fleet.pools, ...fleet.services] : []
  const nodes = [...devices, ...providers]
  const detail = (items: Node[]) => {
    const node = items.find(n => n.id === expanded)
    return node && fleet && <div className="fleet-popover" role="region" aria-label={t.fleet.detailAria(nameOf(node, lang))}>
      <NodeDetail key={node.id} node={node} fleet={fleet} />
    </div>
  }
  const job = jobIcons.find(([id]) => id === workload) ?? jobIcons[0]
  const Icon = job[1]
  return (
    <section className="fleet-panel" aria-label={t.fleet.aria} aria-busy={loading}>
      <div ref={root}>
        <div className="fleet-tier" data-layer="personal">
          <div className="fleet-main">
            <div className="fleet-dispatch">
              <h3 className="tier-name"><Laptop size={16} />{t.fleet.personal}</h3>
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
              {failed ? <span role="alert">{t.fleet.probeFailed}</span> : !fleet || fleet.recommendation.workload !== workload
                ? <span className="flex items-center gap-2 text-13 text-muted-foreground"><LoaderCircle size={15} className="animate-spin" />{t.fleet.probing}</span>
                : <Decision fleet={fleet} nodes={nodes} />}
            </div>
            {fleet && !failed && devices.length > 0 && <div className="fleet-map">
              <Tracks nodes={devices} route={fleet.recommendation} />
              {devices.map(n => (
                <Station key={n.id} node={n} primary={n.id === fleet.recommendation.target_id}
                  backup={n.id === fleet.recommendation.fallback_id} open={n.id === expanded}
                  onSelect={() => toggle(n.id)} />
              ))}
            </div>}
            {fleet && <span className="fleet-observed">
              {fleet.project_error && `${t.fleet.scanIncomplete} · `}{fleet.config_error && `${t.fleet.configError} · `}{fleet.cache_error && `${t.fleet.ledgerError} · `}
              {loading ? t.fleet.updating : formatClock(fleet.observed_ms)}
            </span>}
          </div>
          {!failed && detail(devices)}
        </div>
        {fleet && !failed && (['cloud', 'studio'] as const).map(layer => {
          const items = providers.filter(n => fleet.layers[layer].includes(n.id))
          return items.length > 0 && <div key={layer} className="fleet-tier" data-layer={layer}>
            <ServiceLayer layer={layer} nodes={items} route={fleet.recommendation} expanded={expanded} onSelect={toggle} domains={fleet.projects.flatMap(p => p.domains)} />
            {detail(items)}
          </div>
        })}
      </div>
      {fleet && <PromptRow key={fleet.observed_ms} prompt={fleet.cleanup_prompt} bytes={fleet.reclaim_bytes} complete={fleet.inventory_complete} onAudit={() => setAuditOpen(true)} />}
      {auditOpen && <StorageAuditModal devices={devices.filter(d => d.os === 'macos' && d.online)
        .map(d => ({ id: d.id, name: nameOf(d, lang), local: d.local }))} onClose={() => setAuditOpen(false)} />}
    </section>
  )
})
