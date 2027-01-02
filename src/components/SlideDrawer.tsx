import { useEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { useI18n } from '../lib/i18n'

interface SlideDrawerProps {
  open: boolean
  title: string
  size?: 'default' | 'wide' | 'xl'
  headerExtra?: ReactNode
  onClose: () => void
  children: ReactNode
}

export function SlideDrawer({ open, title, size = 'default', headerExtra, onClose, children }: SlideDrawerProps) {
  const { t } = useI18n()
  const ref = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    } else if (!open && dialog.open) {
      dialog.close()
    }
  }, [open])

  return (
    <dialog
      ref={ref}
      className="ind-drawer"
      data-size={size}
      aria-label={title}
      onCancel={e => {
        e.preventDefault()
        onClose()
      }}
      onClick={e => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      {open && (
        <div className="ind-drawer-in">
          <header className="ind-drawer-head">
            <strong className="min-w-0 truncate text-14 font-semibold">{title}</strong>
            <div className="flex shrink-0 items-center gap-2">
              {headerExtra}
              <button type="button" className="ind-btn ind-btn-soft" onClick={onClose} aria-label={t.common.close}>
                <X size={13} />
                <span>{t.common.close}</span>
              </button>
            </div>
          </header>
          <div className="ind-drawer-body">{children}</div>
        </div>
      )}
    </dialog>
  )
}
