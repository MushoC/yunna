import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ClipboardCopy, LoaderCircle, X } from 'lucide-react'
import { yunnaApi } from '../lib/stream-client'

export function HandoffButton({ sessionId }: { sessionId: string }) {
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
      prompt = (await yunnaApi.getHandoff(sessionId)).prompt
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

  const feedback = { idle: '', loading: '正在生成', copied: '已复制', failed: '生成失败，重试' }[state]
  const Icon = state === 'copied' ? Check : state === 'loading' ? LoaderCircle : ClipboardCopy
  return <>
    <button type="button" className="handoff-copy" title="复制接力包" aria-label="复制接力包"
      aria-disabled={state === 'loading'} onClick={copy}>
      <Icon size={15} aria-hidden="true" className={state === 'loading' ? 'motion-safe:animate-spin' : undefined} />
      <span role="status" className={state === 'loading' ? 'sr-only' : undefined}>{feedback}</span>
    </button>
    {preview && createPortal(
      <dialog className="setup-dialog handoff-preview" ref={dialog} aria-label="接力包预览" onClose={() => setPreview('')}>
        <div className="setup-content">
          <header>
            <h2>接力包</h2>
            <button type="button" aria-label="关闭预览" onClick={() => dialog.current?.close()}><X size={17} /></button>
          </header>
          <textarea className="cleanup-text" aria-label="接力包内容" readOnly value={preview} onFocus={e => e.target.select()} />
          <footer>剪贴板不可用，请手动复制已选中的内容。</footer>
        </div>
      </dialog>, document.body)}
  </>
}
