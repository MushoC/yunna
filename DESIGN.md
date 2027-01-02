# Yunna Design System — Modern Apple Precision × Braun/TE Industrial

## 1. Visual World & Mode

- **Surface Mode**: `Operate` (local-first multi-machine hardware monitor, live AI agent runtime status, unified 8-pool resource radar, and minimal intervention controls).
- **Material World**: Clean 2026 macOS Sequoia / iStat-grade precision surfaces fused with Braun/Leica & Teenage Engineering industrial craft:
  - **Light · Studio Alabaster**: `#f5f5f7` canvas, `#ffffff` crisp elevated panels, `#ededf0` secondary surfaces, `rgba(0, 0, 0, 0.08)` hairlines, signal vermilion `#e04819`.
  - **Dark · Space Graphite**: `#0f1012` canvas, `#17181c` elevated panels, `#22242a` secondary surfaces, `rgba(255, 255, 255, 0.085)` hairlines, signal vermilion `#ff5e2b`.
- **Switchable Industrial Asset Packs (`Settings → 工业资产与材质风格`, persisted in `config.ui.asset_pack`)**:
  - `braun` (default): Matte anodized aluminum header micro-grain (`tex-braun-*.webp`, strictly confined to top bar, never behind numbers) + Braun circular dial emblem + Tripo HD matte device miniatures (~11 KB static WebP per active pack).
  - `te`: Tighter `5px` corners, subtle radial micro-dot header trim, TE CNC knob emblem + orange-accent Tripo HD miniatures.
  - `vector`: Zero texture bitmaps, pure SVG hardware silhouettes.

## 2. Core Layout & Information Architecture

1. **Slim 4-Tab Navigation + 1-Line Sparkling Muse Boundary Capsule (`src/App.tsx`)**:
   - Top bar houses brand dial, segmented 4-tab nav (`总览` / `事件流` / `花费与缓存` / `设置` — cross-device Sync merged into `设置`), compact two-ledger summary (`API` / `订阅折算` / `缓存`), `时间轴` & `算力建议` drawer triggers, `快速跳转 ⌥Y`, theme toggle, and version badge.
   - Directly beneath sits a single 38px `SPARKLING MUSE` status capsule (`GET /api/v1/muse/status`, `POST /api/v1/muse/open`, `POST /api/v1/muse/pause`). Creative showcase UI stays strictly external to Yunna.
2. **Overview Dual-Column Instrument Desk (`src/components/BoardPage.tsx`)**:
   - **Left Column (`三机状态` + `运行与任务`)**:
     - C-style vertical stacked calibrated meters per machine inside a 54×54 hardware showcase tile.
     - **Windows / GPU hosts** always render 3 rows: `显存` + `内存` + `磁盘`.
     - **macOS / Apple Silicon hosts** render `内存` + `磁盘` and automatically surface `Swap` when active or above the safety line; when `config.ui.allow_apple_swap` is enabled and within `apple_swap_max_gb` (`4 / 8 / 16 GB`), temporary burst tasks display amber `Swap 承接` instead of overload alerts.
     - Active tasks sort by urgency (`异常中断` > `等确认` > `执行中` > `长计算` > `已完成`), tagged directly by source Agent (`Claude / Codex / Antigravity / Kimi / Grok`) plus an explicit `Muse` pill only for Sparkling Muse runs.
   - **Right Column (`资源余额` — 8 Unified Pools)**:
     - 5 LLM subscriptions (`Codex / Claude / Kimi / Antigravity / Grok`) unified on remaining percentage (`余 XX%`) + 3 cloud/creative pools (`Google Colab CU`, `Google Flow Credits`, `Tripo Credits`).
3. **Modern Apple Bars & Secondary `<dialog>` Drawers**:
   - All meters use pill-rounded (`9999px`) translucent tracks with flat Apple-calibrated fills (`#30d158` / `#248a3d`, `#ff9f0a` / `#c97a00`, `#ff5e2b` / `#e04819`, `#ff453a` / `#d70015`) and a razor-thin dynamic safety-line needle at `var(--ind-safe)` (`60%–95%`, user-adjustable in Settings).
   - **Multi-Machine Swimlane Timeline (`src/components/SwimlaneDrawer.tsx`)**: Wide `980px` native `<dialog>` with `6h / 近 24h / 近 7 天` horizontal swimlanes per host; every pill displays `[Agent] 任务 Title`, and clicking any pill reveals its noise-folded `每一步在干什么` trail inline below.
   - **Compute Advice & Dispatch (`src/components/ComputeAdviceDrawer.tsx`)**: `720px` native `<dialog>` with 7 workload types, Pareto multi-segment `等待 / 同步 / 执行` bar, clickable candidate switching, 1-click AI Prompt & Direct CLI copy + preview, and excluded-node reasons.
   - **Noise-Folded Event Stream (`src/components/EventStreamPage.tsx`, `src/lib/event-noise.ts`)**: Defaults to `进展视图（降噪）`, collapsing consecutive internal thinking blocks, tool returns, and ULID placeholders into in-place anchored fold bars; 1-click toggle to `原始日志`.

## 3. Runtime Footprint & Ergonomics Floor

- **Zero Idle Resource Tax**:
  - **0% idle animation CPU**: Zero `<canvas>` loops (`WaterCanvas` removed), zero infinite CSS `@keyframes`, zero `backdrop-filter: blur()`.
  - **Static WebP Micro-Assets**: 12 pre-baked WebPs (~11 KB active pack), zero runtime 3D rendering.
  - **Bounded Rendering & I/O**: `content-visibility: auto` on event groups, 100 ms SSE frame batching (capped at newest 200), SQLite `total_changes()` + `data_version` 1-minute summary cache, and lazy on-demand drawer fetching.
  - **Zero New Backend Runtime Deps**: Pure Node.js ≥ 24 built-ins (`node:sqlite`, async `fs.promises`).
- **Ergonomics Floor**:
  - `⌥Y` / `⌘K` Quick Jump and dialog navigation guard `isComposing || keyCode === 229`.
  - Fixed-width circuit-breaker toggle (`min-width: 88px`) and in-place fold bars preserve screen anchor coordinates.
  - Every control maintains visible `:focus-visible` outlines (`2px solid var(--ind-sig)`), respects `prefers-reduced-motion: reduce`, and passes `ui-ergonomics-check` at `1440 / 760 / 480` with zero errors.
