import { useEffect } from 'react'

export function useDismiss(ref: React.RefObject<HTMLElement | null>, open: boolean, inside: string, dismiss: (escape: boolean) => void) {
  useEffect(() => {
    if (!open) return
    const outside = (e: Event) => {
      if (e.target instanceof Element && (!ref.current?.contains(e.target) || !e.target.closest(inside))) dismiss(false)
    }
    const escape = (e: KeyboardEvent) => {
      if (!e.isComposing && e.keyCode !== 229 && e.key === 'Escape') dismiss(true)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [ref, open, inside, dismiss])
}
