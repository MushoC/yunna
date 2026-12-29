import { memo, useEffect, useRef, useState } from 'react'
import {
  Box, Check, ChevronDown, Clock3, Copy, CornerDownRight,
  Cpu, Film, HardDrive, LoaderCircle, Video, Zap, Cloud, CodeXml, Earth, GitBranch, Images,
  Laptop, Paintbrush, ScanSearch, Server, Terminal, Triangle,
} from 'lucide-react'
import { useDismiss } from '../lib/use-dismiss'
import type { BridgeClient, CloudPool, FleetDevice, FleetService, FleetSnapshot, Workload } from '../lib/stream-client'
import { StorageAuditModal } from './StorageAuditModal'
import { formatClock, formatStorageBytes as volume, formatToolLabel } from '../lib/format'
import { SelectPopover } from './SelectPopover'

const jobs = [
  ['blender_3d', '3D 烘焙', Box], ['video_encode', '视频编码', Film], ['veo_video', 'Veo 视频', Video],
  ['cuda_12g', 'CUDA 12 GB', Cpu], ['cloud_gpu_24g_plus', '云 GPU 24 GB+', Zap], ['cpu_build', '构建与测试', Cpu],
  ['code_review', '代码审核', ScanSearch],
] as const

type Provider = CloudPool | FleetService
type Node = FleetDevice | Provider
const labels: Record<string, string> = { macbook: 'MacBook', mac_mini: 'Mac mini', mac: 'Mac', windows: 'Windows' }
const inventoryKinds: Record<string, string> = { worktree: 'Worktree', video: '视频试片', bake: '3D 烘焙', browser: '无头浏览器' }
const states = {
  idle: '空闲', active: '轻载', busy: '忙碌', owner_gaming_or_active: '前台避让',
  releasing: '即将释放', offline: '离线', unknown: '待核验',
}
const seconds = (s?: number | null) => s == null ? '—' : s < 120 ? `约 ${s} 秒` : `约 ${Math.ceil(s / 60)} 分钟`
const gb = (n?: number | null) => n == null ? '—' : `${Number(n.toFixed(1))} GB`
const time = (s?: string | null) => s && Number.isFinite(Date.parse(s)) ? new Date(s).toLocaleString('zh-CN', { hour12: false }) : '—'

function nameOf(node: Node) {
  return 'role' in node && node.label === node.id ? labels[node.role] || node.label : node.label
}

function cloudState(pool: CloudPool) {
  if (!pool.online) return '待连接'
  if ((pool.active_sessions ?? 0) > 0 || (pool.burn_rate_ccu_per_hour ?? 0) > 0) return '运行中'
  if ((pool.balance_ccu ?? pool.balance_credits ?? 0) <= pool.safe_watermark) return '余额偏低'
  return '可用'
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
  const state = states[node.state]
  const tone = !node.online || state === '待核验' ? 'muted' : state === '空闲' || state === '可用' ? 'free'
    : state === '轻载' ? 'light' : state === '即将释放' ? 'soon' : 'busy'
  return (
    <button type="button" className="fleet-station" data-node={node.id} data-tone={tone}
      data-route={primary ? 'primary' : backup ? 'backup' : undefined}
      aria-label={`${nameOf(node)} · ${state} · ${open ? '收起' : '展开'}明细`}
      aria-expanded={open} onClick={onSelect}>
      <span className="station-orbit">
        <StationIcon kind={node.role} />
        <span className="station-lamp" />
      </span>
      <span className="station-name" title={node.label}>
        <span className="truncate">{nameOf(node)}</span>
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
  const route = fleet.recommendation
  const target = nodes.find(n => n.id === route.target_id)
  const backup = nodes.find(n => n.id === route.fallback_id)
  const [lead, second] = route.candidates
  const diverted = route.excluded.find(n => n.reason === 'owner_gaming_or_active' || n.reason === 'offline')
  const lost = nodes.find(n => n.id === diverted?.id)
  const name = target ? nameOf(target) : ''
  const timing = route.mode === 'wait' ? `${seconds(route.wait_s)}后释放${target && 'gpu' in target && target.gpu ? '显存' : '内存'}`
    : route.mode === 'relay' && lost ? `${nameOf(lost)} ${diverted?.reason === 'offline' ? '离线' : '前台占用'}`
    : lead?.source === 'cloud' ? (lead.wait_s == null ? '额度充足' : `冷启动${seconds(lead.wait_s)}`)
    : lead?.source === 'sandbox' ? (lead.check_window ? '宿主窗口待核验' : '宿主窗口可用')
    : target ? '现在可接单' : '暂无可用节点'
  return (
    <div className="fleet-choice" aria-live="polite">
      <div className="fleet-target">
        {target ? <>{route.mode === 'wait' ? '预排' : route.mode === 'relay' ? '接力' : '首选'} <strong>{name}</strong></> : '暂缓派单'}
      </div>
      <div className="fleet-time"><Clock3 size={14} />{timing}</div>
      <div className="fleet-backup">
        <CornerDownRight size={15} />
        {backup ? <>{nameOf(backup)} {second?.accelerator} 接力{second?.source === 'cloud' && second.wait_s != null && ` · 冷启 ${second.wait_s} 秒`}</> : '备选 —'}
      </div>
      {lead?.score_reason && <p className="fleet-why" title={lead.score_reason}>{lead.score_reason.slice(lead.score_reason.indexOf('，') + 1)}</p>}
    </div>
  )
}

function PromptRow({ prompt, bytes, complete, onAudit, archive = false }: {
  prompt: string | null; bytes: number; complete: boolean; onAudit?: () => void; archive?: boolean
}) {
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
          <span>{onAudit && <span className="cleanup-category">空间巡检</span>}
            {archive ? prompt ? <>可归档 <strong>{volume(bytes)}</strong></> : complete ? '暂无归档候选' : '巡检未完成'
              : bytes > 0 ? <>疑似可回收 <strong>{volume(bytes)}</strong></> : complete ? '未发现可回收目录' : '巡检未完成'}
            {!complete && bytes > 0 && ' · 部分'}
          </span>
        </div>
        <div className="flex items-center gap-1">
          {onAudit && <button className="fleet-preview audit-open" onClick={onAudit} aria-haspopup="dialog">
            <ScanSearch size={14} />深度体检
          </button>}
          <button className="fleet-preview" disabled={!prompt} aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
            {expanded ? '收起' : '预览'} <ChevronDown size={13} className={expanded ? 'rotate-180' : ''} />
          </button>
          <button className="fleet-copy" disabled={!prompt} onClick={copy} aria-live="polite">
            {feedback === 'copied' ? <Check size={14} /> : <Copy size={14} />}
            {feedback === 'copied' ? '已复制' : feedback === 'failed' ? '请手动复制' : archive ? '复制归档 Prompt' : '复制清理 Prompt'}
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
        <span data-ready={Boolean(installed && configured)}>{installed === false ? '未安装'
          : installed == null || configured == null ? '待核验' : configured ? '已配置' : '可挂载'}</span>
        <button className="bridge-copy" data-mcp={client} aria-label={`复制 ${name} MCP 配置`} onClick={copy}>
          {feedback === 'copied' ? <><Check size={12} />已复制</> : <><Copy size={12} />复制 MCP</>}
        </button>
      </div>
      {feedback === 'failed' && <pre tabIndex={0} className="bridge-config">{config}</pre>}
    </>
  )
}

const bindingStatus = {
  ready: '已绑定', unbound: '未绑定', invalid: '配置冲突', unsupported: '不支持 -a', cli_missing: '缺少 CLI', unverified: '待核验',
}
const presence = (v: boolean | null) => v == null ? '待核验' : v ? '已安装' : '未安装'

function CloudDetail({ node, fleet }: { node: CloudPool; fleet: FleetSnapshot }) {
  const { access } = fleet
  if (!access) return <div className="p-4 text-12">待连接</div>
  const { binding } = node
  const colab = node.id === 'colab'
  const cli = colab ? 'colab' : 'gflow'
  const plugin = colab ? 'google-colab' : 'antigravity-flow'
  const account = binding.profile === '[REDACTED_EMAIL]' ? '邮箱已隐藏' : binding.profile
  const ready = access.ls_online && access.plugins[node.id] && binding.status === 'ready'
  return (
    <div className="fleet-detail cloud-detail">
      <section>
        <h3>Google {node.label}<span data-ready={binding.status === 'ready'}>{bindingStatus[binding.status]}</span></h3>
        <Stat label="固定账号" value={binding.mode === 'adc' ? '--auth=adc' : account ?? '—'} />
        <Stat label={cli} value={presence(access.cli[cli])} />
        <Stat label={node.online ? '当前余额' : '上次余额'} value={`${(node.balance_ccu ?? node.balance_credits)?.toLocaleString() ?? '—'} ${colab ? 'CCU' : 'Credits'}`} />
        <Stat label="安全水位" value={String(node.safe_watermark)} />
        {colab ? <>
          <Stat label="活跃会话" value={String(node.active_sessions ?? '—')} />
          <Stat label="燃烧速率" value={`${node.burn_rate_ccu_per_hour ?? '—'} CCU/h`} />
        </> : <Stat label="观测到扣点" value={time(node.last_spent_at)} />}
      </section>
      <section>
        <h3>额度账本</h3>
        <Stat label="上次核验" value={time(node.last_checked_at)} />
        <Stat label="前置查账" value={node.skip_preflight ? '可跳过' : '需核验'} />
        <Stat label="后置查账" value={node.postflight_confirmed ? '已确认' : '每次必查'} />
        {node.cold_start_s != null && <Stat label="冷启动" value={seconds(node.cold_start_s)} />}
      </section>
      <section>
        <h3>Agent 接入</h3>
        <div className="bridge-row">
          <span>Antigravity</span>
          <span data-ready={Boolean(ready)}>{!access.ls_online ? 'LS 离线' : ready ? '中转就绪' : 'LS 在线'}</span>
          <span>agy {presence(access.cli.agy)}</span>
        </div>
        <Stat label={plugin} value={presence(access.plugins[node.id])} />
        <BridgeRow fleet={fleet} client="claude" />
        <BridgeRow fleet={fleet} client="codex" />
      </section>
    </div>
  )
}

function serviceState(node: Provider) {
  if (!('kind' in node)) return cloudState(node)
  if (!node.online) return node.kind === 'port' ? '未关联' : '待连接'
  switch (node.kind) {
    case 'sandbox': return node.limited ? '窗口已满' : node.host_sessions ? `宿主 ${node.host_sessions} 个会话` : '已检出'
    case 'storage': return node.free_bytes == null ? '已连接' : '余 ' + volume(node.free_bytes)
    case 'images': return `${node.count} 张`
    case 'port': return `${node.projects?.length} 个项目`
    case 'egress': return node.domains?.length ? `${node.domains.length} 个出口` : '已检出'
    case 'extension': return '已检出'
    case 'tripo': return node.balance === 0 ? '余额用尽' : '可用'
    default: return node.status === 'busy' ? '忙碌' : node.status === 'idle' ? '空闲' : '可用'
  }
}

function ServiceDetail({ node, fleet }: { node: FleetService; fleet: FleetSnapshot }) {
  const { capabilities: caps, rolling, activity } = node
  const format = (n?: number | null) => n == null ? '—' : n.toLocaleString()
  const size = (bytes?: number | null) => bytes == null ? '—' : volume(bytes)
  const sums = fleet.archive_candidates.map(group => ({
    name: group.project_id, bytes: group.files.reduce((sum,f) => sum + f.bytes, 0),
  }))
  const metrics: Record<string, string> = { count: '数量', balance: '余额', frozen: '冻结', used: '已用', total: '总量', remaining: '剩余' }
  const claude = node.host === 'claude'
  return <>
    <div className="fleet-detail">
      <section>
        <h3>{node.label} · {serviceState(node)}</h3>
        {caps && <>
          <Stat label={claude ? 'claude --cloud' : 'codex exec --cloud'} value={caps.cloud ? '支持' : '未检出'} />
          {claude ? <>
            <Stat label="--teleport" value={caps.teleport ? '支持' : '未检出'} />
            <Stat label="ultrareview --json" value={caps.ultrareview ? '支持' : '未检出'} />
          </> : <Stat label="--env" value={caps.environment ? '支持' : '未检出'} />}
          <Stat label="活跃会话" value={format(node.host_sessions)} />
          <Stat label={claude ? '活跃 Agent' : '近 10 分钟线程'} value={format(activity?.active_agents ?? activity?.recent_threads)} />
          <Stat label={claude ? '云端 Agent' : '云端线程'} value={format(activity?.cloud_agents ?? activity?.cloud_threads)} />
        </>}
        {node.kind === 'storage' && <>
          <Stat label="已用 / 总计" value={size(node.used_bytes) + ' / ' + size(node.total_bytes)} />
          <Stat label="可用" value={size(node.free_bytes)} />
          <Stat label="上次检查" value={node.checked_ms ? formatClock(node.checked_ms) : '—'} />
        </>}
        {node.kind === 'tripo' && <>
          <Stat label="余额" value={format(node.balance)} />
          <Stat label="冻结" value={format(node.frozen)} />
        </>}
        {node.kind === 'images' && <Stat label="generated_images" value={format(node.count)} />}
        {node.kind === 'extension' && <Stat label="宿主" value="Claude" />}
        {node.projects?.map(p => <Stat key={p} label={p} value={node.label} />)}
        {node.domains?.map(d => <Stat key={d} label={d} value={fleet.projects.filter(p => p.domains.includes(d)).map(p => p.project_id).join(' · ')} />)}
        {Object.entries(node.metrics ?? {}).map(([key,n]) => <Stat key={key} label={metrics[key] ?? key} value={format(n)} />)}
      </section>
      {caps && <section>
        <h3>{claude ? 'Claude' : 'Codex'} · 宿主窗口</h3>
        <Stat label="近 5 小时调用" value={format(rolling?.calls_5h)} />
        <Stat label="近 7 天调用" value={format(rolling?.calls_7d)} />
        {!rolling?.windows.length && <Stat label="已用比例" value="—" />}
        {rolling?.windows.map((w, i) => <Stat key={i} label={w.minutes % 60 ? w.minutes + ' 分钟' : w.minutes / 60 + ' 小时'}
          value={w.used_percent + '% · ' + time(new Date(w.reset_ms).toISOString()) + ' 重置'} />)}
      </section>}
      {node.kind === 'storage' && <section>
        <h3>/Project-Archive/</h3>
        {sums.map(p => <Stat key={p.name} label={p.name} value={volume(p.bytes)} />)}
      </section>}
    </div>
    {node.kind === 'storage' && <PromptRow archive prompt={fleet.archive_prompt}
      bytes={sums.reduce((sum,p) => sum + p.bytes, 0)} complete={!fleet.project_error} />}
  </>
}

function ServiceLayer({ layer, nodes, route, expanded, onSelect, domains }: {
  layer: 'cloud' | 'studio'; nodes: Provider[]; route: FleetSnapshot['recommendation']
  expanded: string | null; onSelect: (id: string) => void; domains: string[]
}) {
  const cloud = layer === 'cloud'
  const endpoint = (n: Provider): n is FleetService => 'kind' in n && (n.kind === 'port' || n.kind === 'egress')
  const ports = nodes.filter(endpoint)
  const extra = cloud ? [...new Set(domains)].filter(d => !ports.some(n => n.domains?.includes(d))) : []
  const tools = nodes.filter(n => !ports.some(p => p.id === n.id))
  const trigger = (n: Provider) => ({
    'aria-expanded': n.id === expanded, 'data-node': n.id, 'data-online': n.online, onClick: () => onSelect(n.id),
  })
  return (
    <div className="service-layer">
      <h3 className="tier-name">{cloud ? <Cloud size={16} /> : <Paintbrush size={15} />}{cloud ? '云服务' : '生产力工坊'}</h3>
      <div className="min-w-0">
        {tools.length > 0 && <div className="service-nodes">
          {tools.map(n => {
            const primary = n.id === route.target_id, backup = n.id === route.fallback_id
            const service = 'kind' in n ? n : null
            const Icon = n.id === 'drive' ? Triangle : n.id === 'tripo' ? Box : service?.kind === 'sandbox'
              ? n.id === 'codex_cloud' ? Terminal : CodeXml
              : service?.kind === 'images' ? Images : cloud ? Server : Paintbrush
            const name = service ? n.label : n.id === 'colab' ? 'Google Colab' : 'Google Flow'
            return (
              <button key={n.id} className="service-node" {...trigger(n)} title={name}
                data-route={primary ? 'primary' : backup ? 'backup' : undefined}>
                <span className="service-icon">{service ? <Icon size={18} /> : <StationIcon kind={n.id} />}<i /></span>
                <span className="min-w-0">
                  <span className="service-name truncate">{name}</span>
                  <span className="service-state truncate">{primary ? '首选 · ' : backup ? '接力 · ' : ''}{serviceState(n)}</span>
                </span>
              </button>
            )
          })}
        </div>}
        {(ports.length > 0 || extra.length > 0) && <div className="port-strip">
          {ports.map(n => <button key={n.id} className="port-node" {...trigger(n)} title={n.label + ' · ' + serviceState(n)}>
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
  if ('kind' in node) return <ServiceDetail node={node} fleet={fleet} />
  if (!('os' in node)) return <CloudDetail node={node} fleet={fleet} />
  if (!node.online) return <div className="p-4 text-13">{node.id} · {node.reason === 'ssh_timeout' ? 'SSH 超时' : node.reason === 'probe_failed' ? '探测失败' : '离线'}</div>
  return (
    <>
      <div className="fleet-detail">
        <section>
          <h3>{node.id}{node.local && ' · 本机'}</h3>
          <Stat label="内存可用" value={`${gb(node.ram_free_gb)} / ${gb(node.ram_total_gb)}`} />
          <Stat label="内存空闲" value={node.memory_free_pct == null ? '—' : `${Math.round(node.memory_free_pct)}%`} />
          {node.os === 'macos' ? <Stat label="交换已用" value={gb(node.swap_used_gb)} />
            : <Stat label="桌面" value={node.locked == null ? '—' : node.locked ? '锁屏' : '未锁屏'} />}
          {node.gpu && <>
            <Stat label={node.gpu.name} value={node.gpu.utilization_pct == null ? '—' : `${node.gpu.utilization_pct}%`} />
            <Stat label="显存可用" value={`${gb(node.gpu.free_gb)} / ${gb(node.gpu.total_gb)}`} />
          </>}
          {node.disks.map(d => <Stat key={d.mount} label={d.mount + ' 可用'} value={`${gb(d.free_gb)} / ${gb(d.total_gb)}`} />)}
        </section>
        <section>
          <h3>任务与会话</h3>
          <Stat label="预计释放" value={seconds(node.eta_s)} />
          {node.releases.map((r, i) => <Stat key={i} label={`${r.name} · ${r.source === 'progress' ? '进度' : r.source === 'history' ? '历史均值' : '闲置卸载'}`}
            value={`${seconds(r.eta_s)} · ${gb(r.vram_gb ?? r.ram_gb)}`} />)}
          {node.sessions.map((s, i) => <Stat key={i} label={formatToolLabel(s.source_app)} value={s.project_id ?? '—'} />)}
          {node.models.map(model => <Stat key={model.name} label={'Ollama · ' + model.name}
            value={`${gb(model.size_gb)} · ${model.state === 'resident' ? '常驻' : model.state === 'idle_unload' ? '闲置卸载' : '—'}`} />)}
          {node.processes.map(p => <Stat key={p.pid} label={p.name} value={p.on_gpu
            ? `GPU · ${gb(p.vram_gb)}` : `${gb(p.ram_gb)} · CPU ${p.cpu_pct == null ? '—' : p.cpu_pct + '%'}`} />)}
        </section>
        <section>
          <h3>疑似可回收</h3>
          {!node.inventory.length && <span className="text-muted-foreground">{node.inventory_complete ? '未发现' : '巡检未完成'}</span>}
          {node.inventory.map(item => <Stat key={item.path} label={`${inventoryKinds[item.kind]} · ${item.path}`} value={volume(item.bytes)} />)}
        </section>
      </div>
      {node.cleanup_prompt && <PromptRow prompt={node.cleanup_prompt} bytes={node.reclaim_bytes} complete={node.inventory_complete} />}
    </>
  )
}

export const FleetPanel = memo(function FleetPanel({ fleet, workload, onChange, loading, failed }: {
  fleet: FleetSnapshot | null; workload: Workload; onChange: (job: Workload) => void; loading: boolean; failed: boolean
}) {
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
    return node && fleet && <div className="fleet-popover" role="region" aria-label={nameOf(node) + ' 明细'}>
      <NodeDetail key={node.id} node={node} fleet={fleet} />
    </div>
  }
  const job = jobs.find(([id]) => id === workload) ?? jobs[0]
  const Icon = job[2]
  return (
    <section className="fleet-panel" aria-label="算力调度" aria-busy={loading}>
      <div ref={root}>
        <div className="fleet-tier" data-layer="personal">
          <div className="fleet-main">
            <div className="fleet-dispatch">
              <h3 className="tier-name"><Laptop size={16} />个人设备</h3>
              <SelectPopover
                ariaLabel="任务类型"
                className="fleet-job"
                value={workload}
                icon={<Icon size={15} />}
                options={jobs.map(([id, title]) => ({ value: id, label: title }))}
                onChange={val => {
                  const next = jobs.find(([id]) => id === val)
                  if (next) {
                    setExpanded(null)
                    onChange(next[0])
                  }
                }}
              />
              {failed ? <span role="alert">算力探测失败</span> : !fleet || fleet.recommendation.workload !== workload
                ? <span className="flex items-center gap-2 text-13 text-muted-foreground"><LoaderCircle size={15} className="animate-spin" />正在探测</span>
                : <Decision fleet={fleet} nodes={nodes} />}
            </div>
            {fleet && devices.length > 0 && <div className="fleet-map">
              <Tracks nodes={devices} route={fleet.recommendation} />
              {devices.map(n => (
                <Station key={n.id} node={n} primary={n.id === fleet.recommendation.target_id}
                  backup={n.id === fleet.recommendation.fallback_id} open={n.id === expanded}
                  onSelect={() => toggle(n.id)} />
              ))}
            </div>}
            {fleet && <span className="fleet-observed">
              {fleet.project_error && '巡检未完成 · '}{fleet.config_error && '配置异常 · '}{fleet.cache_error && '账本异常 · '}
              {loading ? '更新中' : formatClock(fleet.observed_ms)}
            </span>}
          </div>
          {detail(devices)}
        </div>
        {fleet && (['cloud', 'studio'] as const).map(layer => {
          const items = providers.filter(n => fleet.layers[layer].includes(n.id))
          return items.length > 0 && <div key={layer} className="fleet-tier" data-layer={layer}>
            <ServiceLayer layer={layer} nodes={items} route={fleet.recommendation} expanded={expanded} onSelect={toggle} domains={fleet.projects.flatMap(p => p.domains)} />
            {detail(items)}
          </div>
        })}
      </div>
      {fleet && <PromptRow key={fleet.observed_ms} prompt={fleet.cleanup_prompt} bytes={fleet.reclaim_bytes} complete={fleet.inventory_complete} onAudit={() => setAuditOpen(true)} />}
      {auditOpen && <StorageAuditModal devices={devices.filter(d => d.os === 'macos' && d.online)
        .map(d => ({ id: d.id, name: nameOf(d), local: d.local }))} onClose={() => setAuditOpen(false)} />}
    </section>
  )
})
