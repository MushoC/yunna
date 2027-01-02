import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { Gauge, RefreshCw } from 'lucide-react'
import { SUBSCRIPTION_QUOTA_PROVIDERS, type SubscriptionQuotaSnapshot } from '../../server/contracts/api-contract.mjs'
import { useI18n } from '../lib/i18n'
import { quotaAmount, quotaView } from '../lib/subscription-quota'
import { yunnaApi } from '../lib/stream-client'
import { VendorBadge } from './VendorMark'

export const SubscriptionQuotaCard = memo(function SubscriptionQuotaCard({ shown, revision }: { shown: boolean; revision: number }) {
  const { t } = useI18n()
  const [snapshot, setSnapshot] = useState<SubscriptionQuotaSnapshot | null>(null)
  const [failed, setFailed] = useState(false)
  const [manual, setManual] = useState(false)
  const [now, setNow] = useState(0)
  const request = useRef(0)
  const opened = useRef(false)

  const load = useCallback(async (mode: 'open' | 'signal' | 'manual') => {
    const ticket = ++request.current
    if (mode === 'manual') setManual(true)
    try {
      const data = mode === 'manual' ? await yunnaApi.refreshSubscriptionQuota() : await yunnaApi.getSubscriptionQuota(mode === 'open')
      if (ticket !== request.current) return
      setSnapshot(data)
      setNow(data.observed_at_ms)
      setFailed(false)
    } catch {
      if (ticket === request.current) setFailed(true)
    } finally {
      if (mode === 'manual') setManual(false)
    }
  }, [])

  useEffect(() => {
    if (shown) void load(opened.current ? 'signal' : 'open')
    opened.current = shown
    return () => { request.current++ }
  }, [shown, revision, load])

  // Hide the old percentage at reset, even if the probe or stream is still unavailable.
  useEffect(() => {
    if (!shown || !snapshot) return
    const next = Math.min(...snapshot.providers.flatMap(p => p.windows.map(w => Date.parse(w.resets_at ?? ''))).filter(ms => ms > now))
    if (!Number.isFinite(next)) return
    const start = Date.now()
    const timer = window.setTimeout(() => setNow(now + Date.now() - start), Math.min(next - now, 2_147_483_647))
    return () => window.clearTimeout(timer)
  }, [shown, snapshot, now])

  const busy = manual || (!failed && snapshot?.providers.some(p => p.refreshing))
  return (
    <section className="subscription-quota" aria-label={t.quota.title}>
      <header className="flex items-center gap-2 px-4">
        <Gauge size={15} className="text-primary" aria-hidden="true" />
        <h2 className="mr-auto text-13 font-semibold">{t.quota.title}</h2>
        {failed && <span className="text-11 text-destructive" role="status">{t.quota.probe_failed}</span>}
        <button type="button" aria-label={t.quota.refresh} title={t.quota.refresh}
          className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-12 text-muted-foreground hover:bg-secondary hover:text-foreground disabled:cursor-default"
          disabled={manual || snapshot?.disabled} onClick={() => void load('manual')}>
          <RefreshCw size={13} className={busy ? 'motion-safe:animate-spin' : undefined} aria-hidden="true" />
          {busy ? t.quota.refreshing : t.common.refresh}
        </button>
      </header>
      <ul aria-live="polite">
        {SUBSCRIPTION_QUOTA_PROVIDERS.map(spec => {
          const entry = snapshot?.providers.find(p => p.provider === spec.id)
          const view = quotaView(spec, entry, now, failed)
          const unpriced = entry?.weekly_unpriced_calls ?? 0
          return (
            <li key={spec.id} data-provider={spec.id} data-tone={view.tone}>
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <VendorBadge sourceApp={spec.sourceApps[0] ?? spec.id} compact />
                <span className="text-12 font-medium" title={entry?.detail ?? undefined}>
                  {view.percent === null ? t.quota[view.state] : t.quota[view.state](view.percent, view.period && t.quota.periods[view.period])}
                </span>
              </div>
              <div className="quota-track" aria-hidden="true">
                {view.percent !== null && <i style={{ width: `${Math.min(100, view.percent)}%` }} />}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-x-2 text-11 text-muted-foreground">
                <span>{view.reset && t.quota.reset(view.reset)}</span>
                <span title={unpriced ? t.quota.unpriced(unpriced) : undefined}>
                  {entry?.window_kind === 'rolling_7d' ? t.quota.rolling : t.quota.weekly}{' '}
                  <b className="font-mono font-medium text-ledger-sub">{quotaAmount(entry)}</b>
                </span>
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
})
