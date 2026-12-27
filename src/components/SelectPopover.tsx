import { useId, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { useDismiss } from '../lib/use-dismiss'

export interface SelectOption {
  value: string
  label: string
  disabled?: boolean
}

interface SelectPopoverProps {
  ariaLabel: string
  value: string
  options: ReadonlyArray<SelectOption>
  onChange: (value: string) => void
  icon?: ReactNode
  className?: string
  alignRight?: boolean
}

export function SelectPopover({
  ariaLabel,
  value,
  options,
  onChange,
  icon,
  className = '',
  alignRight = false,
}: SelectPopoverProps) {
  const [open, setOpen] = useState(false)
  const [above, setAbove] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const listId = useId()

  const active = options.find(opt => opt.value === value) ?? options[0]

  const close = (restoreFocus: boolean) => {
    setOpen(false)
    if (restoreFocus) buttonRef.current?.focus({ preventScroll: true })
  }

  useDismiss(rootRef, open, '.select-popover', close)

  return (
    <div ref={rootRef} className={`select-popover ${className}`.trim()}>
      <button
        ref={buttonRef}
        type="button"
        className="select-trigger"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={e => {
          if (open) {
            close(false)
            return
          }
          const rect = e.currentTarget.getBoundingClientRect()
          setAbove(window.innerHeight - rect.bottom < 230 && rect.top > 240)
          setOpen(true)
        }}
      >
        {icon && <span className="select-icon">{icon}</span>}
        <span className="select-label truncate">{active?.label ?? ''}</span>
        <ChevronDown size={14} className={`select-chevron ${open ? 'rotate-180' : ''}`.trim()} />
      </button>

      {open && (
        <div
          id={listId}
          role="listbox"
          aria-label={ariaLabel}
          className="select-menu"
          data-above={above}
          data-right={alignRight}
        >
          {options.map(opt => {
            const selected = opt.value === value
            return (
              <button
                key={opt.value || '__empty__'}
                type="button"
                role="option"
                aria-selected={selected}
                disabled={opt.disabled}
                className="select-option"
                onClick={() => {
                  if (opt.disabled) return
                  onChange(opt.value)
                  close(true)
                }}
              >
                <span className="truncate">{opt.label}</span>
                {selected && <Check size={14} className="select-check" />}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
