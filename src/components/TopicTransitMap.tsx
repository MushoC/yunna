// Interactive SVG multi-track transfer roadmap for a selected topic.
// Rows = distinct AI tools; stations = chronological slices; supports hover & Left/Right keyboard stepping.

import { useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import {
  formatClock,
  formatDurationMs,
  formatPercent,
  formatTokens,
  formatToolLabel,
  routeColorVar,
  singleLine,
} from '../lib/format'
import type { BoardTopic, TopicSlice } from '../lib/stream-client'

interface TopicTransitMapProps {
  topic: BoardTopic
  activeSliceId?: string | null
  onSelectSlice?: (slice: TopicSlice) => void
}

export function TopicTransitMap({ topic, activeSliceId = null, onSelectSlice }: TopicTransitMapProps) {
  const [focusedIdx, setFocusedIdx] = useState<number | null>(null)
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)

  const layout = useMemo(() => {
    const slices = topic.slices
    const tools: string[] = []
    for (const s of slices) {
      if (!tools.includes(s.source_app)) tools.push(s.source_app)
    }
    if (tools.length === 0) tools.push('unknown')

    const labelW = 104
    const rowH = 32
    const padTop = 18
    const padBottom = 26
    const height = padTop + tools.length * rowH + padBottom
    const minPlotW = Math.max(360, slices.length * 44)
    const width = labelW + minPlotW + 24

    const rowY = new Map<string, number>()
    tools.forEach((t, idx) => rowY.set(t, padTop + idx * rowH + rowH / 2))

    const points = slices.map((slice, idx) => {
      const ratio = slices.length === 1 ? 0.5 : idx / (slices.length - 1)
      const x = labelW + 16 + ratio * (minPlotW - 32)
      const y = rowY.get(slice.source_app) ?? padTop + rowH / 2
      return { slice, x, y, idx }
    })

    // Build smooth cubic transfer path between chronological stations
    let pathD = ''
    for (let i = 0; i < points.length; i += 1) {
      const p = points[i]
      if (i === 0) {
        pathD += `M ${p.x.toFixed(1)} ${p.y.toFixed(1)}`
      } else {
        const prev = points[i - 1]
        const midX = (prev.x + p.x) / 2
        if (Math.abs(prev.y - p.y) < 1) {
          pathD += ` L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`
        } else {
          pathD += ` C ${midX.toFixed(1)} ${prev.y.toFixed(1)}, ${midX.toFixed(1)} ${p.y.toFixed(1)}, ${p.x.toFixed(1)} ${p.y.toFixed(1)}`
        }
      }
    }

    return { tools, rowY, width, height, labelW, points, pathD }
  }, [topic])

  const shownIdx = hoveredIdx ?? focusedIdx ?? (activeSliceId ? layout.points.findIndex(p => p.slice.session_id === activeSliceId) : -1)
  const shown = shownIdx >= 0 && shownIdx < layout.points.length ? layout.points[shownIdx] : null

  const onKeyDown = (e: ReactKeyboardEvent<SVGSVGElement>) => {
    const n = layout.points.length
    if (n === 0) return
    let next: number | null = null
    if (e.key === 'ArrowRight') next = focusedIdx === null ? 0 : Math.min(n - 1, focusedIdx + 1)
    else if (e.key === 'ArrowLeft') next = focusedIdx === null ? n - 1 : Math.max(0, focusedIdx - 1)
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = n - 1
    else if (e.key === 'Escape') next = null
    else return
    e.preventDefault()
    setFocusedIdx(next)
    if (next !== null && onSelectSlice) onSelectSlice(layout.points[next].slice)
  }

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-11 text-muted-foreground">
        <span>
          多产品换乘图 · {layout.points.length} 站 · {layout.tools.length} 家工具
          {layout.points.length > 1 ? '（点进图里按 ← / → 逐站走）' : ''}
        </span>
        <span className="font-mono">
          {formatClock(topic.first_event_ms)} – {formatClock(topic.last_event_ms)}
        </span>
      </div>

      <div className="overflow-x-auto rounded-lg border border-border bg-background/60 p-1">
        <svg
          role="group"
          tabIndex={0}
          aria-label={`${topic.title} 多产品换乘路线图`}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          className="block w-full min-w-[420px] select-none rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          style={{ height: layout.height }}
          onKeyDown={onKeyDown}
          onBlur={() => setFocusedIdx(null)}
        >
          {/* Tool tracks */}
          {layout.tools.map(tool => {
            const y = layout.rowY.get(tool) ?? 20
            const color = routeColorVar(tool)
            return (
              <g key={tool}>
                <line
                  x1={layout.labelW}
                  x2={layout.width - 12}
                  y1={y}
                  y2={y}
                  className="stroke-border"
                  strokeWidth={1}
                />
                <circle cx={10} cy={y} r={3.5} fill={color} />
                <text x={20} y={y + 4} className="fill-muted-foreground text-11">
                  {singleLine(formatToolLabel(tool), 12)}
                </text>
              </g>
            )
          })}

          {/* Transfer path */}
          {layout.pathD && (
            <path
              d={layout.pathD}
              fill="none"
              className="stroke-muted-foreground/70"
              strokeWidth={1.75}
              strokeLinecap="round"
            />
          )}

          {/* Stations */}
          {layout.points.map((p, idx) => {
            const color = routeColorVar(p.slice.source_app)
            const isTerminal = idx === 0 || idx === layout.points.length - 1
            const isHighlighted = shownIdx === idx
            const isLive = p.slice.state === 'active'
            return (
              <g
                key={`${p.slice.session_id}-${idx}`}
                className="cursor-pointer"
                onMouseEnter={() => setHoveredIdx(idx)}
                onMouseLeave={() => setHoveredIdx(cur => (cur === idx ? null : cur))}
                onClick={() => {
                  setFocusedIdx(idx)
                  onSelectSlice?.(p.slice)
                }}
              >
                <rect x={p.x - 16} y={p.y - 14} width={32} height={28} fill="transparent" />
                {isLive && (
                  <circle cx={p.x} cy={p.y} r={8.5} fill="none" stroke={color} strokeWidth={1.5} opacity={0.6} />
                )}
                {isHighlighted && (
                  <circle cx={p.x} cy={p.y} r={7.5} fill="none" className="stroke-foreground" strokeWidth={2} />
                )}
                <circle
                  cx={p.x}
                  cy={p.y}
                  r={isTerminal ? 5 : 4}
                  stroke={color}
                  strokeWidth={2}
                  fill={isTerminal ? color : undefined}
                  className={isTerminal ? undefined : 'fill-background'}
                >
                  <title>{`${formatToolLabel(p.slice.source_app)} · ${p.slice.origin_host} · ${singleLine(p.slice.title, 60)}`}</title>
                </circle>
              </g>
            )
          })}
        </svg>
      </div>

      {/* Stable readout line (no layout shift) */}
      <div className="min-h-[1.25rem] truncate text-12 text-foreground">
        {shown ? (
          <span>
            <span className="font-mono text-muted-foreground">第 {shown.idx + 1}/{layout.points.length} 站 · </span>
            <span className="font-medium">{formatToolLabel(shown.slice.source_app)}</span>
            <span className="text-muted-foreground"> ({shown.slice.origin_host}) · </span>
            <span className="font-mono text-11 text-muted-foreground">
              {formatClock(shown.slice.first_event_ms)}–{formatClock(shown.slice.last_event_ms)}
              {shown.slice.last_event_ms > shown.slice.first_event_ms
                ? ` (${formatDurationMs(shown.slice.last_event_ms - shown.slice.first_event_ms)})`
                : ''}
            </span>
            <span className="text-muted-foreground"> · </span>
            <span className="font-mono text-11">
              输入 {formatTokens((shown.slice.tokens_in ?? 0) + (shown.slice.tokens_cache_rd ?? 0) + (shown.slice.tokens_cache_wr ?? 0))} · 命中 {formatPercent(shown.slice.cache_hit_rate)}
            </span>
          </span>
        ) : (
          <span className="text-11 text-muted-foreground">悬停或点击任意站点查看该段详情与归并操作</span>
        )}
      </div>
    </div>
  )
}
