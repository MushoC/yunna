# Yunna Design System — Bone Post & Night Desk (Kintsugi Observatory)

## 1. Visual World & Mode

- **Surface Mode**: `Operate` (precision observability, zero-proxy multi-AI ledger, and cross-device compute routing).
- **Material World**: **Bone Post** (daylight warm mineral paper `#FAF9F5` / `hsl(67 50% 96.9%)`) and **Night Desk** (low-glare kiln charcoal `#1C1A17` / `hsl(36 9.8% 10%)`), joined by **Kintsugi Gold** (`hsl(35 66.7% 47.1%)` light / `hsl(36 75% 56.1%)` dark) marking active compute dispatch routes and cross-tool handoff relays.

## 2. Core Layout Decisions

1. **Concentric Star-Ring Fleet Stage (`R3-B`, `src/components/FleetPanel.tsx`)**:
   - **Center**: 2D Triangular Personal Device Mesh (apex Hub, bottom-left active laptop, bottom-right GPU workstation) showing bilateral sync, LAN compute trunk, and cross-tier SVG dispatch vectors.
   - **Left & Right Cloud Workbays**: Cloud GPU/Sandbox bays on the left (`Google Colab`, `Claude Cloud`) and Studio/Parallel bays on the right (`Google Flow`, `Codex Cloud`). Each bay displays an explicit live job slot or a dashed `0-burn` standby slot plus an inline 1-click `[+ 派活 ↗]` Agent Prompt / CLI dispatch guide.
   - **Ecosystem Shelf**: Full-width lower shelf preserving `Google Drive`, `Tripo`, `Nano Banana`, `GitHub` ports, egress domains, and `空间巡检` deep audit.
2. **3-Tier Semantic Zoom Project Flow (`R2-A`, `src/components/ProjectFlow.tsx`)**:
   - `Macro` (`宏观密度`): CHI'09 2-band folded Horizon density strips across 48 time bins.
   - `Mid` (`中观换乘`): Kintsugi transit capsules, cross-device golden relay arcs, and an idle-sleeping 2D damped shallow-water ripple canvas (`WaterCanvas.tsx`).
   - `Micro` (`极客步进`): Context token ridge curves, golden compaction cliffs, and sub-agent lanes.
3. **De-Boxed Attribution & Shape Grammar**:
   - **Circles (`border-radius: 50%`)** are strictly reserved for dynamic liveness (`CausalLamp`: `running`, `awaiting_owner`, `long_compute`, `interrupted`, `idle`) with Hayashibara $\varphi$-accrual ring hollowing (`phi >= 1.4`).
   - **Rectangles (`4px–6px` radius)** are used for static metadata (projects, models, hosts, `2B/2A` retention mode, `cache_bust` drop tags).
   - **No Nested Cards**: Inner session slices (`BoardPage.tsx`) and inner trace steps (`EventStreamPage.tsx`) use horizontal hairline dividers (`divide-y`) and fold group-invariant `vendor · model · host` labels into the parent header.

## 3. Typography & Ergonomics

- **Body**: System UI sans + `PingFang SC` / `Noto Sans SC` with `font-feature-settings: "tnum" on`.
- **Monospace**: Self-hosted `JetBrains Mono` (`400`, `500`) strictly for metrics, timestamps, token counts, costs, IDs, and CLI commands.
- **Ergonomics Floor**:
  - Every keyboard shortcut (`⌥Y` Teleport HUD, arrow navigation, `Escape` dismissal) guards `isComposing || keyCode === 229`.
  - Expand/collapse triggers (`[明细]`, `[+ 派活 ↗]`, `[立即瘦身]`) lock width and preserve screen anchor coordinates.
  - All interactive controls maintain visible `:focus-visible` rings (`2px solid hsl(var(--ring))`) and respect `prefers-reduced-motion: reduce`.
