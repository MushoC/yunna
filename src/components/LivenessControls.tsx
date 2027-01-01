import { memo, useCallback, useEffect, useState } from 'react'
import { AlertTriangle, Archive, Check, Database, LoaderCircle, Terminal } from 'lucide-react'
import { formatPercent, formatStorageBytes } from '../lib/format'
import { useI18n } from '../lib/i18n'
import {
  yunnaApi,
  type CacheBustInfo,
  type CausalState,
  type LedgerStatusResponse,
  type RetentionMode,
} from '../lib/stream-client'

/**
 * Circular liveness indicator (visual shape grammar: circles are reserved exclusively for dynamic liveness).
 * Incorporates Hayashibara phi-accrual freshness decay: solid core when fresh (phi < 1.4), hollowing ring as phi rises.
 */
export const CausalLamp = memo(function CausalLamp({
  state = 'idle',
  phi,
  showLabel = false,
}: {
  state?: CausalState
  phi?: number
  showLabel?: boolean
}) {
  const { t } = useI18n()
  const label = t.liveness.states[state] ?? t.liveness.states.idle
  const phiText = typeof phi === 'number' && Number.isFinite(phi) && state !== 'idle'
    ? ` · ${t.liveness.phiFresh(phi)}`
    : ''
  const hollow = typeof phi === 'number' && phi >= 1.4 && state !== 'idle'
  const opacity = typeof phi === 'number' && state !== 'idle'
    ? Math.max(0.42, Math.min(1, 1.12 - phi * 0.14))
    : 1

  return (
    <span
      className="causal-lamp-wrap"
      data-causal={state}
      title={`${label}${phiText}`}
      style={{ opacity }}
    >
      <span className="causal-lamp-dot" data-hollow={hollow || undefined} aria-hidden="true" />
      {showLabel && <span className="causal-lamp-text">{label}</span>}
    </span>
  )
})

/**
 * Rectangular static warning tag for sudden prompt prefix cache drops (>40pp).
 */
export const CacheBustBadge = memo(function CacheBustBadge({ bust }: { bust?: CacheBustInfo | null }) {
  const { t } = useI18n()
  if (!bust) return null
  const hint = t.liveness.cacheBustHint(formatPercent(bust.prev_hit_rate), formatPercent(bust.curr_hit_rate))
  return (
    <span className="cache-bust-tag" title={hint}>
      <AlertTriangle size={11} />
      <span>{t.liveness.cacheBust(bust.drop_pp)}</span>
    </span>
  )
})

/**
 * Fixed-width 1-click terminal / SSH resume command copy button.
 */
export const TeleportButton = memo(function TeleportButton({
  cmd,
  compact = false,
}: {
  cmd?: string | null
  compact?: boolean
}) {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return
    const id = window.setTimeout(() => setCopied(false), 1800)
    return () => window.clearTimeout(id)
  }, [copied])

  if (!cmd) return null

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation()
    try {
      await navigator.clipboard.writeText(cmd)
      setCopied(true)
    } catch (err) {
      void err
    }
  }

  return (
    <button
      type="button"
      onClick={e => void handleCopy(e)}
      title={`${t.liveness.teleportTitle}: ${cmd}`}
      className="handoff-copy teleport-btn"
      data-compact={compact || undefined}
    >
      {copied ? <Check size={12} className="text-ok" /> : <Terminal size={12} />}
      {!compact && <span>{copied ? t.liveness.teleportCopied : t.liveness.teleport}</span>}
    </button>
  )
})

/**
 * 2B (`ledger_only`, Owner default) / 2A (`cold_archive`) retention toggle & 1-click Zstd compaction bar.
 */
export const LedgerRetentionBar = memo(function LedgerRetentionBar({
  variant = 'compact',
  onCompacted,
}: {
  variant?: 'compact' | 'card'
  onCompacted?: () => void
}) {
  const { t } = useI18n()
  const [status, setStatus] = useState<LedgerStatusResponse | null>(null)
  const [switching, setSwitching] = useState(false)
  const [compacting, setCompacting] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)

  const refreshStatus = useCallback(async () => {
    try {
      const next = await yunnaApi.getLedgerStatus()
      setStatus(next)
    } catch (err) {
      void err
    }
  }, [])

  useEffect(() => {
    void refreshStatus()
  }, [refreshStatus])

  useEffect(() => {
    if (!feedback && !errorText) return
    const id = window.setTimeout(() => {
      setFeedback(null)
      setErrorText(null)
    }, 5000)
    return () => window.clearTimeout(id)
  }, [feedback, errorText])

  const selectMode = async (mode: RetentionMode) => {
    if (!status || status.mode === mode || switching || compacting) return
    setSwitching(true)
    setErrorText(null)
    try {
      const saved = await yunnaApi.updateConfig({
        retention: { mode, hot_days: status.hot_days },
      })
      const confirmedMode = saved.config.retention?.mode ?? mode
      setStatus(prev => (prev ? { ...prev, mode: confirmedMode } : prev))
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err))
    } finally {
      setSwitching(false)
    }
  }

  const runCompact = async () => {
    if (!status || switching || compacting) return
    setCompacting(true)
    setErrorText(null)
    try {
      // Omit stale client `mode` so the server executes against the latest persisted retention config.
      const report = await yunnaApi.compactLedger({
        persist_mode: false,
        vacuum: true,
      })
      const savedBytes = Math.max(0, report.before_bytes - report.after_bytes)
      setFeedback(t.retention.compactDone(formatStorageBytes(savedBytes), report.pruned_events, report.compressed_rows))
      await refreshStatus()
      onCompacted?.()
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err))
    } finally {
      setCompacting(false)
    }
  }

  if (!status) return null
  const totalBytes = status.db_bytes + status.wal_bytes
  const activeMode = status.mode
  const hotDays = status.hot_days
  const desc2b = t.retention.mode2bDesc(hotDays)
  const desc2a = t.retention.mode2aDesc(hotDays)

  if (variant === 'card') {
    return (
      <section className="rounded-lg border border-border bg-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Database className="h-4 w-4 text-primary" />
            <h2 className="text-14 font-semibold text-foreground">{t.retention.barTitle}</h2>
          </div>
          <div className="flex flex-wrap items-center gap-2 font-mono text-11 text-muted-foreground">
            <span>{t.retention.dbSize(formatStorageBytes(totalBytes))}</span>
            <span>·</span>
            <span>{t.retention.hotAndPrunable(status.hot_events.toLocaleString(), status.prunable_events.toLocaleString())}</span>
            {(status.cold_archives_count > 0 || activeMode === 'cold_archive') && (
              <>
                <span>·</span>
                <span>{t.retention.archivesInfo(status.cold_archives_count, formatStorageBytes(status.cold_archives_bytes))}</span>
              </>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2" role="radiogroup" aria-label={t.retention.barTitle}>
          {([
            { id: 'ledger_only', title: t.retention.mode2bShort, desc: desc2b },
            { id: 'cold_archive', title: t.retention.mode2aShort, desc: desc2a },
          ] as const).map(opt => {
            const active = activeMode === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={switching || compacting}
                onClick={() => void selectMode(opt.id)}
                className={`flex items-start justify-between rounded-lg border p-3.5 text-left transition-colors ${
                  active ? 'border-primary bg-primary/10' : 'border-border bg-background/60 hover:bg-secondary/60'
                }`}
              >
                <div className="min-w-0">
                  <div className="text-13 font-medium text-foreground">{opt.title}</div>
                  <div className="mt-1 text-11 text-muted-foreground">{opt.desc}</div>
                </div>
                {active && <Check className="mt-0.5 h-4 w-4 shrink-0 text-primary" />}
              </button>
            )
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
          <span className={`text-12 ${errorText ? 'text-destructive' : 'text-muted-foreground'}`} aria-live="polite">
            {errorText ?? feedback ?? (activeMode === 'ledger_only' ? desc2b : desc2a)}
          </span>
          <button
            type="button"
            disabled={switching || compacting}
            onClick={() => void runCompact()}
            className="retention-compact-btn"
          >
            {compacting ? <LoaderCircle size={13} className="animate-spin" /> : <Archive size={13} />}
            <span>{compacting ? t.retention.compacting : t.retention.compactNow}</span>
          </button>
        </div>
      </section>
    )
  }

  return (
    <div className="retention-strip" role="region" aria-label={t.retention.barTitle}>
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-11 text-muted-foreground">
        <Database size={13} className="shrink-0 text-primary" />
        <span className="font-medium text-foreground">{t.retention.barTitle}</span>
        <span className="font-mono tabular-nums">{t.retention.dbSize(formatStorageBytes(totalBytes))}</span>
        <span className="hidden sm:inline">·</span>
        <span className="hidden font-mono tabular-nums sm:inline">
          {t.retention.hotAndPrunable(status.hot_events.toLocaleString(), status.prunable_events.toLocaleString())}
        </span>
        {(status.cold_archives_count > 0 || activeMode === 'cold_archive') && (
          <span className="hidden font-mono tabular-nums md:inline">
            · {t.retention.archivesInfo(status.cold_archives_count, formatStorageBytes(status.cold_archives_bytes))}
          </span>
        )}
        {feedback && <span className="text-ok" aria-live="polite">· {feedback}</span>}
        {errorText && <span className="text-destructive" role="alert">· {errorText}</span>}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <div className="retention-mode-group" role="group" aria-label={t.retention.barTitle}>
          <button
            type="button"
            aria-pressed={activeMode === 'ledger_only'}
            disabled={switching || compacting}
            onClick={() => void selectMode('ledger_only')}
            title={desc2b}
          >
            {t.retention.mode2bShort}
          </button>
          <button
            type="button"
            aria-pressed={activeMode === 'cold_archive'}
            disabled={switching || compacting}
            onClick={() => void selectMode('cold_archive')}
            title={desc2a}
          >
            {t.retention.mode2aShort}
          </button>
        </div>

        <button
          type="button"
          disabled={switching || compacting}
          onClick={() => void runCompact()}
          className="retention-compact-btn"
        >
          {compacting ? <LoaderCircle size={12} className="animate-spin" /> : <Archive size={12} />}
          <span>{compacting ? t.retention.compacting : t.retention.compactNow}</span>
        </button>
      </div>
    </div>
  )
})
