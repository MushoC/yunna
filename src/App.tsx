import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Activity,
  BarChart3,
  Download,
  Laptop,
  LayoutDashboard,
  Moon,
  Settings,
  SlidersHorizontal,
  Sun,
  Terminal,
} from 'lucide-react'
import { useI18n } from './lib/i18n'
import { useDismiss } from './lib/use-dismiss'
import { BoardPage } from './components/BoardPage'
import { EventStreamPage } from './components/EventStreamPage'
import { OnboardingWizard } from './components/OnboardingWizard'
import { SettingsPage } from './components/SettingsPage'
import { SyncDevicesPage } from './components/SyncDevicesPage'
import { TeleportHud } from './components/TeleportHud'
import type { EventFocus } from './components/ProjectFlow'
import { UsageCachePage } from './components/UsageCachePage'
import brandIconUrl from './assets/brand-icon.png'
import {
  batchTraceEvents,
  subscribeLiveStream,
  yunnaApi,
  type BoardSummary,
  type YunnaConfigResponse,
  type ReleaseStatus,
  type PageId,
  type TraceEventRow,
} from './lib/stream-client'

const NAV_IDS: Array<{ id: PageId; icon: typeof LayoutDashboard }> = [
  { id: 'board', icon: LayoutDashboard },
  { id: 'events', icon: Activity },
  { id: 'usage', icon: BarChart3 },
  { id: 'sync', icon: Laptop },
  { id: 'settings', icon: Settings },
]

function Version({ setup, active }: { setup: YunnaConfigResponse; active: boolean }) {
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const [release, setRelease] = useState<ReleaseStatus | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorCode, setErrorCode] = useState<'' | 'check' | 'checksum' | 'upgrade'>('')
  useDismiss(ref, open, '.yunna-version', () => setOpen(false))
  useEffect(() => {
    if (!active || !setup.local || release) return
    let live = true
    void yunnaApi.getRelease().then(state => {
      if (live) setRelease(state)
    }, () => { if (live) setErrorCode('check') })
    return () => { live = false }
  }, [active, setup.local, release])

  const install = async () => {
    if (!release?.available || !release.latest || busy) return
    setBusy(true)
    setErrorCode('')
    try {
      const result = await yunnaApi.installRelease(release.latest)
      if (result.ok) setRelease({ ...release, available: false, code: result.code })
      else if (result.code === 'release_changed') setRelease(null)
      else setErrorCode(result.code === 'checksum_mismatch' ? 'checksum' : 'upgrade')
    } catch {
      setErrorCode('upgrade')
    } finally {
      setBusy(false)
    }
  }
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
  return (
    <div className="yunna-version" ref={ref}>
      <button onClick={() => setOpen(v => !v)} disabled={!setup.local}
        aria-label={release?.available && release.latest ? t.version.newVersionAria(release.latest) : t.version.versionAria} aria-expanded={open}>
        v{setup.version}{release?.available && <i className="update-dot" />}
      </button>
      {open && <div className="version-menu">
        {release?.available && release.latest ? <button onClick={() => void install()} disabled={busy}>
          <Download size={14} />{busy ? t.version.upgrading : t.version.upgradeTo(release.latest)}
        </button> : !error && <span>{release ? status[release.code] : t.version.checking}</span>}
        {error && <span role="alert">{error}</span>}
      </div>}
    </div>
  )
}

const kept = (key: string) => localStorage.getItem(`yunna.${key}`)
const BOARD_REFRESH_MS = 30_000

export function App() {
  const { t } = useI18n()
  const [page, setPage] = useState<PageId>(() => NAV_IDS.find(item => item.id === kept('page'))?.id ?? 'board')
  const [dark, setDark] = useState(() => kept('theme') !== 'light')
  const [geek, setGeek] = useState(() => kept('geek') === 'true')
  const [waterRipple, setWaterRipple] = useState(() => kept('waterRipple') !== 'false')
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
  const [resyncTick, setResyncTick] = useState(0)
  const [liveEvents, setLiveEvents] = useState<TraceEventRow[]>([])
  const [liveConnected, setLiveConnected] = useState(false)
  const [hostId, setHostId] = useState<string>('local')
  const [syncRole, setSyncRole] = useState<'standalone' | 'hub' | 'spoke'>('standalone')

  // 关窗会销毁页面：记住主题、所在页、时间范围和极客视图，重开时回到原处
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
    for (const [key, value] of Object.entries({ page, theme: dark ? 'dark' : 'light', hours: windowHours, geek, waterRipple })) {
      localStorage.setItem(`yunna.${key}`, String(value))
    }
  }, [page, dark, windowHours, geek, waterRipple])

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

  const loadConfig = useCallback(async (open = false) => {
    try {
      const cfg = await yunnaApi.getConfig()
      setSetup(cfg)
      setHostId(cfg.host_id)
      setSyncRole(cfg.config.sync.role)
      setShowWizard(open || !cfg.config.onboarding_completed)
      if (cfg.config.onboarding_completed) setReady(true)
    } catch (err) {
      setReady(true)
      setBoardError(prev => prev ?? (err instanceof Error ? err.message : String(err)))
    }
  }, [])

  useEffect(() => {
    void loadConfig()
  }, [loadConfig])

  useEffect(() => {
    if (ready) void loadBoard()
  }, [ready, loadBoard])

  const loadBoardRef = useRef(loadBoard)
  loadBoardRef.current = loadBoard

  useEffect(() => {
    if (!ready) return
    const batch = batchTraceEvents(setLiveEvents)
    const reloadQuota = () => setQuotaRevision(n => n + 1)
    const unsub = subscribeLiveStream(batch.push, connected => {
      setLiveConnected(connected)
      // Control frames have no replay ID. Cover the gap before the socket opened, too.
      if (connected) reloadQuota()
    }, {
      watchdogMs: 35_000,
      onQuotaUpdated: reloadQuota,
      onResync: () => {
        reloadQuota()
        setResyncTick(n => n + 1)
        void loadBoardRef.current(true)
      },
    })
    return () => {
      unsub()
      batch.close()
    }
  }, [ready])

  // Keep dynamic causal liveness & freshness phi updated during quiet periods without new trace frames.
  useEffect(() => {
    if (!ready || page !== 'board') return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadBoardRef.current(true)
    }, BOARD_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [ready, page])

  // Global ⌥Y / ⌘⇧Y Teleport HUD hotkey with strict IME composition guard
  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      const isOptY = e.altKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyY'
      const isCmdShiftY = (e.metaKey || e.ctrlKey) && e.shiftKey && e.code === 'KeyY'
      if (isOptY || isCmdShiftY) {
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

  // New steps move the board along, twice a minute at most and only while it is open
  const newest = liveEvents[0]?.event_id
  const shownMs = board?.generated_ms
  useEffect(() => {
    if (page !== 'board' || !newest || !shownMs) return
    const id = window.setTimeout(() => void loadBoard(true), Math.max(0, shownMs + BOARD_REFRESH_MS - Date.now()))
    return () => window.clearTimeout(id)
  }, [page, newest, shownMs, loadBoard])

  // The board waits behind the steps of a task, so the way back leads to where the reader was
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

  return (
    <div className="yunna-shell flex min-h-screen flex-col bg-background text-foreground lg:flex-row">
      {/* Sidebar */}
      <aside className="yunna-nav bg-sidebar">
        <div className="yunna-brand min-w-0">
          <img src={brandIconUrl} width={30} height={30} alt="" aria-hidden="true" className="yunna-brand-mark" />
          <span className="min-w-0 truncate text-20 font-semibold tracking-tight">Yunna</span>
        </div>
        <div className="yunna-host min-w-0 text-muted-foreground" title={hostId}>
          <span className="min-w-0 truncate">{hostId}</span>
          <span className="max-w-[92px] shrink-0 truncate rounded bg-secondary px-1.5 py-0.5 font-mono text-10">{syncRole}</span>
        </div>

        <nav aria-label={t.nav.aria}>
          {NAV_IDS.map(item => {
            const Icon = item.icon
            const active = page === item.id
            const label = t.nav[item.id]
            return (
              <button
                key={item.id}
                onClick={() => { setFocus(null); setPage(item.id) }}
                aria-current={active ? 'page' : undefined}
                className={`flex items-center gap-2 rounded-md px-2.5 py-2 text-13 transition-colors ${
                  active
                    ? 'bg-secondary font-medium text-foreground'
                    : 'text-muted-foreground hover:bg-secondary/50 hover:text-foreground'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{label}</span>
              </button>
            )
          })}
        </nav>

        <div className="yunna-tools text-12">
          <div className="flex items-center justify-between px-2 py-1 text-muted-foreground">
            <span className="live-indicator inline-flex items-center gap-1.5">
              <span className={`h-2 w-2 rounded-full ${liveConnected ? 'bg-ok' : 'bg-muted-foreground'}`} />
              <span>{liveConnected ? t.nav.liveOnline : t.nav.reconnecting}</span>
            </span>
            <button
              onClick={() => setDark(d => !d)}
              className="rounded p-2 hover:bg-secondary hover:text-foreground"
              title={t.nav.toggleTheme}
              aria-label={t.nav.toggleTheme}
            >
              {dark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </button>
          </div>
          <button
            type="button"
            onClick={() => { void loadBoard(true); setHudOpen(true) }}
            title={`${t.hud.title} (⌥Y)`}
            className="flex lg:w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
          >
            <span className="inline-flex items-center gap-2">
              <Terminal className="h-3.5 w-3.5 text-primary" />
              <span className="hidden lg:inline">{t.hud.openTrigger}</span>
            </span>
            <kbd className="hidden rounded border border-border bg-background/70 px-1 py-0.5 font-mono text-10 lg:inline">⌥Y</kbd>
          </button>
          <button
            onClick={() => void loadConfig(true)} title={t.nav.sources}
            className="flex lg:w-full items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span className="hidden lg:inline">{t.nav.sources}</span>
          </button>
          {setup && <Version setup={setup} active={ready && !showWizard} />}
        </div>
      </aside>

      {/* Main Content */}
      <main className="min-w-0 flex-1 p-4 md:p-6 xl:px-8">
        <div className="mx-auto max-w-6xl">
          {ready && (page === 'board' || reading) && <div hidden={page !== 'board'}>
            <BoardPage
              shown={page === 'board'}
              board={board}
              fleetRevision={fleetRevision}
              quotaRevision={quotaRevision}
              loading={boardLoading}
              error={boardError}
              windowHours={windowHours}
              liveEvents={liveEvents}
              liveConnected={liveConnected}
              onShowEvents={showEvents}
              geek={geek}
              onGeek={setGeek}
              waterRipple={waterRipple}
              onWaterRipple={setWaterRipple}
              onChangeWindowHours={setWindowHours}
              onRefresh={refreshBoard}
            />
          </div>}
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
          {page === 'usage' && <UsageCachePage />}
          {page === 'sync' && <SyncDevicesPage onBoardRefresh={refreshBoard} />}
          {page === 'settings' && (
            <SettingsPage
              dark={dark}
              onDark={setDark}
              geek={geek}
              onGeek={setGeek}
              waterRipple={waterRipple}
              onWaterRipple={setWaterRipple}
              hostId={hostId}
              syncRole={syncRole}
              version={setup?.version ?? null}
              onOpenSources={() => void loadConfig(true)}
            />
          )}
        </div>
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
    </div>
  )
}

export default App
