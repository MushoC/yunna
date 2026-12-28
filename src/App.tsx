import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Activity,
  BarChart3,
  Download,
  Laptop,
  LayoutDashboard,
  Moon,
  SlidersHorizontal,
  Sun,
} from 'lucide-react'
import { useDismiss } from './lib/use-dismiss'
import { BoardPage } from './components/BoardPage'
import { EventStreamPage } from './components/EventStreamPage'
import { OnboardingWizard } from './components/OnboardingWizard'
import { SyncDevicesPage } from './components/SyncDevicesPage'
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

const NAV_ITEMS: Array<{ id: PageId; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'board', label: '追溯看板', icon: LayoutDashboard },
  { id: 'events', label: '事件流', icon: Activity },
  { id: 'usage', label: '花费与缓存', icon: BarChart3 },
  { id: 'sync', label: '跨设备同步', icon: Laptop },
]

function Version({ setup, active }: { setup: YunnaConfigResponse; active: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const [release, setRelease] = useState<ReleaseStatus | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useDismiss(ref, open, '.yunna-version', () => setOpen(false))
  useEffect(() => {
    if (!active || !setup.local || release) return
    let live = true
    void yunnaApi.getRelease().then(state => {
      if (live) setRelease(state)
    }, () => { if (live) setError('检查失败') })
    return () => { live = false }
  }, [active, setup.local, release])

  const install = async () => {
    if (!release?.available || !release.latest || busy) return
    setBusy(true)
    setError('')
    try {
      const result = await yunnaApi.installRelease(release.latest)
      if (result.ok) setRelease({ ...release, available: false, code: result.code })
      else if (result.code === 'release_changed') setRelease(null)
      else setError(result.code === 'checksum_mismatch' ? '校验失败，已中止' : '升级失败')
    } catch {
      setError('升级失败')
    } finally {
      setBusy(false)
    }
  }
  const status: Record<string,string> = {
    restart: '已安装，重启 Yunna 生效', current: '已是最新版', gh_missing: '未检出 gh',
    no_release: '暂无 Release', release_unavailable: '暂时无法检查',
  }
  return (
    <div className="yunna-version" ref={ref}>
      <button onClick={() => setOpen(v => !v)} disabled={!setup.local}
        aria-label={release?.available ? '新版本 ' + release.latest : 'Yunna 版本'} aria-expanded={open}>
        v{setup.version}{release?.available && <i className="update-dot" />}
      </button>
      {open && <div className="version-menu">
        {release?.available ? <button onClick={() => void install()} disabled={busy}>
          <Download size={14} />{busy ? '正在升级…' : '升级到 v' + release.latest}
        </button> : !error && <span>{release ? status[release.code] : '检查中…'}</span>}
        {error && <span role="alert">{error}</span>}
      </div>}
    </div>
  )
}

const kept = (key: string) => localStorage.getItem(`yunna.${key}`)
const BOARD_REFRESH_MS = 30_000

export function App() {
  const [page, setPage] = useState<PageId>(() => NAV_ITEMS.find(item => item.id === kept('page'))?.id ?? 'board')
  const [dark, setDark] = useState(() => kept('theme') !== 'light')
  const [geek, setGeek] = useState(() => kept('geek') === 'true')
  const [focus, setFocus] = useState<EventFocus | null>(null)
  const [board, setBoard] = useState<BoardSummary | null>(null)
  const [windowHours, setWindowHours] = useState<number>(() => (kept('hours') === '24' ? 24 : 168))
  const [boardLoading, setBoardLoading] = useState(false)
  const [boardError, setBoardError] = useState<string | null>(null)
  const [setup, setSetup] = useState<YunnaConfigResponse | null>(null)
  const [ready, setReady] = useState(false)
  const [fleetRevision, setFleetRevision] = useState(0)
  const [showWizard, setShowWizard] = useState(false)
  const [liveEvents, setLiveEvents] = useState<TraceEventRow[]>([])
  const [liveConnected, setLiveConnected] = useState(false)
  const [hostId, setHostId] = useState<string>('local')
  const [syncRole, setSyncRole] = useState<'standalone' | 'hub' | 'spoke'>('standalone')

  // 关窗会销毁页面：记住主题、所在页、时间范围和极客视图，重开时回到原处
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
    for (const [key, value] of Object.entries({ page, theme: dark ? 'dark' : 'light', hours: windowHours, geek })) {
      localStorage.setItem(`yunna.${key}`, String(value))
    }
  }, [page, dark, windowHours, geek])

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

  useEffect(() => {
    if (!ready) return
    const batch = batchTraceEvents(setLiveEvents)
    const unsub = subscribeLiveStream(batch.push, setLiveConnected)
    return () => {
      unsub()
      batch.close()
    }
  }, [ready])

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
        <div className="yunna-brand">
          <img src={brandIconUrl} width={30} height={30} alt="" aria-hidden="true" className="yunna-brand-mark" />
          <span className="text-20 font-semibold tracking-tight">Yunna</span>
        </div>
        <div className="yunna-host text-muted-foreground" title={hostId}>
          <span className="truncate">{hostId}</span>
          <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-10">{syncRole}</span>
        </div>

        <nav aria-label="主导航">
          {NAV_ITEMS.map(item => {
            const Icon = item.icon
            const active = page === item.id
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
                <span>{item.label}</span>
              </button>
            )
          })}
        </nav>

        <div className="yunna-tools text-12">
          <div className="flex items-center justify-between px-2 py-1 text-muted-foreground">
            <span className="live-indicator inline-flex items-center gap-1.5">
              <span className={`h-2 w-2 rounded-full ${liveConnected ? 'bg-ok' : 'bg-muted-foreground'}`} />
              <span>{liveConnected ? '实时流在线' : '重连中'}</span>
            </span>
            <button
              onClick={() => setDark(d => !d)}
              className="rounded p-2 hover:bg-secondary hover:text-foreground"
              title="切换深/浅主题"
            >
              {dark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </button>
          </div>
          <button
            onClick={() => void loadConfig(true)} title="采集源与节点"
            className="flex lg:w-full items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span className="hidden lg:inline">采集源与节点</span>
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
              loading={boardLoading}
              error={boardError}
              windowHours={windowHours}
              liveEvents={liveEvents}
              liveConnected={liveConnected}
              onShowEvents={showEvents}
              geek={geek}
              onGeek={setGeek}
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
            />
          )}
          {page === 'usage' && <UsageCachePage />}
          {page === 'sync' && <SyncDevicesPage onBoardRefresh={refreshBoard} geek={geek} onGeek={setGeek} />}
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
    </div>
  )
}

export default App
