import { memo, useEffect, useState } from 'react'
import { CheckCircle2, Copy, Laptop, Network, RefreshCw, Server } from 'lucide-react'
import { formatRelativeTime } from '../lib/format'
import { GeekSwitch } from './ProjectFlow'
import {
  yunnaApi,
  type SyncStatusResponse,
  type TailscaleStatusResponse,
} from '../lib/stream-client'

export const SyncDevicesPage = memo(function SyncDevicesPage({ onBoardRefresh, geek, onGeek }: {
  onBoardRefresh: () => void; geek: boolean; onGeek: (on: boolean) => void
}) {
  const [tsStatus, setTsStatus] = useState<TailscaleStatusResponse | null>(null)
  const [syncStatus, setSyncStatus] = useState<SyncStatusResponse | null>(null)
  const [role, setRole] = useState<'standalone' | 'hub' | 'spoke'>('standalone')
  const [hubUrl, setHubUrl] = useState('')
  const [token, setToken] = useState('')
  const [generatedToken, setGeneratedToken] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [feedback, setFeedback] = useState<{ ok: boolean; msg: string } | null>(null)

  const loadAll = async () => {
    const [ts, st] = await Promise.all([
      yunnaApi.getTailscaleStatus(),
      yunnaApi.getSyncStatus(),
    ])
    setTsStatus(ts)
    setSyncStatus(st)
    setRole(st.role)
    if (st.hub_url) setHubUrl(st.hub_url)
  }

  useEffect(() => {
    void loadAll()
  }, [])

  const handleSavePair = async () => {
    setSaving(true)
    setFeedback(null)
    try {
      const res = await yunnaApi.pairTailscale({
        role,
        hub_url: role === 'spoke' ? hubUrl.trim() : undefined,
        token: token.trim() || undefined,
      })
      if (res.sync_token) setGeneratedToken(res.sync_token)
      setFeedback({
        ok: true,
        msg:
          role === 'hub'
            ? '已切换为中心节点（Hub），请在其他设备填入下方地址与同步令牌。'
            : role === 'spoke'
              ? '已保存并完成握手同步。'
              : '已切换为单机模式。',
      })
      await loadAll()
      onBoardRefresh()
    } catch (err) {
      setFeedback({ ok: false, msg: err instanceof Error ? err.message : String(err) })
    } finally {
      setSaving(false)
    }
  }

  const handleSyncNow = async () => {
    setSyncing(true)
    setFeedback(null)
    try {
      const res = await yunnaApi.triggerSyncNow()
      setFeedback({
        ok: Boolean(res.ok),
        msg: res.ok
          ? `同步完成：拉取 ${String(res.pulled_inserted ?? 0)} 条，推送 ${String(res.pushed_inserted ?? 0)} 条。`
          : `未执行：${String(res.reason ?? '请检查配置')}`,
      })
      await loadAll()
      onBoardRefresh()
    } catch (err) {
      setFeedback({ ok: false, msg: err instanceof Error ? err.message : String(err) })
    } finally {
      setSyncing(false)
    }
  }

  const copyText = (text: string) => {
    void navigator.clipboard?.writeText(text)
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-20 font-semibold tracking-tight text-foreground">跨设备同步</h1>
        <div className="flex items-center gap-2">
          {syncStatus?.role === 'spoke' && (
            <button
              type="button"
              onClick={() => void handleSyncNow()}
              disabled={syncing}
              className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-12 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
              <span>立即同步</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadAll()}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-12 font-medium text-foreground hover:bg-secondary"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>刷新探测</span>
          </button>
        </div>
      </div>

      {/* Role & Pairing Card */}
      <div className="rounded-lg border border-border bg-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-14 font-semibold text-foreground">节点角色</h2>
          <div className="flex items-center gap-3 font-mono text-11">
            <span className="text-muted-foreground">{syncStatus?.host_id ?? '—'}</span>
            <span className={tsStatus?.running ? 'text-ok' : 'text-muted-foreground'}>
              {tsStatus?.running
                ? `Tailscale 在线 · ${tsStatus.self?.dns_name || tsStatus.self?.ip || '已连接'}`
                : 'Tailscale 未运行'}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          {([
            { id: 'standalone', title: '单机', desc: '仅汇总本机日志', icon: Laptop },
            { id: 'hub', title: '中心节点 · Hub', desc: '常驻主机接收多端汇总', icon: Server },
            { id: 'spoke', title: '随身节点 · Spoke', desc: '与中心节点双向同步增量', icon: Network },
          ] as const).map(item => {
            const Icon = item.icon
            const active = role === item.id
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setRole(item.id)}
                className={`flex flex-col items-start rounded-lg border p-3 text-left transition-colors ${
                  active
                    ? 'border-primary bg-primary/10'
                    : 'border-border bg-background/60 hover:bg-secondary/60'
                }`}
              >
                <div className="flex items-center gap-2 text-13 font-medium text-foreground">
                  <Icon className="h-4 w-4 text-primary" />
                  <span>{item.title}</span>
                </div>
                <span className="mt-1 text-11 text-muted-foreground">{item.desc}</span>
              </button>
            )
          })}
        </div>

        {role === 'hub' && (
          <div className="rounded-md bg-secondary/50 p-3 text-12 space-y-2">
            <div className="text-foreground">
              常驻命令：<code className="rounded bg-background px-1.5 py-0.5 font-mono text-11">yunna --headless --hub</code>
            </div>
            {tsStatus?.self && (
              <div className="flex flex-wrap items-center gap-2 text-11 text-muted-foreground">
                <span>Tailnet 地址：</span>
                <code className="rounded bg-background px-1.5 py-0.5 font-mono text-foreground">
                  {tsStatus.self.suggested_https_url || tsStatus.self.suggested_http_url}
                </code>
              </div>
            )}
            {generatedToken && (
              <div className="flex flex-wrap items-center gap-2 rounded border border-ok/40 bg-ok/10 px-3 py-2 text-11">
                <span className="font-medium text-ok">同步令牌：</span>
                <code className="font-mono text-foreground">{generatedToken}</code>
                <button
                  type="button"
                  onClick={() => copyText(generatedToken)}
                  className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 text-11 hover:bg-secondary"
                >
                  <Copy className="h-3 w-3" /> 复制
                </button>
              </div>
            )}
          </div>
        )}

        {role === 'spoke' && (
          <div className="space-y-3 border-t border-border pt-4">
            {tsStatus?.suggested_hub_urls && tsStatus.suggested_hub_urls.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-11">
                <span className="text-muted-foreground">在线节点：</span>
                {tsStatus.suggested_hub_urls.map(p => (
                  <button
                    key={p.host_name || p.http_url}
                    type="button"
                    onClick={() => setHubUrl(p.http_url || p.https_url || '')}
                    className="rounded-full border border-border bg-secondary px-2.5 py-0.5 font-mono text-11 text-foreground hover:border-primary"
                  >
                    {p.host_name} ({p.http_url || p.https_url})
                  </button>
                ))}
              </div>
            )}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-11 text-muted-foreground">Hub 地址</label>
                <input
                  value={hubUrl}
                  onChange={e => setHubUrl(e.target.value)}
                  placeholder="http://100.x.y.z:18900"
                  className="w-full rounded-md border border-border bg-background px-3 py-1.5 font-mono text-12 text-foreground focus:border-primary focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-11 text-muted-foreground">同步令牌</label>
                <input
                  type="password"
                  value={token}
                  onChange={e => setToken(e.target.value)}
                  placeholder={syncStatus?.has_token ? '已保存（留空不变）' : '粘贴同步令牌'}
                  className="w-full rounded-md border border-border bg-background px-3 py-1.5 font-mono text-12 text-foreground focus:border-primary focus:outline-none"
                />
              </div>
            </div>
          </div>
        )}

        <div className="flex justify-end border-t border-border pt-4">
          <button
            type="button"
            onClick={() => void handleSavePair()}
            disabled={saving || (role === 'spoke' && !hubUrl.trim())}
            className="inline-flex items-center gap-1.5 rounded-md bg-primary px-4 py-1.5 text-12 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            <CheckCircle2 className="h-4 w-4" />
            <span>{saving ? '保存中…' : role === 'spoke' ? '保存并同步' : '保存'}</span>
          </button>
        </div>

        {feedback && (
          <div
            className={`rounded-md border px-3 py-2 text-12 ${
              feedback.ok
                ? 'border-ok/40 bg-ok/10 text-ok'
                : 'border-destructive/40 bg-destructive/10 text-destructive'
            }`}
          >
            {feedback.msg}
          </div>
        )}
      </div>

      {/* Sync Progress */}
      <div className="rounded-lg border border-border bg-card p-4">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-13 font-semibold text-foreground">设备同步进度</h2>
          <span className="text-11 text-muted-foreground">
            最近同步：{syncStatus?.last_sync_ms ? formatRelativeTime(syncStatus.last_sync_ms) : '未触发'}
          </span>
        </div>
        {!syncStatus || Object.keys(syncStatus.watermarks).length === 0 ? (
          <div className="text-12 text-muted-foreground">暂无同步记录</div>
        ) : (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {Object.entries(syncStatus.watermarks).map(([host, seq]) => (
              <div key={host} className="flex items-center justify-between rounded-md bg-secondary/60 px-3 py-2 text-12">
                <span className="font-mono font-medium text-foreground">{host}</span>
                <span className="font-mono text-11 tabular-nums text-muted-foreground">#{seq}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between rounded-lg border border-border bg-card p-4">
        <h2 className="text-13 font-semibold text-foreground">项目流显示</h2>
        <GeekSwitch on={geek} onChange={onGeek} label="极客深度视图" />
      </div>
    </div>
  )
})
