import { memo } from 'react'
import { Check, Globe, Moon, SlidersHorizontal, Sun } from 'lucide-react'
import { useI18n, type Locale } from '../lib/i18n'
import { GeekSwitch, WaterSwitch } from './ProjectFlow'
import { LedgerRetentionBar } from './LivenessControls'

interface SettingsPageProps {
  dark: boolean
  onDark: (dark: boolean) => void
  geek: boolean
  onGeek: (on: boolean) => void
  waterRipple: boolean
  onWaterRipple: (on: boolean) => void
  hostId: string
  syncRole: 'standalone' | 'hub' | 'spoke'
  version: string | null
  onOpenSources: () => void
}

export const SettingsPage = memo(function SettingsPage({
  dark,
  onDark,
  geek,
  onGeek,
  waterRipple,
  onWaterRipple,
  hostId,
  syncRole,
  version,
  onOpenSources,
}: SettingsPageProps) {
  const { lang, setLang, t } = useI18n()

  const languages: ReadonlyArray<{ id: Locale; title: string; desc: string }> = [
    { id: 'zh', title: t.settings.zhLabel, desc: t.settings.zhDesc },
    { id: 'en', title: t.settings.enLabel, desc: t.settings.enDesc },
  ]

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-20 font-semibold tracking-tight text-foreground">{t.settings.title}</h1>
      </div>

      {/* Language */}
      <section className="rounded-lg border border-border bg-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Globe className="h-4 w-4 text-primary" />
            <h2 className="text-14 font-semibold text-foreground">{t.settings.langTitle}</h2>
          </div>
          <span className="text-11 text-muted-foreground">{t.settings.langHint}</span>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2" role="radiogroup" aria-label={t.settings.langTitle}>
          {languages.map(item => {
            const active = lang === item.id
            return (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setLang(item.id)}
                className={`flex items-start justify-between rounded-lg border p-3.5 text-left transition-colors ${
                  active
                    ? 'border-primary bg-primary/10'
                    : 'border-border bg-background/60 hover:bg-secondary/60'
                }`}
              >
                <div className="min-w-0">
                  <div className="text-13 font-medium text-foreground">{item.title}</div>
                  <div className="mt-1 text-11 text-muted-foreground">{item.desc}</div>
                </div>
                {active && <Check className="mt-0.5 h-4 w-4 shrink-0 text-primary" />}
              </button>
            )
          })}
        </div>
      </section>

      {/* Appearance */}
      <section className="rounded-lg border border-border bg-card p-5 space-y-4">
        <h2 className="text-14 font-semibold text-foreground">{t.settings.appearanceTitle}</h2>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2" role="radiogroup" aria-label={t.settings.appearanceTitle}>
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
                className={`flex items-start justify-between rounded-lg border p-3.5 text-left transition-colors ${
                  active
                    ? 'border-primary bg-primary/10'
                    : 'border-border bg-background/60 hover:bg-secondary/60'
                }`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-13 font-medium text-foreground">
                    <Icon className="h-4 w-4 text-primary" />
                    <span>{title}</span>
                  </div>
                  <div className="mt-1 text-11 text-muted-foreground">{desc}</div>
                </div>
                {active && <Check className="mt-0.5 h-4 w-4 shrink-0 text-primary" />}
              </button>
            )
          })}
        </div>
      </section>

      {/* Flow View */}
      <section className="space-y-4 rounded-lg border border-border bg-card p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-14 font-semibold text-foreground">{t.settings.flowTitle}</h2>
            <p className="mt-1 text-12 text-muted-foreground">{t.settings.flowDesc}</p>
          </div>
          <GeekSwitch on={geek} onChange={onGeek} label={t.settings.geekLabel} />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3.5">
          <div className="min-w-0">
            <h3 className="text-13 font-medium text-foreground">{t.settings.waterTitle}</h3>
            <p className="mt-0.5 text-12 text-muted-foreground">{t.settings.waterDesc}</p>
          </div>
          <WaterSwitch on={waterRipple} onChange={onWaterRipple} label={t.settings.waterLabel} />
        </div>
      </section>

      {/* 2B / 2A Ledger Retention & Zstd Compaction */}
      <LedgerRetentionBar variant="card" />

      {/* Sources & Instance Info */}
      <section className="rounded-lg border border-border bg-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-14 font-semibold text-foreground">{t.settings.sourcesTitle}</h2>
            <p className="mt-1 text-12 text-muted-foreground">{t.settings.sourcesDesc}</p>
          </div>
          <button
            type="button"
            onClick={onOpenSources}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-12 font-medium text-foreground hover:bg-secondary"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>{t.settings.openSources}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 gap-2 border-t border-border pt-3.5 font-mono text-12 sm:grid-cols-3">
          <div className="flex items-center justify-between rounded-md bg-secondary/50 px-3 py-2">
            <span className="text-muted-foreground">{t.settings.hostLabel}</span>
            <span className="truncate text-foreground" title={hostId}>{hostId}</span>
          </div>
          <div className="flex items-center justify-between rounded-md bg-secondary/50 px-3 py-2">
            <span className="text-muted-foreground">{t.settings.roleLabel}</span>
            <span className="text-foreground">{syncRole}</span>
          </div>
          <div className="flex items-center justify-between rounded-md bg-secondary/50 px-3 py-2">
            <span className="text-muted-foreground">{t.settings.versionLabel}</span>
            <span className="text-foreground">{version ? `v${version}` : '—'}</span>
          </div>
        </div>
      </section>
    </div>
  )
})
