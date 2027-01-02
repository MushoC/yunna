import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, Download, ExternalLink, Moon, RefreshCw, Sun } from 'lucide-react'
import { formatPercent, formatUsd } from './lib/format'
import { useI18n } from './lib/i18n'
import { emblemUrl } from './lib/industrial-assets'
import { useDismiss } from './lib/use-dismiss'
import { BoardPage } from './components/BoardPage'
import { EventStreamPage } from './components/EventStreamPage'
import { OnboardingWizard } from './components/OnboardingWizard'
import { SettingsPage } from './components/SettingsPage'
import { TeleportHud } from './components/TeleportHud'
import { UsageCachePage } from './components/UsageCachePage'
import {
  batchTraceEvents,
  subscribeLiveStream,
  yunnaApi,
  type BoardSummary,
  type EventFocus,
  type MuseStatus,
  type PageId,
  type ReleaseStatus,
  type TraceEventRow,
  type UiAssetPack,
  type UiPreferences,
  type YunnaConfigResponse,
} from './lib/stream-client'

const NAV_IDS: readonly PageId[] = ['board', 'events', 'usage', 'settings']
const DEFAULT_UI_PREFS: UiPreferences = {
  safety_line_pct: 80,
  allow_apple_swap: true,
  apple_swap_max_gb: 8,
  asset_pack: 'braun',
}

function parseAssetPack(raw: string | null): UiAssetPack {
  if (raw === 'te' || raw === 'vector') return raw
  return 'braun'
}

function parseStoredPage(raw: string | null): PageId {
  if (raw === 'sync') return 'settings'
  return NAV_IDS.find(id => id === raw) ?? 'board'
}

type ReleaseErrorCode = '' | 'check' | 'checksum' | 'upgrade'

function Version({
  setup,
  release,
  checking,
  busy,
  errorCode,
  onCheck,
  onInstall,
}: {
  setup: YunnaConfigResponse
  release: ReleaseStatus | null
  checking: boolean
  busy: boolean
  errorCode: ReleaseErrorCode
  onCheck: (fresh?: boolean) => void
  onInstall: () => void
}) {
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  useDismiss(ref, open, '.yunna-version', () => setOpen(false))

  const status: Record<string, string> = {
    restart: t.version.restart,
    current: t.version.current,
    gh_missing: t.version.gh_missing,
    no_release: t.version.no_release,
    release_unavailable: t.version.release_unavailable,
  }
  const error = errorCode === 'check' ? t.version.checkFailed
    : errorCode === 'checksum' ? t.version.checksumMismatch
    : errorCode === 'upgrade' ? t.version.upgradeFailed : ''

  const hasUpdate = Boolean(setup.local && release?.available && release.latest)
  const needsRestart = Boolean(setup.local && release?.code === 'restart')

  return (
    <div className="yunna-version" ref={ref}>
      <button
        type="button"
        className={hasUpdate ? 'ind-update-pill' : needsRestart ? 'ind-restart-pill' : undefined}
        onClick={() => setOpen(v => !v)}
        disabled={!setup.local}
        aria-label={hasUpdate && release?.latest ? t.version.newVersionAria(release.latest) : t.version.versionAria}
        aria-expanded={open}
      >
        {hasUpdate && release?.latest ? (
          <>
            <Download size={12} />
            <span>{busy ? t.version.upgrading : t.version.updatePill(release.latest)}</span>
          </>
        ) : needsRestart ? (
          <>
            <Check size={12} />
            <span>{t.version.restartShort}</span>
          </>
        ) : (
          <span>v{setup.version}</span>
        )}
      </button>
      {open && (
        <div className="version-menu">
          {hasUpdate && release?.latest ? (
            <>
              <span className="text-11.5 text-muted-foreground">{t.version.latestFound(release.latest)}</span>
              <button type="button" className="ind-btn ind-btn-sig" onClick={() => onInstall()} disabled={busy}>
                <Download size={13} />
                <span>{busy ? t.version.upgrading : t.version.upgradeTo(release.latest)}</span>
              </button>
            </>
          ) : !error ? (
            <span>{checking ? t.version.checking : release ? (status[release.code] ?? release.code) : t.version.checking}</span>
          ) : null}
          {error && <span role="alert" className="text-[var(--ind-danger)]">{error}</span>}
          {setup.local && !busy && !needsRestart && (
            <button type="button" className="ind-btn" onClick={() => onCheck(true)} disabled={checking}>
              <RefreshCw size={12} className={checking ? 'animate-spin' : ''} />
              <span>{checking ? t.version.checking : t.version.checkNow}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}

const kept = (key: string) => localStorage.getItem(`yunna.${key}`)
const BOARD_REFRESH_MS = 30_000

export function App() {
  const { t } = useI18n()
  const [page, setPage] = useState<PageId>(() => parseStoredPage(kept('page')))
  const [dark, setDark] = useState(() => kept('theme') !== 'light')
  const [uiPrefs, setUiPrefs] = useState<UiPreferences>(() => ({
    ...DEFAULT_UI_PREFS,
    asset_pack: parseAssetPack(kept('assetPack')),
  }))
  const [focus, setFocus] = useState<EventFocus | null>(null)
  const [board, setBoard] = useState<BoardSummary | null>(null)
  const [windowHours, setWindowHours] = useState<number>(() => (kept('hours') === '24' ? 24 : 168))
  const [boardLoading, setBoardLoading] = useState(false)
  const [boardError, setBoardError] = useState<string | null>(null)
  const [setup, setSetup] = useState<YunnaConfigResponse | null>(null)
  const [ready, setReady] = useState(false)
  const [fleetRevision, setFleetRevision] = useState(0)
  const [quotaRevision, setQuotaRevision] = useState(0)
  const [showWizard, setShowWizard] = useState(false)
  const [hudOpen, setHudOpen] = useState(() => typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('hud') === '1')
  const [drawerRequest, setDrawerRequest] = useState<'timeline' | 'advice' | 'storage' | null>(null)
  const [resyncTick, setResyncTick] = useState(0)
  const [liveEvents, setLiveEvents] = useState<TraceEventRow[]>([])
  const [liveConnected, setLiveConnected] = useState(false)
  const [hostId, setHostId] = useState<string>('local')
  const [syncRole, setSyncRole] = useState<'standalone' | 'hub' | 'spoke'>('standalone')
  const [muse, setMuse] = useState<MuseStatus | null>(null)
  const [museBusy, setMuseBusy] = useState(false)
  const [release, setRelease] = useState<ReleaseStatus | null>(null)
  const [releaseChecking, setReleaseChecking] = useState(false)
  const [releaseBusy, setReleaseBusy] = useState(false)
  const [releaseError, setReleaseError] = useState<ReleaseErrorCode>('')
  const lastReleaseCheckRef = useRef(0)
  const [toastMsg, setToastMsg] = useState<string | null>(null)
  const toastTimerRef = useRef<number | null>(null)

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg)
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => setToastMsg(null), 2400)
  }, [])

  // Sync theme, active industrial pack, and dynamic safety-line CSS variable
  useEffect(() => {
    const root = document.documentElement
    root.classList.toggle('dark', dark)
    root.dataset.pack = uiPrefs.asset_pack
    root.style.setProperty('--ind-safe', `${uiPrefs.safety_line_pct}%`)
    localStorage.setItem('yunna.page', page)
    localStorage.setItem('yunna.theme', dark ? 'dark' : 'light')
    localStorage.setItem('yunna.hours', String(windowHours))
    localStorage.setItem('yunna.assetPack', uiPrefs.asset_pack)
  }, [page, dark, windowHours, uiPrefs])

  const loadBoard = useCallback(async (quiet = false) => {
    if (!quiet) {
      setBoardLoading(true)
      setBoardError(null)
    }
    try {
      const summary = await yunnaApi.getBoardSummary(windowHours)
      setBoard(summary)
      setHostId(summary.host_id)
    } catch (err) {
      if (!quiet) setBoardError(err instanceof Error ? err.message : String(err))
    } finally {
      if (!quiet) setBoardLoading(false)
    }
  }, [windowHours])

  const loadMuse = useCallback(async () => {
    try {
      const st = await yunnaApi.getMuseStatus()
      setMuse(st)
    } catch (err) {
      void err
    }
  }, [])

  const loadConfig = useCallback(async (open = false) => {
    try {
      const cfg = await yunnaApi.getConfig()
      setSetup(cfg)
      setHostId(cfg.host_id)
      setSyncRole(cfg.config.sync.role)
      if (cfg.config.ui) setUiPrefs(cfg.config.ui)
      setShowWizard(open || !cfg.config.onboarding_completed)
      if (cfg.config.onboarding_completed) setReady(true)
    } catch (err) {
      setReady(true)
      setBoardError(prev => prev ?? (err instanceof Error ? err.message : String(err)))
    }
  }, [])

  const handleUpdateUiPrefs = useCallback((patch: Partial<UiPreferences>) => {
    setUiPrefs(prev => {
      const next: UiPreferences = { ...prev, ...patch }
      void yunnaApi.updateConfig({ ui: next }).catch(err => {
        console.warn('[yunna-ui] failed to persist ui prefs:', err)
      })
      return next
    })
  }, [])

  useEffect(() => {
    void loadConfig()
    void loadMuse()
  }, [loadConfig, loadMuse])

  useEffect(() => {
    if (ready) void loadBoard()
  }, [ready, loadBoard])

  const loadBoardRef = useRef(loadBoard)
  loadBoardRef.current = loadBoard

  useEffect(() => {
    if (!ready) return
    const batch = batchTraceEvents(setLiveEvents)
    const reloadQuota = () => setQuotaRevision(n => n + 1)
    const unsub = subscribeLiveStream(
      batch.push,
      connected => {
        setLiveConnected(connected)
        if (connected) reloadQuota()
      },
      {
        watchdogMs: 35_000,
        onQuotaUpdated: reloadQuota,
        onResync: () => {
          reloadQuota()
          setResyncTick(n => n + 1)
          void loadBoardRef.current(true)
          void loadMuse()
        },
      },
    )
    return () => {
      unsub()
      batch.close()
    }
  }, [ready, loadMuse])

  useEffect(() => {
    if (!ready) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        if (page === 'board') void loadBoardRef.current(true)
        void loadMuse()
      }
    }, BOARD_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [ready, page, loadMuse])

  // Global ⌥Y / ⌘K Quick Jump hotkey with strict IME guard
  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      const isOptY = e.altKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyY'
      const isCmdK = (e.metaKey || e.ctrlKey) && !e.shiftKey && e.code === 'KeyK'
      const isCmdShiftY = (e.metaKey || e.ctrlKey) && e.shiftKey && e.code === 'KeyY'
      if (isOptY || isCmdK || isCmdShiftY) {
        e.preventDefault()
        setHudOpen(open => {
          if (!open) void loadBoardRef.current(true)
          return !open
        })
      }
    }
    window.addEventListener('keydown', onGlobalKey)
    return () => window.removeEventListener('keydown', onGlobalKey)
  }, [])

  const newest = liveEvents[0]?.event_id
  const shownMs = board?.generated_ms
  useEffect(() => {
    if (page !== 'board' || !newest || !shownMs) return
    const id = window.setTimeout(() => void loadBoard(true), Math.max(0, shownMs + BOARD_REFRESH_MS - Date.now()))
    return () => window.clearTimeout(id)
  }, [page, newest, shownMs, loadBoard])

  const reading = page === 'events' && focus !== null
  const top = useRef(0)
  const showEvents = useCallback((next: EventFocus | null = null) => {
    top.current = next ? window.scrollY : 0
    setFocus(next)
    setPage('events')
  }, [])
  useLayoutEffect(() => {
    window.scrollTo(0, page === 'board' ? top.current : 0)
  }, [page])
  useEffect(() => {
    if (!reading) top.current = 0
  }, [reading])

  const refreshBoard = useCallback(() => void loadBoard(), [loadBoard])

  const checkRelease = useCallback(async (fresh = false) => {
    if (!setup?.local) return
    setReleaseChecking(true)
    setReleaseError('')
    try {
      const state = await yunnaApi.getRelease(fresh)
      lastReleaseCheckRef.current = Date.now()
      setRelease(state)
    } catch (err) {
      void err
      setReleaseError('check')
    } finally {
      setReleaseChecking(false)
    }
  }, [setup?.local])

  const installRelease = useCallback(async () => {
    if (!release?.available || !release.latest || releaseBusy) return
    setReleaseBusy(true)
    setReleaseError('')
    try {
      const result = await yunnaApi.installRelease(release.latest)
      if (result.ok) {
        setRelease({ ...release, available: false, code: result.code })
        showToast(t.version.restart)
      } else if (result.code === 'release_changed') {
        void checkRelease(true)
      } else {
        setReleaseError(result.code === 'checksum_mismatch' ? 'checksum' : 'upgrade')
      }
    } catch (err) {
      void err
      setReleaseError('upgrade')
    } finally {
      setReleaseBusy(false)
    }
  }, [release, releaseBusy, checkRelease, showToast, t.version.restart])

  useEffect(() => {
    if (!ready || showWizard || !setup?.local) return
    if (lastReleaseCheckRef.current === 0) {
      void checkRelease(false)
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastReleaseCheckRef.current > 3600_000) {
        void checkRelease(false)
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [ready, showWizard, setup?.local, checkRelease])

  const handleToggleMusePause = async () => {
    if (museBusy) return
    const nextPaused = !(muse?.paused ?? false)
    setMuseBusy(true)
    try {
      const updated = await yunnaApi.setMusePaused(nextPaused)
      setMuse(updated)
      showToast(nextPaused ? t.muse.pauseSaved : t.muse.resumeSaved)
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err))
    } finally {
      setMuseBusy(false)
    }
  }

  const handleOpenShowcase = async () => {
    try {
      const res = await yunnaApi.openMuseShowcase()
      showToast(res.opened ? t.muse.opened : t.muse.openFailed)
    } catch (err) {
      void err
      showToast(t.muse.openFailed)
    }
  }

  const openBoardDrawer = (kind: 'timeline' | 'advice' | 'storage') => {
    setPage('board')
    setDrawerRequest(kind)
  }

  const museTone = muse?.paused ? 'dim' : muse?.phase === 'active' ? 'sig' : muse?.available ? 'ok' : 'dim'
  const museSummary = (() => {
    if (!muse || !muse.available) return t.muse.phaseUnavailable
    if (muse.paused) return `${t.muse.phasePaused} · ${t.muse.pausedHint}`
    const parts: string[] = [muse.phase === 'active' ? t.muse.phaseActive : t.muse.phaseIdle]
    if (muse.latest_run_title) parts.push(muse.latest_run_title)
    if (muse.shown_count > 0) parts.push(t.muse.shownWorks(muse.shown_count))
    else if (muse.active_providers > 0) parts.push(t.muse.activeProviders(muse.active_providers))
    return parts.join(' · ')
  })()

  return (
    <div className="ind-shell">
      {/* Machined Anodized Top Instrument Header */}
      <header className="ind-topbar">
        <div className="ind-brand">
          {uiPrefs.asset_pack === 'vector' ? (
            <span className="ind-brand-vec" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                <circle cx="12" cy="12" r="9" />
                <line x1="12" y1="3" x2="12" y2="7" stroke="var(--ind-sig)" strokeWidth="2.4" />
                <circle cx="12" cy="12" r="3" />
              </svg>
            </span>
          ) : (
            <img src={emblemUrl(uiPrefs.asset_pack)} alt="" aria-hidden="true" width={28} height={28} className="ind-brand-mark" />
          )}
          <span>YUNNA</span>
          <span className="ind-host-pill" title={`${hostId} · ${syncRole}`}>{hostId}</span>
        </div>

        <nav className="ind-nav" aria-label={t.nav.aria}>
          {NAV_IDS.map(id => (
            <button
              key={id}
              type="button"
              className="ind-nav-btn"
              aria-current={page === id ? 'page' : undefined}
              onClick={() => { setFocus(null); setPage(id) }}
            >
              {t.nav[id]}
            </button>
          ))}
        </nav>

        <div className="ind-top-right">
          {board && (
            <div className="ind-ledger">
              <span>{t.common.apiShort} <b>{formatUsd(board.totals.api_cost_usd, { allowZero: true })}</b></span>
              <span>{t.common.subShort} <b>{formatUsd(board.totals.sub_cost_usd, { allowZero: true })}</b></span>
              <span>{t.overview.cacheTopLabel} <b>{formatPercent(board.totals.cache_hit_rate)}</b></span>
            </div>
          )}
          <button type="button" className="ind-btn" onClick={() => openBoardDrawer('timeline')}>
            {t.nav.timeline}
          </button>
          <button type="button" className="ind-btn" onClick={() => openBoardDrawer('advice')}>
            {t.nav.advice}
          </button>
          <button type="button" className="ind-btn" onClick={() => { void loadBoard(true); setHudOpen(true) }}>
            <span>{t.nav.quickJump} ⌥Y</span>
          </button>
          <button
            type="button"
            className="ind-btn ind-btn-icon"
            onClick={() => setDark(d => !d)}
            title={t.nav.toggleTheme}
            aria-label={t.nav.toggleTheme}
          >
            {dark ? <Sun size={14} /> : <Moon size={14} />}
          </button>
          {setup && (
            <Version
              setup={setup}
              release={release}
              checking={releaseChecking}
              busy={releaseBusy}
              errorCode={releaseError}
              onCheck={fresh => void checkRelease(fresh)}
              onInstall={() => void installRelease()}
            />
          )}
        </div>
      </header>

      {/* 1-Line Sparkling Muse Boundary Capsule (strictly external; 0 embedded showcase) */}
      <div className="ind-muse" role="region" aria-label={t.muse.aria}>
        <span className="ind-muse-tag">{t.muse.brand}</span>
        <i className="ind-lamp" data-tone={museTone} aria-hidden="true" />
        <span className="ind-muse-text" title={museSummary}>{museSummary}</span>
        <div className="ind-muse-actions">
          <button
            type="button"
            className="ind-btn"
            disabled={muse !== null && !muse.showcase_available}
            onClick={() => void handleOpenShowcase()}
          >
            <span>{t.muse.openShowcase}</span>
            <ExternalLink size={11} />
          </button>
          <button
            type="button"
            className="ind-muse-toggle"
            data-paused={String(Boolean(muse?.paused))}
            aria-pressed={Boolean(muse?.paused)}
            disabled={museBusy}
            onClick={() => void handleToggleMusePause()}
          >
            {museBusy ? t.muse.pausing : muse?.paused ? t.muse.resume : t.muse.pause}
          </button>
        </div>
      </div>

      {/* Active Page Content */}
      <main className="flex min-w-0 flex-1 flex-col">
        {ready && (page === 'board' || reading) && (
          <div hidden={page !== 'board'} className="flex flex-1 flex-col">
            <BoardPage
              shown={page === 'board'}
              board={board}
              fleetRevision={fleetRevision}
              quotaRevision={quotaRevision}
              loading={boardLoading}
              error={boardError}
              windowHours={windowHours}
              liveConnected={liveConnected}
              uiPrefs={uiPrefs}
              drawerRequest={drawerRequest}
              onDrawerRequestHandled={() => setDrawerRequest(null)}
              onShowEvents={showEvents}
              onOpenSettings={() => setPage('settings')}
              onChangeWindowHours={setWindowHours}
              onRefresh={refreshBoard}
              onToast={showToast}
            />
          </div>
        )}
        {page === 'events' && (
          <EventStreamPage
            liveEvents={liveEvents}
            liveConnected={liveConnected}
            knownHosts={board?.known_hosts ?? [hostId]}
            focus={focus}
            onFocus={setFocus}
            resyncTick={resyncTick}
          />
        )}
        {page === 'usage' && (
          <div className="ind-subpage">
            <UsageCachePage />
          </div>
        )}
        {page === 'settings' && (
          <SettingsPage
            dark={dark}
            onDark={setDark}
            uiPrefs={uiPrefs}
            onUpdateUiPrefs={handleUpdateUiPrefs}
            museStatus={muse}
            hostId={hostId}
            syncRole={syncRole}
            version={setup?.version ?? null}
            isLocal={Boolean(setup?.local)}
            release={release}
            releaseChecking={releaseChecking}
            releaseBusy={releaseBusy}
            onCheckRelease={() => void checkRelease(true)}
            onInstallRelease={() => void installRelease()}
            onOpenSources={() => void loadConfig(true)}
            onOpenStorage={() => openBoardDrawer('storage')}
            onBoardRefresh={refreshBoard}
          />
        )}
      </main>

      {showWizard && setup && (
        <OnboardingWizard
          setup={setup}
          onCompleted={() => {
            setFleetRevision(v => v + 1)
            setShowWizard(false)
            void loadConfig()
            if (ready) void loadBoard()
          }}
          onClose={() => { setShowWizard(false); setReady(true) }}
        />
      )}

      <TeleportHud
        open={hudOpen}
        topics={board?.topics ?? []}
        onClose={() => setHudOpen(false)}
        onOpenEvents={showEvents}
      />

      {toastMsg && (
        <div className="ind-toast" role="status" aria-live="polite">
          {toastMsg}
        </div>
      )}
    </div>
  )
}

export default App
