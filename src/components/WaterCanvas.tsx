import { memo, useEffect, useRef } from 'react'

interface WaterCanvasProps {
  pulseKey: string | number | null
  dark: boolean
}

const COLS = 88
const ROWS = 22
const DAMPING = 0.945
const SLEEP_EPSILON = 0.003

/**
 * Damped 2D shallow-water heightfield ripple overlay for ProjectFlow.
 * Sleeps with zero timers/rAF when idle or when `prefers-reduced-motion: reduce` is active.
 */
export const WaterCanvas = memo(function WaterCanvas({ pulseKey, dark }: WaterCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stateRef = useRef<{
    curr: Float32Array
    prev: Float32Array
    raf: number | null
    wakeFn: ((normX?: number, normY?: number, strength?: number) => void) | null
    mountedOnce: boolean
  }>({
    curr: new Float32Array(COLS * ROWS),
    prev: new Float32Array(COLS * ROWS),
    raf: null,
    wakeFn: null,
    mountedOnce: false,
  })

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const mq = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const st = stateRef.current

    const cancelWave = () => {
      if (st.raf !== null) {
        window.cancelAnimationFrame(st.raf)
        st.raf = null
      }
      st.curr.fill(0)
      st.prev.fill(0)
      ctx.clearRect(0, 0, canvas.width, canvas.height)
    }

    const onMotionChange = () => {
      if (mq?.matches) cancelWave()
    }
    mq?.addEventListener?.('change', onMotionChange)

    const step = () => {
      st.raf = null
      if (document.visibilityState === 'hidden' || mq?.matches) return
      const { curr, prev } = st
      const next = prev // swap buffers in-place after wave step
      let maxAmp = 0

      for (let y = 1; y < ROWS - 1; y += 1) {
        const rowOff = y * COLS
        for (let x = 1; x < COLS - 1; x += 1) {
          const idx = rowOff + x
          const laplacian = (
            curr[idx - 1]
            + curr[idx + 1]
            + curr[idx - COLS]
            + curr[idx + COLS]
          ) * 0.5 - next[idx]
          const val = laplacian * DAMPING
          next[idx] = val
          const abs = val < 0 ? -val : val
          if (abs > maxAmp) maxAmp = abs
        }
      }

      st.prev = curr
      st.curr = next

      const w = canvas.width
      const h = canvas.height
      ctx.clearRect(0, 0, w, h)

      if (maxAmp < SLEEP_EPSILON) {
        st.curr.fill(0)
        st.prev.fill(0)
        return
      }

      const cellW = w / (COLS - 2)
      const cellH = h / (ROWS - 2)
      const baseRgb = dark ? '228, 168, 74' : '188, 126, 38'

      for (let y = 1; y < ROWS - 1; y += 1) {
        const rowOff = y * COLS
        for (let x = 1; x < COLS - 1; x += 1) {
          const slope = st.curr[rowOff + x + 1] - st.curr[rowOff + x - 1]
          const alpha = Math.min(0.22, Math.abs(slope) * 0.34)
          if (alpha < 0.012) continue
          ctx.fillStyle = `rgba(${baseRgb}, ${alpha.toFixed(3)})`
          ctx.fillRect((x - 1) * cellW, (y - 1) * cellH, cellW + 0.8, cellH + 0.8)
        }
      }

      st.raf = window.requestAnimationFrame(step)
    }

    st.wakeFn = (normX = 0.92, normY = 0.48, strength = 0.85) => {
      if (mq?.matches) return
      const cx = Math.max(2, Math.min(COLS - 3, Math.round(normX * (COLS - 1))))
      const cy = Math.max(2, Math.min(ROWS - 3, Math.round(normY * (ROWS - 1))))
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const weight = dx === 0 && dy === 0 ? 1 : 0.45
          st.curr[(cy + dy) * COLS + (cx + dx)] += strength * weight
        }
      }
      if (st.raf === null) {
        st.raf = window.requestAnimationFrame(step)
      }
    }

    return () => {
      mq?.removeEventListener?.('change', onMotionChange)
      if (st.raf !== null) {
        window.cancelAnimationFrame(st.raf)
        st.raf = null
      }
      st.wakeFn = null
    }
  }, [dark])

  useEffect(() => {
    const st = stateRef.current
    if (!st.mountedOnce) {
      st.mountedOnce = true
      return
    }
    if (pulseKey !== null && st.wakeFn) {
      st.wakeFn(0.93, 0.5, 0.82)
    }
  }, [pulseKey])

  return (
    <canvas
      ref={canvasRef}
      width={352}
      height={88}
      aria-hidden="true"
      className="flow-water-canvas pointer-events-none absolute inset-0 h-full w-full"
    />
  )
})
