import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, Copy, HardDrive, LoaderCircle, RefreshCw, ScanSearch, X } from 'lucide-react'
import { storageSelection, type StorageAudit, type StorageKind, type StorageProject } from '../../server/contracts/api-contract.mjs'
import { yunnaApi } from '../lib/stream-client'
import { formatStorageBytes as volume } from '../lib/format'

const labels: Record<StorageKind, string> = {
  apps: '应用', dev: '开发与 AI', projects: '项目', personal: '个人目录', other: '系统与其他',
}
const messages: Record<string, string> = {
  shared_space: '目录占用可能重叠，分段按比例估算', partial: '部分目录不可读', inventory_partial: '临时目录或工作树未扫完', mutagen_unknown: 'Mutagen 未核实',
  mutagen_partial: 'Mutagen 扫描不完整或已暂停', warm_unavailable: '温区未就绪', invalid_config: '配置异常', archive_incomplete: '归档清单不完整',
  git_dirty: '有未提交改动', git_unpushed: '有未推送提交', git_unknown: 'Git 状态未知', size_unknown: '体积待核实',
  active_session: '会话活跃', mutagen_conflict: 'Mutagen 冲突', insufficient_space: '温区余量将低于 15%',
  overlap: '已选路径重叠', same_path: '目标与来源重叠', missing: '温区目录不存在或路径异常',
  not_mounted: '未确认独立挂载', unavailable: '温区不可达', probe_failed: '部分探测失败',
  project_blocked: '项目暂不可卸载', stale_snapshot: '快照已变化，请刷新体检', timeout: '体检超时',
  unsupported_os: '目前仅支持 macOS', unreachable: '设备暂不可达', failed: '读取失败，请重试',
}
const describe = (key: string) => messages[key] ?? '待核实'
const tabs = [['cleanup', '可清理'], ['projects', '卸到服务器'], ['cold', '存到 Drive']] as const
type Tab = typeof tabs[number][0]
type Device = { id: string; name: string; local: boolean }

function Capacity({ audit }: { audit: StorageAudit }) {
  const { volume: disk, categories, snapshots, largest } = audit
  const measured = categories.reduce((sum, c) => sum + c.bytes, 0)
  const scale = disk && measured > disk.used_bytes ? disk.used_bytes / measured : 1
  return <section className="audit-capacity" aria-label="容量构成">
    {disk ? <>
      <div className="audit-usage"><span>已用 <strong>{volume(disk.used_bytes)}</strong> / {volume(disk.total_bytes)}</span>
        <span>可用 {volume(disk.free_bytes)}</span></div>
      <div className="audit-bar" aria-hidden="true">
        {categories.map(c => <i key={c.kind} data-kind={c.kind} style={{ flexGrow: c.bytes * scale }} />)}
        <i style={{ flexGrow: disk.free_bytes }} />
      </div>
      <div className="audit-legend">
        {categories.map(c => <span key={c.kind}><i data-kind={c.kind} />{labels[c.kind]} {volume(c.bytes)}</span>)}
      </div>
    </> : <p>卷容量未读到</p>}
    <details>
      <summary><ChevronDown size={14} />占用大户 · {largest.length}
        <span>APFS 快照 {snapshots ?? '未知'}{snapshots ? ' · 仅提示' : ''}</span></summary>
      {largest.map(row => <div className="audit-largest" key={row.path}>
        <span>{row.path}</span><b>{volume(row.bytes)}</b>
      </div>)}
    </details>
  </section>
}

function projectInfo(p: StorageProject) {
  const build = p.build_ratio == null ? '' : `构建 ${Math.round(p.build_ratio * 100)}%`
  const sync = p.in_mutagen == null ? '同步未知' : p.in_mutagen ? 'Mutagen' : '未同步'
  return [p.zone === 'local' ? '单机' : '热区', p.other_volume && '其他卷', p.idle_days == null ? '时间未知' : `沉寂 ${p.idle_days} 天`,
    build, sync, !p.blocked ? `传输 ${volume(p.transfer_bytes)}` : ''].filter(Boolean).join(' · ')
}

function Target({ audit, transfer }: { audit: StorageAudit; transfer: number }) {
  const t = audit.warm_archive
  if (!t || t.status === 'invalid_config') return <p className="audit-note">请在 providers.json 配置 warm_archive</p>
  return <p className="audit-note">
    {t.host} · {t.path} · {t.status === 'ready' && t.free_bytes != null && t.total_bytes ?
      `${t.mounted ? '已挂载 · ' : ''}${transfer ? '传输后余' : '可用'} ${volume(t.free_bytes - transfer)}（保留 ≥ 15%）` : describe(t.status)}
  </p>
}

function Review({ audit }: { audit: StorageAudit }) {
  const [tab, setTab] = useState<Tab>('cleanup')
  const [ids, setIds] = useState<string[]>([])
  const [feedback, setFeedback] = useState('')
  const [preview, setPreview] = useState('')
  const [pending, setPending] = useState(false)
  const area = useRef<HTMLTextAreaElement>(null)
  const request = useRef(0)
  useEffect(() => () => { request.current++ }, [])
  const totals = storageSelection(audit, ids)
  const blocked = pending || Boolean(totals.issue)
  useEffect(() => {
    if (preview) area.current?.select()
    if (feedback !== '已复制') return
    const timer = window.setTimeout(() => setFeedback(''), 2200)
    return () => window.clearTimeout(timer)
  }, [preview, feedback])
  async function generate(copy: boolean) {
    if (blocked || audit.observed_ms == null) return
    const ticket = ++request.current
    setPending(true)
    setFeedback('')
    try {
      const { prompt } = await yunnaApi.getStoragePrompt(audit.host, audit.observed_ms, ids)
      if (ticket !== request.current) return
      if (!copy) return setPreview(prompt)
      try {
        await navigator.clipboard.writeText(prompt)
        setFeedback('已复制')
      } catch {
        setPreview(prompt)
        setFeedback('请手动复制已选中的内容')
      }
    } catch (err) {
      setFeedback(err instanceof Error && messages[err.message] ? describe(err.message) : '生成失败，请重试')
    } finally {
      setPending(false)
    }
  }
  return <>
    <div className="setup-body audit-results" hidden={Boolean(preview)}>
      {!audit.complete && <p className="audit-warning" role="status">部分完成 · {audit.warnings.map(describe).join(' · ')}</p>}
      <Capacity audit={audit} />
      <div className="audit-tabs" role="tablist" aria-label="处置方式">
        {tabs.map(([key, label], i) => <button key={key} role="tab" type="button" aria-selected={tab === key}
          tabIndex={tab === key ? 0 : -1} id={`audit-${key}`} aria-controls="audit-list" onClick={() => setTab(key)}
          onKeyDown={e => {
            const next = e.key === 'ArrowRight' ? (i + 1) % 3 : e.key === 'ArrowLeft' ? (i + 2) % 3
              : e.key === 'Home' ? 0 : e.key === 'End' ? 2 : -1
            if (next < 0) return
            e.preventDefault()
            setTab(tabs[next][0])
            e.currentTarget.parentElement?.querySelectorAll('button')[next].focus()
          }}>
          {label} <span>{audit[key].length}</span>
        </button>)}
      </div>
      <section id="audit-list" role="tabpanel" aria-labelledby={`audit-${tab}`}>
        {tab === 'projects' && <Target audit={audit} transfer={totals.transfer_bytes} />}
        {tab === 'cold' && <p className="audit-note">仅复制清单文件至 /Project-Archive/，保留原件。</p>}
        {audit[tab].map(row => {
          const checked = ids.includes(row.id)
          const issue = checked ? null : storageSelection(audit, [...ids, row.id]).issue
          const reason = 'reasons' in row && row.blocked ? row.reasons.map(describe).join(' · ') : issue ? describe(issue) : ''
          const detail = 'impact' in row ? (row.risk === 'safe_cache' ? '缓存' : '需重建') + ' · ' + row.impact
            : 'idle_days' in row ? projectInfo(row) : `${row.file_count} 个文件`
          return <label key={row.id} className="audit-item" data-blocked={Boolean(reason)}>
            <input type="checkbox" checked={checked} disabled={pending || Boolean(reason)} onChange={() => {
              setFeedback('')
              setIds(checked ? ids.filter(id => id !== row.id) : [...ids, row.id])
            }} />
            <span>{row.path}<small>{detail}{reason && <em> · {reason}</em>}</small></span>
            <b>{volume(row.bytes)}</b>
          </label>
        })}
        {!audit[tab].length && <p className="audit-empty">{tab === 'cold' ? '暂无符合 Drive 归档策略的文件' :
          tab === 'projects' ? '未发现主项目' : '暂无清理候选'}</p>}
      </section>
    </div>
    {preview && <textarea ref={area} aria-label="处置 Prompt 内容" className="cleanup-text" readOnly value={preview} />}
    <footer>
      <div className="audit-sum" role="status">
        {feedback && feedback !== '已复制' ? feedback : <>
          <span>已选 {ids.length} 项 · 预计可释放 <strong>{volume(totals.reclaim_bytes)}</strong></span>
          {!!totals.archive_bytes && <small>另归档 {volume(totals.archive_bytes)} · 保留原件</small>}
        </>}
      </div>
      <div className="flex items-center gap-2">
        <button type="button" className="fleet-preview" disabled={blocked} onClick={() => {
          if (preview) { setPreview(''); setFeedback('') } else void generate(false)
        }}>{preview ? '返回清单' : '预览'}</button>
        <button type="button" className="setup-save" disabled={blocked} aria-live="polite" onClick={() => generate(true)}>
          {feedback === '已复制' ? <><Check size={15} />已复制</> : <><Copy size={15} />复制处置 Prompt</>}
        </button>
      </div>
    </footer>
  </>
}

export function StorageAuditModal({ devices, onClose }: { devices: Device[]; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [choice, setChoice] = useState('')
  const host = (devices.find(d => d.id === choice) ?? devices.find(d => d.local) ?? devices[0])?.id
  const [audit, setAudit] = useState<StorageAudit | null>(null)
  const [state, setState] = useState('loading')
  const request = useRef(0)
  const scanning = state === 'scanning'
  const current = audit?.host === host ? audit : null
  const ready = current?.status === 'ready'
  async function load(id: string, refresh: boolean) {
    const ticket = ++request.current
    setState(refresh ? 'scanning' : 'loading')
    try {
      const snapshot = await yunnaApi.getStorageAudit(id, refresh)
      if (ticket !== request.current) return
      setAudit(snapshot)
      setState(snapshot.status)
    } catch {
      if (ticket === request.current) setState('failed')
    }
  }
  useEffect(() => {
    const modal = dialog.current
    modal?.showModal()
    return () => modal?.close()
  }, [])
  useEffect(() => {
    if (host) void load(host, false)
    return () => { request.current++ }
  }, [host])
  return createPortal(<dialog ref={dialog} className="setup-dialog storage-audit" aria-labelledby="audit-title"
    data-ready={ready} onClose={e => { if (!e.currentTarget.open) onClose() }}>
    <div className="setup-content">
      <header><h2 id="audit-title"><HardDrive size={19} />深度体检</h2>
        <button type="button" aria-label="关闭体检" onClick={() => dialog.current?.close()}><X size={18} /></button>
      </header>
      {host && <div className="audit-toolbar">
        <select value={host} aria-label="体检设备" onChange={e => setChoice(e.target.value)}>
          {devices.map(d => <option key={d.id} value={d.id}>{d.name}{devices.some(n => n.name === d.name && n.id !== d.id) && ` · ${d.id}`}{d.local ? ' · 本机' : ''}</option>)}
        </select>
        <span>{current?.observed_ms ? '上次体检 ' + new Date(current.observed_ms).toLocaleString('zh-CN', { hour12: false }) : ''}</span>
        <button className="fleet-copy" type="button" disabled={scanning || state === 'loading'} onClick={() => load(host, true)}>
          {scanning ? <><LoaderCircle size={14} className="motion-safe:animate-spin" />体检中</> :
            ready ? <><RefreshCw size={14} />刷新体检</> : <><ScanSearch size={14} />开始深度体检</>}
        </button>
      </div>}
      {ready && state === 'ready' ? <Review key={host} audit={current} /> :
        <p className="audit-start" role="status">{!host ? '暂无在线的 macOS 设备' : scanning ?
          '正在只读核对目录、Git 与挂载状态，最长 30 秒。' : state === 'loading' ? '读取上次体检…' :
          state === 'not_scanned' ? '按需统计磁盘占用，仅生成核对清单。' : describe(state)}</p>}
    </div>
  </dialog>, document.body)
}
