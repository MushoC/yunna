import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ClipboardCopy, LoaderCircle, X } from 'lucide-react'
import { useI18n } from '../lib/i18n'
import { yunnaApi } from '../lib/stream-client'

export function HandoffButton({ sessionId }: { sessionId: string }) {
  const { lang, t } = useI18n()
  const [state, setState] = useState<'idle' | 'loading' | 'copied' | 'failed'>('idle')
  const [preview, setPreview] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (state !== 'copied') return
    const timer = window.setTimeout(() => setState('idle'), 2400)
    return () => window.clearTimeout(timer)
  }, [state])
  useEffect(() => {
    if (!preview) return
    const modal = dialog.current
    modal?.showModal()
    modal?.querySelector('textarea')?.select()
    return () => modal?.close()
  }, [preview])
  async function copy() {
    if (state === 'loading') return
    setState('loading')
    let prompt
    try {
      prompt = (await yunnaApi.getHandoff(sessionId, lang)).prompt
    } catch {
      setState('failed')
      return
    }
    try {
      await navigator.clipboard.writeText(prompt)
      setState('copied')
    } catch {
      setState('idle')
      setPreview(prompt)
    }
  }

  const feedback = { idle: '', loading: t.handoff.loading, copied: t.handoff.copied, failed: t.handoff.failed }[state]
  const Icon = state === 'copied' ? Check : state === 'loading' ? LoaderCircle : ClipboardCopy
  return <>
    <button type="button" className="handoff-copy" title={t.handoff.copyTitle} aria-label={t.handoff.copyTitle}
      aria-disabled={state === 'loading'} onClick={copy}>
      <Icon size={15} aria-hidden="true" className={state === 'loading' ? 'motion-safe:animate-spin' : undefined} />
      <span role="status" className={state === 'loading' ? 'sr-only' : undefined}>{feedback}</span>
    </button>
    {preview && createPortal(
      <dialog className="setup-dialog handoff-preview" ref={dialog} aria-label={t.handoff.previewAria} onClose={() => setPreview('')}>
        <div className="setup-content">
          <header>
            <h2>{t.handoff.title}</h2>
            <button type="button" aria-label={t.handoff.closePreview} onClick={() => dialog.current?.close()}><X size={17} /></button>
          </header>
          <textarea className="cleanup-text" aria-label={t.handoff.contentAria} readOnly value={preview} onFocus={e => e.target.select()} />
          <footer>{t.handoff.clipboardFallback}</footer>
        </div>
      </dialog>, document.body)}
  </>
}
