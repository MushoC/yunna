import { useEffect, useRef, useState } from 'react'
import { Check, ChevronLeft, Cloud, FolderGit2, HardDrive, Plus, Radio, X } from 'lucide-react'
import { displayProviderLabel, useI18n } from '../lib/i18n'
import { yunnaApi, type CustomNode, type ProviderChoice, type YunnaConfigResponse } from '../lib/stream-client'
import { SelectPopover } from './SelectPopover'

interface OnboardingWizardProps {
  setup: YunnaConfigResponse
  onCompleted: () => void
  onClose: () => void
}

const hosts: Record<string, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' }
const ports = ['github', 'gitee', 'cnb', 'gitcode', 'gitlab']

export function OnboardingWizard({ setup, onCompleted, onClose }: OnboardingWizardProps) {
  const { lang, t } = useI18n()
  const { collectors, config } = setup
  const modal = useRef<HTMLDialogElement>(null)
  const [connections, setConnections] = useState(false)
  const [selected, setSelected] = useState(() => Object.fromEntries(collectors.map(c => [c.id, c.enabled])))
  const [choices, setChoices] = useState(setup.providers)
  const [custom, setCustom] = useState(config.custom_nodes)
  const [draft, setDraft] = useState<CustomNode | null>(null)
  const [saving, setSaving] = useState(false)
  const [errorCode, setErrorCode] = useState<'' | 'invalid_id' | 'save_failed'>('')
  useEffect(() => {
    const dialog = modal.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])

  const groups = [
    { value: 'cloud', label: t.wizard.cloudGroup },
    { value: 'studio', label: t.wizard.studioGroup },
  ]

  const toggle = (id: string) => setChoices(list => list.map(p => p.id === id ? { ...p, enabled: !p.enabled } : p))
  const addNode = () => {
    if (!draft) return
    const id = draft.id.trim()
    if (!/^[a-z][a-z0-9_-]{0,47}$/.test(id) || /^(extension_|constructor$|prototype$|pixellab$|nano_banana$)/.test(id)
      || choices.some(p => p.id === id)) {
      setErrorCode('invalid_id')
      return
    }
    const node = { ...draft, id, label: draft.label.trim() || id }
    setCustom(list => [...list, node])
    setChoices(list => [...list, { ...node, enabled: true, independent: true, detected: false }])
    setErrorCode('')
    setDraft(null)
  }
  const finish = async () => {
    setSaving(true)
    setErrorCode('')
    try {
      const flags = Object.fromEntries(choices.map(p => [p.id, p.enabled && (p.independent || !!p.host && !!selected[p.host])]))
      await yunnaApi.updateConfig({
        onboarding_completed: true, enabled_collectors: selected,
        ...(setup.local ? { enabled_providers: { ...config.enabled_providers, ...flags }, custom_nodes: custom } : {}),
      })
      onCompleted()
    } catch {
      setErrorCode('save_failed')
    } finally {
      setSaving(false)
    }
  }

  const chip = (p: ProviderChoice) => {
    const label = displayProviderLabel(p.id, p.label, lang)
    return (
      <button key={p.id} type="button" className="provider-chip" data-provider={p.id}
        aria-pressed={p.enabled} disabled={!setup.local} onClick={() => toggle(p.id)}
        title={label + (p.detected ? ` · ${t.wizard.localDetected}` : '')}>
        {p.enabled ? <Check size={13} /> : <Plus size={13} />}
        <span className="truncate">{label}</span>
        {p.detected && <i className="detected" aria-label={t.wizard.detectedAria} />}
      </button>
    )
  }
  const independent = choices.filter(p => p.independent && (!p.host || !selected[p.host]))
  const ordered = [...collectors].sort((a, b) => Number(b.id in hosts) - Number(a.id in hosts))
  const error = errorCode === 'invalid_id' ? t.wizard.invalidNodeId
    : errorCode === 'save_failed' ? t.wizard.saveFailed : ''

  return (
    <dialog ref={modal} aria-labelledby="setup-title" className="setup-dialog"
      onClick={event => { if (event.target === modal.current) onClose() }}
      onKeyDown={event => {
        if (event.key === 'Escape' && modal.current?.querySelector('[role=listbox]')) event.preventDefault()
      }}
      onCancel={event => { event.preventDefault(); onClose() }}>
      <div className="setup-content">
        <header>
          <h2 id="setup-title">{connections ? t.wizard.connectionsTitle : t.wizard.sourcesTitle}</h2>
          <span className="setup-host"><HardDrive size={13} /><span className="truncate">{setup.host_id}</span></span>
          <button type="button" aria-label={t.wizard.closeAria} onClick={onClose}><X size={17} /></button>
        </header>
        <div className="setup-body" key={String(connections)}>
          {connections ? (
            <div className="space-y-4 text-13">
              <h3>Tailscale</h3><code>{config.sync.role}</code>
              <h3>OTLP · HTTP / JSON</h3><code className="break-all">{location.origin}/v1/traces</code>
              <h3>{t.wizard.apiProxy}</h3><span>{config.api_proxy.enabled ? t.wizard.enabled : t.wizard.disabled}</span>
            </div>
          ) : <>
            <h3>{t.wizard.localTools}<span><i className="detected" />{t.wizard.localDetected}</span></h3>
            <div className="host-choices">
              {ordered.map(c => {
                const children = choices.filter(p => p.host === c.id)
                return (
                  <div className="host-choice" key={c.id} data-host={c.id}>
                    <label title={c.name}>
                      <input type="checkbox" checked={selected[c.id]} onChange={() => setSelected(s => ({ ...s, [c.id]: !s[c.id] }))} />
                      {hosts[c.id] ?? c.name}
                      {c.found && <i className="detected" aria-label={t.wizard.detectedAria} />}
                    </label>
                    {selected[c.id] && children.length > 0 && <div className="provider-choices">{children.map(chip)}</div>}
                  </div>
                )
              })}
            </div>
            <h3>{t.wizard.standaloneNodes}</h3>
            <div className="independent-nodes">
              <div className="provider-choices"><Cloud size={16} />{independent.filter(p => !ports.includes(p.id)).map(chip)}</div>
              <div className="provider-choices"><FolderGit2 size={16} />{independent.filter(p => ports.includes(p.id)).map(chip)}</div>
            </div>
            {setup.local && (draft ? <div className="node-draft">
              <SelectPopover ariaLabel={t.wizard.nodeLayerAria} value={draft.layer} options={groups}
                onChange={layer => setDraft({ ...draft, layer: layer === 'studio' ? 'studio' : 'cloud' })} />
              <input aria-label={t.wizard.nodeIdLabel} placeholder={t.wizard.nodeIdLabel} maxLength={48} value={draft.id}
                onChange={e => setDraft({ ...draft, id: e.target.value })} />
              <input aria-label={t.wizard.nodeNameAria} placeholder={t.wizard.nodeNamePlaceholder} maxLength={48} value={draft.label}
                onChange={e => setDraft({ ...draft, label: e.target.value })} />
              <button className="text-ok" onClick={addNode}>{t.wizard.add}</button>
              <button aria-label={t.wizard.cancelAddAria} onClick={() => { setDraft(null); setErrorCode('') }}><X size={15} /></button>
            </div> :
              <button type="button" className="add-node" onClick={() => setDraft({ id: '', label: '', layer: 'studio' })}>
                <Plus size={14} />{t.wizard.customNode}
              </button>)}
          </>}
          {(error || setup.provider_error) && <div className="mt-2 text-12 text-destructive" role="alert">{error || t.wizard.providerError}</div>}
        </div>
        <footer>
          <button className="inline-flex items-center gap-1.5 text-muted-foreground" onClick={() => setConnections(v => !v)}>
            {connections ? <ChevronLeft size={15} /> : <Radio size={15} />}{connections ? t.wizard.backToNodes : t.wizard.connectionsTitle}
          </button>
          <button className="setup-save" disabled={saving || !!draft} onClick={() => void finish()}>
            <Check size={15} />{saving ? t.common.saving : config.onboarding_completed ? t.wizard.saveSettings : t.wizard.enterBoard}
          </button>
        </footer>
      </div>
    </dialog>
  )
}
