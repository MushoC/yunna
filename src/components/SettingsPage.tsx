import { memo } from 'react'
import { Check, Download, Globe, HardDrive, Moon, RefreshCw, SlidersHorizontal, Sun } from 'lucide-react'
import { useI18n, type Locale } from '../lib/i18n'
import type { MuseStatus, ReleaseStatus, UiAssetPack, UiPreferences } from '../lib/stream-client'
import { LedgerRetentionBar } from './LivenessControls'
import { SyncDevicesPage } from './SyncDevicesPage'

interface SettingsPageProps {
  dark: boolean
  onDark: (dark: boolean) => void
  uiPrefs: UiPreferences
  onUpdateUiPrefs: (patch: Partial<UiPreferences>) => void
  museStatus: MuseStatus | null
  hostId: string
  syncRole: 'standalone' | 'hub' | 'spoke'
  version: string | null
  isLocal: boolean
  release: ReleaseStatus | null
  releaseChecking: boolean
  releaseBusy: boolean
  onCheckRelease: () => void
  onInstallRelease: () => void
  onOpenSources: () => void
  onOpenStorage: () => void
  onBoardRefresh: () => void
}

const SWAP_MAX_OPTIONS = [4, 8, 16] as const

export const SettingsPage = memo(function SettingsPage({
  dark,
  onDark,
  uiPrefs,
  onUpdateUiPrefs,
  museStatus,
  hostId,
  syncRole,
  version,
  isLocal,
  release,
  releaseChecking,
  releaseBusy,
  onCheckRelease,
  onInstallRelease,
  onOpenSources,
  onOpenStorage,
  onBoardRefresh,
}: SettingsPageProps) {
  const { lang, setLang, t } = useI18n()

  const packs: ReadonlyArray<{ id: UiAssetPack; title: string; desc: string }> = [
    { id: 'braun', title: t.settings.packBraun, desc: t.settings.packBraunDesc },
    { id: 'te', title: t.settings.packTe, desc: t.settings.packTeDesc },
    { id: 'vector', title: t.settings.packVector, desc: t.settings.packVectorDesc },
  ]

  const languages: ReadonlyArray<{ id: Locale; title: string; desc: string }> = [
    { id: 'zh', title: t.settings.zhLabel, desc: t.settings.zhDesc },
    { id: 'en', title: t.settings.enLabel, desc: t.settings.enDesc },
  ]

  return (
    <div className="ind-subpage">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-20 font-semibold tracking-tight">{t.settings.title}</h1>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* 1. Safety Line & Apple Swap Overload Policy */}
        <section className="ind-panel flex flex-col gap-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-14 font-semibold">{t.settings.safetyTitle}</h2>
            <span className="ind-badge" data-tone="sig">{t.overview.redlineBadge(uiPrefs.safety_line_pct)}</span>
          </div>

          <div>
            <div className="ind-mono text-11.5 text-muted-foreground">{t.settings.safetyMetric}</div>
            <div className="mt-2.5 flex items-center gap-3">
              <input
                type="range"
                min={60}
                max={95}
                step={5}
                value={uiPrefs.safety_line_pct}
                aria-label={t.settings.safetyMetric}
                onChange={e => onUpdateUiPrefs({ safety_line_pct: Number(e.target.value) })}
                className="flex-1 accent-[var(--ind-sig)]"
              />
              <strong className="ind-mono min-w-[42px] text-right text-13">{uiPrefs.safety_line_pct}%</strong>
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 border-t pt-3">
            <div className="min-w-0">
              <div className="text-13 font-medium">{t.settings.appleSwapTitle}</div>
              <div className="mt-0.5 text-11.5 text-muted-foreground">{t.settings.appleSwapDesc}</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={uiPrefs.allow_apple_swap}
              className={`ind-btn min-w-[56px] ${uiPrefs.allow_apple_swap ? 'ind-btn-sig' : ''}`}
              onClick={() => onUpdateUiPrefs({ allow_apple_swap: !uiPrefs.allow_apple_swap })}
            >
              {uiPrefs.allow_apple_swap ? t.settings.on : t.settings.off}
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
            <div className="text-13 font-medium">{t.settings.appleSwapMax}</div>
            <div className="ind-filters">
              {SWAP_MAX_OPTIONS.map(gb => (
                <button
                  key={gb}
                  type="button"
                  className="ind-chip"
                  disabled={!uiPrefs.allow_apple_swap}
                  aria-pressed={uiPrefs.apple_swap_max_gb === gb}
                  onClick={() => onUpdateUiPrefs({ apple_swap_max_gb: gb })}
                >
                  {gb} GB
                </button>
              ))}
            </div>
          </div>
        </section>

        {/* 2. Industrial Asset Pack & Materiality */}
        <section className="ind-panel flex flex-col gap-3.5">
          <h2 className="text-14 font-semibold">{t.settings.packTitle}</h2>
          <div className="flex flex-col gap-2" role="radiogroup" aria-label={t.settings.packTitle}>
            {packs.map(pack => {
              const active = uiPrefs.asset_pack === pack.id
              return (
                <button
                  key={pack.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => onUpdateUiPrefs({ asset_pack: pack.id })}
                  className={`flex items-start justify-between gap-3 rounded border p-3 text-left transition-colors ${
                    active ? 'border-[var(--ind-sig)] bg-[var(--ind-sig-bg)]' : 'bg-background hover:bg-secondary/50'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-13 font-medium">{pack.title}</div>
                    <div className="mt-0.5 text-11.5 text-muted-foreground">{pack.desc}</div>
                  </div>
                  {active && <Check size={15} className="mt-0.5 shrink-0 text-[var(--ind-sig)]" />}
                </button>
              )
            })}
          </div>
        </section>

        {/* 3. Theme & Language */}
        <section className="ind-panel flex flex-col gap-4">
          <h2 className="text-14 font-semibold">{t.settings.appearanceTitle}</h2>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup" aria-label={t.settings.appearanceTitle}>
            {([
              { isDark: true, title: t.settings.darkLabel, desc: t.settings.darkDesc, Icon: Moon },
              { isDark: false, title: t.settings.lightLabel, desc: t.settings.lightDesc, Icon: Sun },
            ] as const).map(({ isDark, title, desc, Icon }) => {
              const active = dark === isDark
              return (
                <button
                  key={String(isDark)}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => onDark(isDark)}
                  className={`flex items-start justify-between gap-2 rounded border p-3 text-left ${
                    active ? 'border-[var(--ind-sig)] bg-[var(--ind-sig-bg)]' : 'bg-background hover:bg-secondary/50'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-13 font-medium">
                      <Icon size={14} className="text-[var(--ind-sig)]" />
                      <span>{title}</span>
                    </div>
                    <div className="mt-0.5 text-11 text-muted-foreground">{desc}</div>
                  </div>
                  {active && <Check size={14} className="shrink-0 text-[var(--ind-sig)]" />}
                </button>
              )
            })}
          </div>

          <div className="border-t pt-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-13 font-medium">
                <Globe size={14} className="text-[var(--ind-sig)]" />
                <span>{t.settings.langTitle}</span>
              </div>
              <span className="text-11 text-muted-foreground">{t.settings.langHint}</span>
            </div>
            <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label={t.settings.langTitle}>
              {languages.map(item => {
                const active = lang === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setLang(item.id)}
                    className={`flex items-center justify-between rounded border px-3 py-2 text-left text-12.5 font-medium ${
                      active ? 'border-[var(--ind-sig)] bg-[var(--ind-sig-bg)]' : 'bg-background hover:bg-secondary/50'
                    }`}
                  >
                    <span>{item.title}</span>
                    {active && <Check size={13} className="text-[var(--ind-sig)]" />}
                  </button>
                )
              })}
            </div>
          </div>
        </section>

        {/* 4. Sparkling Muse Bridge + Sources & Storage Audit */}
        <section className="ind-panel flex flex-col gap-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-14 font-semibold">{t.muse.bridgeTitle}</h2>
            <span className="ind-badge" data-tone={museStatus?.paused ? 'warn' : museStatus?.phase === 'active' ? 'sig' : museStatus?.available ? 'ok' : 'dim'}>
              {museStatus?.paused ? t.muse.phasePaused : museStatus?.phase === 'active' ? t.muse.phaseActive : museStatus?.available ? t.muse.phaseIdle : t.muse.phaseUnavailable}
            </span>
          </div>
          <div className="ind-mono flex flex-col gap-1 text-11.5 text-muted-foreground">
            <div>{t.muse.bridgeReadPath}</div>
            <div>{t.muse.bridgeFlagPath}</div>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t pt-3">
            <button type="button" className="ind-btn" onClick={onOpenSources}>
              <SlidersHorizontal size={13} />
              <span>{t.settings.sourcesTitle}</span>
            </button>
            <button type="button" className="ind-btn" onClick={onOpenStorage}>
              <HardDrive size={13} />
              <span>{t.settings.openStorage}</span>
            </button>
            {isLocal && release?.available && release.latest ? (
              <button type="button" className="ind-btn ind-btn-sig" onClick={onInstallRelease} disabled={releaseBusy}>
                <Download size={13} />
                <span>{releaseBusy ? t.version.upgrading : t.version.upgradeTo(release.latest)}</span>
              </button>
            ) : isLocal ? (
              <button type="button" className="ind-btn" onClick={onCheckRelease} disabled={releaseChecking}>
                <RefreshCw size={13} className={releaseChecking ? 'animate-spin' : ''} />
                <span>{releaseChecking ? t.version.checking : release?.code === 'restart' ? t.version.restartShort : t.version.checkNow}</span>
              </button>
            ) : null}
          </div>

          <div className="ind-mono mt-auto grid grid-cols-3 gap-2 border-t pt-3 text-11.5">
            <div className="rounded border bg-background px-2.5 py-1.5">
              <div className="text-10 text-muted-foreground">{t.settings.hostLabel}</div>
              <div className="truncate font-medium" title={hostId}>{hostId}</div>
            </div>
            <div className="rounded border bg-background px-2.5 py-1.5">
              <div className="text-10 text-muted-foreground">{t.settings.roleLabel}</div>
              <div className="font-medium">{syncRole}</div>
            </div>
            <div className="rounded border bg-background px-2.5 py-1.5">
              <div className="text-10 text-muted-foreground">{t.settings.versionLabel}</div>
              <div className="font-medium">{version ? `v${version}` : '—'}</div>
            </div>
          </div>
        </section>
      </div>

      {/* 5. Ledger Retention & Compaction */}
      <LedgerRetentionBar variant="card" />

      {/* 6. Merged Cross-Device Sync (former 5th top-level tab) */}
      <section className="ind-panel">
        <SyncDevicesPage onBoardRefresh={onBoardRefresh} embedded />
      </section>
    </div>
  )
})
