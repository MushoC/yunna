import { formatTokens, formatToolLabel, formatUsd, routeColorVar, singleLine } from '../lib/format'

export function VendorBadge({ sourceApp, compact = false }: { sourceApp: string; compact?: boolean }) {
  const color = routeColorVar(sourceApp)
  const label = singleLine(formatToolLabel(sourceApp), 48)
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border bg-secondary/70 px-2 py-0.5 text-11 font-medium text-foreground">
      <span
        className="inline-block h-2 w-2 shrink-0 rounded-full"
        style={{ backgroundColor: color }}
        aria-hidden="true"
      />
      <span className="truncate">{compact ? label.split(' ')[0] : label}</span>
    </span>
  )
}

export function LedgerPair({
  apiUsd, subUsd, tokens,
}: {
  apiUsd: number | null | undefined
  subUsd: number | null | undefined
  tokens?: number
}) {
  const short = (n: number | null | undefined) => n && n >= 10000
    ? `$${(n / 1000).toFixed(1)}K` : formatUsd(n)
  return (
    <span className="board-ledger" data-ledger="">
      <span className="text-ledger-api" title={`API 实付 ${formatUsd(apiUsd)}`}>
        <i className="bg-ledger-api" />API <b>{short(apiUsd)}</b>
      </span>
      <span className="text-ledger-sub" title={`订阅折算 ${formatUsd(subUsd)}`}>
        <i className="border border-ledger-sub" />订阅折算 <b>{short(subUsd)}</b>
      </span>
      {tokens !== undefined && <span title={tokens.toLocaleString()}><b>{formatTokens(tokens)}</b> Token</span>}
    </span>
  )
}
