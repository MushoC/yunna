import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, Check, FolderGit2, Laptop, Search, Terminal, X } from 'lucide-react'
import { formatRelativeTime, formatToolLabel, singleLine } from '../lib/format'
import { displayProject, useI18n } from '../lib/i18n'
import type { BoardTopic, CausalState } from '../lib/stream-client'
import { CacheBustBadge, CausalLamp } from './LivenessControls'
import type { EventFocus } from './ProjectFlow'

interface TeleportHudProps {
  open: boolean
  topics: BoardTopic[]
  onClose: () => void
  onOpenEvents: (focus: EventFocus) => void
}

const STATE_ORDER: Record<CausalState, number> = {
  interrupted: 0,
  running: 1,
  awaiting_owner: 2,
  long_compute: 3,
  idle: 4,
}

export const TeleportHud = memo(function TeleportHud({
  open,
  topics,
  onClose,
  onOpenEvents,
}: TeleportHudProps) {
  const { lang, t } = useI18n()
  const [query, setQuery] = useState('')
  const [selectedIdx, setSelectedIdx] = useState(0)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    setQuery('')
    setSelectedIdx(0)
    const id = window.setTimeout(() => inputRef.current?.focus(), 10)
    return () => window.clearTimeout(id)
  }, [open])

  useEffect(() => {
    if (!copiedId) return
    const id = window.setTimeout(() => setCopiedId(null), 1600)
    return () => window.clearTimeout(id)
  }, [copiedId])

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase()
    const filtered = topics.filter(topic => {
      if (!q) return true
      const stateLabel = t.liveness.states[topic.causal_state ?? 'idle']
      const hay = [
        topic.title,
        topic.project_id ?? '',
        topic.hosts.join(' '),
        topic.tools.join(' '),
        stateLabel,
      ].join(' ').toLowerCase()
      return hay.includes(q)
    })
    return filtered
      .slice()
      .sort((a, b) => {
        const sa = STATE_ORDER[a.causal_state ?? 'idle'] ?? 4
        const sb = STATE_ORDER[b.causal_state ?? 'idle'] ?? 4
        if (sa !== sb) return sa - sb
        return (b.last_event_ms || 0) - (a.last_event_ms || 0)
      })
      .slice(0, 24)
  }, [topics, query, t])

  const safeIdx = candidates.length > 0 ? Math.min(selectedIdx, candidates.length - 1) : 0
  const activeTopic = candidates[safeIdx] ?? null

  useEffect(() => {
    if (!open || !listRef.current) return
    const selectedEl = listRef.current.querySelector<HTMLElement>('[data-selected="true"]')
    selectedEl?.scrollIntoView({ block: 'nearest' })
  }, [open, safeIdx])

  const resolveTopicTarget = (topic: BoardTopic) => {
    const targetId = topic.latest_session_id
      ?? topic.slices.reduce<string | null>((bestId, cur, _idx, arr) => {
        if (!bestId) return cur.session_id
        const prev = arr.find(s => s.session_id === bestId)
        return !prev || (cur.last_event_ms || 0) >= (prev.last_event_ms || 0) ? cur.session_id : bestId
      }, null)
      ?? topic.topic_id
    const targetSlice = topic.slices.find(s => s.session_id === targetId) ?? topic.slices.at(-1)
    const cmd = topic.teleport_cmd || targetSlice?.teleport_cmd || ''
    return { sessionId: targetId, cmd }
  }

  const copyCommand = async (topic: BoardTopic) => {
    const { cmd } = resolveTopicTarget(topic)
    if (!cmd) return
    try {
      await navigator.clipboard.writeText(cmd)
      setCopiedId(topic.topic_id)
    } catch (err) {
      void err
    }
  }

  const jumpToSteps = (topic: BoardTopic) => {
    const { sessionId } = resolveTopicTarget(topic)
    onOpenEvents({
      session_id: sessionId,
      title: topic.title,
      until_ms: null,
    })
    onClose()
  }

  if (!open) return null

  return (
    <div
      className="teleport-hud-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t.hud.title}
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose()
      }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="teleport-hud-panel">
        <header className="teleport-hud-head">
          <Search size={15} className="shrink-0 text-primary" />
          <input
            ref={inputRef}
            value={query}
            onChange={e => {
              setQuery(e.target.value)
              setSelectedIdx(0)
            }}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
              if (e.key === 'ArrowDown' && candidates.length > 0) {
                e.preventDefault()
                setSelectedIdx(i => (i + 1) % candidates.length)
                return
              }
              if (e.key === 'ArrowUp' && candidates.length > 0) {
                e.preventDefault()
                setSelectedIdx(i => (i - 1 + candidates.length) % candidates.length)
                return
              }
              if (e.key === 'Enter' && activeTopic) {
                e.preventDefault()
                const { cmd } = resolveTopicTarget(activeTopic)
                if (e.metaKey || e.ctrlKey || !cmd) jumpToSteps(activeTopic)
                else void copyCommand(activeTopic)
                return
              }
              if (e.key === 'ArrowRight' && activeTopic && query.length === 0) {
                e.preventDefault()
                jumpToSteps(activeTopic)
              }
            }}
            placeholder={t.hud.placeholder}
            aria-label={t.hud.title}
            className="teleport-hud-input"
          />
          <kbd className="teleport-kbd">⌥Y</kbd>
          <button
            type="button"
            aria-label={t.common.close}
            onClick={onClose}
            className="rounded p-1.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <X size={15} />
          </button>
        </header>

        <div ref={listRef} className="teleport-hud-list" role="listbox" aria-label={t.hud.title}>
          {candidates.length === 0 ? (
            <div className="px-5 py-10 text-center text-13 text-muted-foreground">{t.hud.empty}</div>
          ) : (
            candidates.map((topic, idx) => {
              const active = idx === safeIdx
              const { cmd } = resolveTopicTarget(topic)
              const toolLabel = formatToolLabel(topic.tools[0], lang)
              const titleText = singleLine(topic.title, 76) || t.common.sessionSuffix(toolLabel)
              const isCopied = copiedId === topic.topic_id
              return (
                <div
                  key={topic.topic_id}
                  role="option"
                  aria-selected={active}
                  onMouseEnter={() => setSelectedIdx(idx)}
                  className="teleport-hud-row"
                  data-selected={active || undefined}
                >
                  <button
                    type="button"
                    onClick={() => void copyCommand(topic)}
                    className="flex min-w-0 flex-1 flex-col gap-1 text-left"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <CausalLamp state={topic.causal_state} phi={topic.freshness_phi} showLabel />
                      <span className="min-w-0 flex-1 truncate text-13 font-medium text-foreground">{titleText}</span>
                      <span className="shrink-0 font-mono text-10 text-muted-foreground">
                        {formatRelativeTime(topic.last_event_ms, lang)}
                      </span>
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-2 font-mono text-11 text-muted-foreground">
                      <span className="inline-flex items-center gap-1 text-foreground/85">
                        <FolderGit2 size={11} />
                        {displayProject(topic.project_id, lang, true)}
                      </span>
                      <span>·</span>
                      <span>{toolLabel}</span>
                      {topic.hosts.length > 0 && (
                        <>
                          <span>·</span>
                          <span className="inline-flex items-center gap-1">
                            <Laptop size={11} />
                            {topic.hosts.join('/')}
                          </span>
                        </>
                      )}
                      <CacheBustBadge bust={topic.cache_bust} />
                      {cmd && <code className="ml-auto hidden max-w-[240px] truncate text-10 opacity-75 sm:inline">{cmd}</code>}
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {cmd && (
                      <button
                        type="button"
                        onClick={() => void copyCommand(topic)}
                        className="teleport-action-btn"
                      >
                        {isCopied ? <Check size={12} className="text-ok" /> : <Terminal size={12} />}
                        <span>{isCopied ? t.common.copied : t.hud.copyCmd}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => jumpToSteps(topic)}
                      className="teleport-action-btn teleport-steps-btn"
                    >
                      <span>{t.hud.openSteps}</span>
                      <ArrowRight size={12} />
                    </button>
                  </div>
                </div>
              )
            })
          )}
        </div>

        <footer className="teleport-hud-foot">
          <span>{t.hud.footerHint}</span>
        </footer>
      </div>
    </div>
  )
})
