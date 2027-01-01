import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, Copy, HardDrive, LoaderCircle, RefreshCw, ScanSearch, X } from 'lucide-react'
import { storageSelection, type StorageAudit, type StorageKind, type StorageProject } from '../../server/contracts/api-contract.mjs'
import { displayStorageImpact, useI18n, type Messages } from '../lib/i18n'
import { dateLocale } from '../lib/locale'
import { yunnaApi } from '../lib/stream-client'
import { formatStorageBytes as volume } from '../lib/format'

const TAB_KEYS = ['cleanup', 'projects', 'cold'] as const
type Tab = typeof TAB_KEYS[number]
type Device = { id: string; name: string; local: boolean }

function describeKey(messages: Record<string, string>, key: string): string {
  return messages[key] ?? messages.fallback
}

function Capacity({ audit, t }: { audit: StorageAudit; t: Messages }) {
  const { volume: disk, categories, snapshots, largest } = audit
  const measured = categories.reduce((sum, c) => sum + c.bytes, 0)
  const scale = disk && measured > disk.used_bytes ? disk.used_bytes / measured : 1
  const catLabels: Record<StorageKind, string> = t.audit.categories
  return <section className="audit-capacity" aria-label={t.audit.capacityAria}>
    {disk ? <>
      <div className="audit-usage"><span>{t.audit.used} <strong>{volume(disk.used_bytes)}</strong> / {volume(disk.total_bytes)}</span>
        <span>{t.audit.free} {volume(disk.free_bytes)}</span></div>
      <div className="audit-bar" aria-hidden="true">
        {categories.map(c => <i key={c.kind} data-kind={c.kind} style={{ flexGrow: c.bytes * scale }} />)}
        <i style={{ flexGrow: disk.free_bytes }} />
      </div>
      <div className="audit-legend">
        {categories.map(c => <span key={c.kind}><i data-kind={c.kind} />{catLabels[c.kind]} {volume(c.bytes)}</span>)}
      </div>
    </> : <p>{t.audit.volumeUnavailable}</p>}
    <details>
      <summary><ChevronDown size={14} />{t.audit.largest(largest.length)}
        <span>{t.audit.apfsSnapshots(snapshots)}</span></summary>
      {largest.map(row => <div className="audit-largest" key={row.path}>
        <span>{row.path}</span><b>{volume(row.bytes)}</b>
      </div>)}
    </details>
  </section>
}

function projectInfo(p: StorageProject, t: Messages) {
  const build = p.build_ratio == null ? '' : t.audit.buildPct(Math.round(p.build_ratio * 100))
  const sync = p.in_mutagen == null ? t.audit.syncUnknown : p.in_mutagen ? 'Mutagen' : t.audit.unsynced
  return [p.zone === 'local' ? t.audit.zoneLocal : t.audit.zoneHot, p.other_volume && t.audit.otherVolume,
    p.idle_days == null ? t.audit.timeUnknown : t.audit.idleDays(p.idle_days),
    build, sync, !p.blocked ? t.audit.transferVol(volume(p.transfer_bytes)) : ''].filter(Boolean).join(' · ')
}

function Target({ audit, transfer, t }: { audit: StorageAudit; transfer: number; t: Messages }) {
  const target = audit.warm_archive
  if (!target || target.status === 'invalid_config') return <p className="audit-note">{t.audit.warmConfigNote}</p>
  return <p className="audit-note">
    {target.host} · {target.path} · {target.status === 'ready' && target.free_bytes != null && target.total_bytes ?
      `${target.mounted ? t.audit.mountedPrefix : ''}${transfer ? t.audit.afterTransfer : t.audit.availableShort} ${volume(target.free_bytes - transfer)}${t.audit.reserveNote}`
      : describeKey(t.audit.messages, target.status)}
  </p>
}

function Review({ audit }: { audit: StorageAudit }) {
  const { lang, t } = useI18n()
  const [tab, setTab] = useState<Tab>('cleanup')
  const [ids, setIds] = useState<string[]>([])
  const [feedback, setFeedback] = useState<{ kind: '' | 'copied' | 'msg'; text: string }>({ kind: '', text: '' })
  const [preview, setPreview] = useState('')
  const [pending, setPending] = useState(false)
  const area = useRef<HTMLTextAreaElement>(null)
  const request = useRef(0)
  useEffect(() => () => { request.current++ }, [])
  const totals = storageSelection(audit, ids)
  const blocked = pending || Boolean(totals.issue)
  useEffect(() => {
    if (preview) area.current?.select()
    if (feedback.kind !== 'copied') return
    const timer = window.setTimeout(() => setFeedback({ kind: '', text: '' }), 2200)
    return () => window.clearTimeout(timer)
  }, [preview, feedback])
  async function generate(copy: boolean) {
    if (blocked || audit.observed_ms == null) return
    const ticket = ++request.current
    setPending(true)
    setFeedback({ kind: '', text: '' })
    try {
      const { prompt } = await yunnaApi.getStoragePrompt(audit.host, audit.observed_ms, ids, lang)
      if (ticket !== request.current) return
      if (!copy) return setPreview(prompt)
      try {
        await navigator.clipboard.writeText(prompt)
        setFeedback({ kind: 'copied', text: '' })
      } catch {
        setPreview(prompt)
        setFeedback({ kind: 'msg', text: t.audit.copyManual })
      }
    } catch (err) {
      const msgMap: Record<string, string> = t.audit.messages
      setFeedback({
        kind: 'msg',
        text: err instanceof Error && msgMap[err.message] ? describeKey(msgMap, err.message) : t.audit.generateFailed,
      })
    } finally {
      setPending(false)
    }
  }
  const tabs: ReadonlyArray<readonly [Tab, string]> = [
    ['cleanup', t.audit.tabCleanup],
    ['projects', t.audit.tabProjects],
    ['cold', t.audit.tabCold],
  ]
  const describe = (key: string) => describeKey(t.audit.messages, key)
  return <>
    <div className="setup-body audit-results" hidden={Boolean(preview)}>
      {!audit.complete && <p className="audit-warning" role="status">{t.audit.partialPrefix} · {audit.warnings.map(describe).join(' · ')}</p>}
      <Capacity audit={audit} t={t} />
      <div className="audit-tabs" role="tablist" aria-label={t.audit.tabsAria}>
        {tabs.map(([key, label], i) => <button key={key} role="tab" type="button" aria-selected={tab === key}
          tabIndex={tab === key ? 0 : -1} id={`audit-${key}`} aria-controls="audit-list" onClick={() => setTab(key)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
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
        {tab === 'projects' && <Target audit={audit} transfer={totals.transfer_bytes} t={t} />}
        {tab === 'cold' && <p className="audit-note">{t.audit.coldNote}</p>}
        {audit[tab].map(row => {
          const checked = ids.includes(row.id)
          const issue = checked ? null : storageSelection(audit, [...ids, row.id]).issue
          const reason = 'reasons' in row && row.blocked ? row.reasons.map(describe).join(' · ') : issue ? describe(issue) : ''
          const detail = 'impact' in row
            ? `${row.risk === 'safe_cache' ? t.audit.cacheTag : t.audit.rebuildTag} · ${displayStorageImpact(row.kind, row.path, row.impact, lang)}`
            : 'idle_days' in row ? projectInfo(row, t) : t.audit.fileCount(row.file_count)
          return <label key={row.id} className="audit-item" data-blocked={Boolean(reason)}>
            <input type="checkbox" checked={checked} disabled={pending || Boolean(reason)} onChange={() => {
              setFeedback({ kind: '', text: '' })
              setIds(checked ? ids.filter(id => id !== row.id) : [...ids, row.id])
            }} />
            <span>{row.path}<small>{detail}{reason && <em> · {reason}</em>}</small></span>
            <b>{volume(row.bytes)}</b>
          </label>
        })}
        {!audit[tab].length && <p className="audit-empty">{tab === 'cold' ? t.audit.emptyCold :
          tab === 'projects' ? t.audit.emptyProjects : t.audit.emptyCleanup}</p>}
      </section>
    </div>
    {preview && <textarea ref={area} aria-label={t.audit.promptAria} className="cleanup-text" readOnly value={preview} />}
    <footer>
      <div className="audit-sum" role="status">
        {feedback.kind === 'msg' ? feedback.text : <>
          <span>{t.audit.selectedText(ids.length)}<strong>{volume(totals.reclaim_bytes)}</strong></span>
          {!!totals.archive_bytes && <small>{t.audit.alsoArchive(volume(totals.archive_bytes))}</small>}
        </>}
      </div>
      <div className="flex items-center gap-2">
        <button type="button" className="fleet-preview" disabled={blocked} onClick={() => {
          if (preview) { setPreview(''); setFeedback({ kind: '', text: '' }) } else void generate(false)
        }}>{preview ? t.audit.backToList : t.common.preview}</button>
        <button type="button" className="setup-save" disabled={blocked} aria-live="polite" onClick={() => generate(true)}>
          {feedback.kind === 'copied' ? <><Check size={15} />{t.common.copied}</> : <><Copy size={15} />{t.audit.copyPrompt}</>}
        </button>
      </div>
    </footer>
  </>
}

export function StorageAuditModal({ devices, onClose }: { devices: Device[]; onClose: () => void }) {
  const { lang, t } = useI18n()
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
      <header><h2 id="audit-title"><HardDrive size={19} />{t.audit.title}</h2>
        <button type="button" aria-label={t.audit.closeAria} onClick={() => dialog.current?.close()}><X size={18} /></button>
      </header>
      {host && <div className="audit-toolbar">
        <select value={host} aria-label={t.audit.deviceAria} onChange={e => setChoice(e.target.value)}>
          {devices.map(d => <option key={d.id} value={d.id}>{d.name}{devices.some(n => n.name === d.name && n.id !== d.id) && ` · ${d.id}`}{d.local ? ` · ${t.common.local}` : ''}</option>)}
        </select>
        <span>{current?.observed_ms ? t.audit.lastScan(new Date(current.observed_ms).toLocaleString(dateLocale(lang), { hour12: false })) : ''}</span>
        <button className="fleet-copy" type="button" disabled={scanning || state === 'loading'} onClick={() => load(host, true)}>
          {scanning ? <><LoaderCircle size={14} className="motion-safe:animate-spin" />{t.audit.scanning}</> :
            ready ? <><RefreshCw size={14} />{t.audit.rescan}</> : <><ScanSearch size={14} />{t.audit.startScan}</>}
        </button>
      </div>}
      {ready && state === 'ready' ? <Review key={host} audit={current} /> :
        <p className="audit-start" role="status">{!host ? t.audit.noMacDevices : scanning ?
          t.audit.scanningDesc : state === 'loading' ? t.audit.loadingLast :
          state === 'not_scanned' ? t.audit.notScannedDesc : describeKey(t.audit.messages, state)}</p>}
    </div>
  </dialog>, document.body)
}
