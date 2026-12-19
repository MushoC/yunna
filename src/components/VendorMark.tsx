import { formatToolLabel, routeColorVar } from '../lib/format'

export function VendorBadge({ sourceApp, compact = false }: { sourceApp: string; compact?: boolean }) {
  const color = routeColorVar(sourceApp)
  const label = formatToolLabel(sourceApp)
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-secondary/70 px-2 py-0.5 text-11 font-medium text-foreground">
      <span
        className="inline-block h-2 w-2 shrink-0 rounded-full"
        style={{ backgroundColor: color }}
        aria-hidden="true"
      />
      <span>{compact ? label.split(' ')[0] : label}</span>
    </span>
  )
}

export function LedgerPair({
  apiUsd,
  subUsd,
}: {
  apiUsd: number | null | undefined
  subUsd: number | null | undefined
}) {
  const fmt = (v: number | null | undefined) => {
    if (v === null || v === undefined || !Number.isFinite(v) || v === 0) return '—'
    if (v < 0.005) return '<$0.01'
    return `$${v.toFixed(2)}`
  }
  return (
    <div className="inline-flex items-center gap-3 font-mono text-12">
      <span className="inline-flex items-center gap-1 text-ledger-api" title="API 实付（实心账，真金白银）">
        <span className="inline-block h-2 w-2 rounded-sm bg-ledger-api" />
        <span>API {fmt(apiUsd)}</span>
      </span>
      <span className="inline-flex items-center gap-1 text-ledger-sub" title="订阅折算参考（空心账，非实付，绝不与 API 混加）">
        <span className="inline-block h-2 w-2 rounded-sm border border-ledger-sub bg-transparent" />
        <span>订阅折算 {fmt(subUsd)}</span>
      </span>
    </div>
  )
}
