import { useCallback, useEffect, useState } from 'react'
import {
  Activity,
  BarChart3,
  Laptop,
  LayoutDashboard,
  Moon,
  SlidersHorizontal,
  Sun,
} from 'lucide-react'
import { BoardPage } from './components/BoardPage'
import { EventStreamPage } from './components/EventStreamPage'
import { OnboardingWizard } from './components/OnboardingWizard'
import { SyncDevicesPage } from './components/SyncDevicesPage'
import { UsageCachePage } from './components/UsageCachePage'
import {
  subscribeLiveStream,
  yunnaApi,
  type BoardSummary,
  type CollectorInfo,
  type PageId,
  type TraceEventRow,
} from './lib/stream-client'

const NAV_ITEMS: Array<{ id: PageId; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'board', label: '追溯看板', icon: LayoutDashboard },
  { id: 'events', label: '事件流', icon: Activity },
  { id: 'usage', label: '花费与缓存', icon: BarChart3 },
  { id: 'sync', label: '跨设备同步', icon: Laptop },
]

export function App() {
  const [page, setPage] = useState<PageId>('board')
  const [dark, setDark] = useState(true)
  const [board, setBoard] = useState<BoardSummary | null>(null)
  const [windowHours, setWindowHours] = useState<number>(168)
  const [boardLoading, setBoardLoading] = useState(false)
  const [boardError, setBoardError] = useState<string | null>(null)
  const [collectors, setCollectors] = useState<CollectorInfo[]>([])
  const [showWizard, setShowWizard] = useState(false)
  const [liveEvents, setLiveEvents] = useState<TraceEventRow[]>([])
  const [liveConnected, setLiveConnected] = useState(false)
  const [hostId, setHostId] = useState<string>('local')
  const [syncRole, setSyncRole] = useState<'standalone' | 'hub' | 'spoke'>('standalone')

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
  }, [dark])

  const loadBoard = useCallback(async (hours = windowHours) => {
    setBoardLoading(true)
    setBoardError(null)
    try {
      const summary = await yunnaApi.getBoardSummary(hours)
      setBoard(summary)
      setHostId(summary.host_id)
    } catch (err) {
      setBoardError(err instanceof Error ? err.message : String(err))
    } finally {
      setBoardLoading(false)
    }
  }, [windowHours])

  const loadConfig = useCallback(async () => {
    try {
      const cfg = await yunnaApi.getConfig()
      setCollectors(cfg.collectors)
      setHostId(cfg.host_id)
      setSyncRole(cfg.config.sync.role)
      if (!cfg.config.onboarding_completed) {
        setShowWizard(true)
      }
    } catch (err) {
      setBoardError(prev => prev ?? (err instanceof Error ? err.message : String(err)))
    }
  }, [])

  useEffect(() => {
    void loadConfig()
    void loadBoard()
  }, [loadConfig, loadBoard])

  useEffect(() => {
    const unsub = subscribeLiveStream(
      ev => {
        setLiveEvents(prev => [ev, ...prev].slice(0, 200))
      },
      connected => setLiveConnected(connected),
    )
    return unsub
  }, [])

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground lg:flex-row">
      {/* Sidebar */}
      <aside className="yunna-nav bg-sidebar">
        <div className="yunna-brand">
          <svg width="30" height="30" viewBox="0 0 32 32" fill="none" strokeWidth="3" aria-hidden="true">
            <path d="m6 6 8 9a8 8 0 0 1 2 5v6" className="stroke-primary" />
            <path d="m26 6-8 9a8 8 0 0 0-2 5v6" className="stroke-foreground" />
            <circle cx="6" cy="6" r="3" className="fill-sidebar stroke-primary" />
            <circle cx="26" cy="6" r="3" className="fill-sidebar stroke-foreground" />
            <circle cx="16" cy="26" r="3" className="fill-sidebar stroke-foreground" />
          </svg>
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
                onClick={() => setPage(item.id)}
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
            <span className="inline-flex items-center gap-1.5">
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
            onClick={() => setShowWizard(true)} title="采集源与引导设置"
            className="flex lg:w-full items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span className="hidden lg:inline">采集源与引导设置</span>
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <main className="min-w-0 flex-1 p-4 md:p-6 xl:px-8">
        <div className="mx-auto max-w-6xl">
          {page === 'board' && (
            <BoardPage
              board={board}
              loading={boardLoading}
              error={boardError}
              windowHours={windowHours}
              liveEvents={liveEvents}
              liveConnected={liveConnected}
              onShowEvents={() => setPage('events')}
              onChangeWindowHours={setWindowHours}
              onRefresh={() => void loadBoard()}
            />
          )}
          {page === 'events' && (
            <EventStreamPage
              liveEvents={liveEvents}
              liveConnected={liveConnected}
              knownHosts={board?.known_hosts ?? [hostId]}
            />
          )}
          {page === 'usage' && <UsageCachePage />}
          {page === 'sync' && <SyncDevicesPage onBoardRefresh={() => void loadBoard()} />}
        </div>
      </main>

      {showWizard && (
        <OnboardingWizard
          collectors={collectors}
          onCompleted={() => {
            setShowWizard(false)
            void loadConfig()
            void loadBoard()
          }}
          onClose={() => setShowWizard(false)}
        />
      )}
    </div>
  )
}

export default App
