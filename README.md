<div align="center">
  <img src="src/assets/brand-icon.png" alt="Yunna Bone-Porcelain and Kintsugi emblem" width="76" />
  <h1>Yunna</h1>
  <p>
    <strong>Local-first, read-only multi-AI observability board</strong> — dual-ledger FinOps, prompt cache audit, and Tailscale sync.
  </p>
  <p>
    <a href="CHANGELOG.md"><img src="docs/assets/badge-release.svg" alt="Release v0.2.0" height="24" /></a>
    <a href="#quick-start"><img src="docs/assets/badge-node.svg" alt="Node.js 24 or later" height="24" /></a>
    <a href="package.json"><img src="docs/assets/badge-zero-deps.svg" alt="Zero runtime npm dependencies" height="24" /></a>
    <a href="LICENSE"><img src="docs/assets/badge-license.svg" alt="License AGPL-3.0" height="24" /></a>
  </p>
  <p>
    <a href="#screenshots">Screenshots</a> ·
    <a href="#architecture">Architecture</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#prompt-cache--dual-ledger-methodology">Methodology</a> ·
    <a href="docs/reference.md">Operator Reference</a>
  </p>
</div>

---

Yunna aggregates AI workflows running across desktop clients, CLI agents, direct OTLP traces, and your own machines (synced over **Tailscale**) into one local SQLite ledger (`~/.yunna/host.db`). It answers four questions without cloud relays, proxies, or API-key custody:

1. **Who is doing what** across every agent, worktree, and device.
2. **How work hands off** across tools and machines via redacted handoff packets.
3. **How much you actually spent**, with **API Paid** and **Subscription Equivalent** strictly separated.
4. **What your real prompt cache hit rate is**, normalized across Anthropic, OpenAI, Gemini, DeepSeek, and Kimi.

## Screenshots

> All screenshots below were captured from a live local Yunna `v0.2.0` instance populated exclusively with synthetic multi-device sample data (`studio-mac`, `home-hub`, `render-win` across fictional projects `atlas-analytics`, `kintsugi-web`, `helios-docs`). Images automatically adapt to your GitHub Light (**Bone Post**) or Dark (**Night Desk**) theme.

### Board — Fleet Routing, 24h Activity Waveform & Project Flow

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/preview-board-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/preview-board-light.png" />
  <img src="docs/assets/preview-board-light.png" alt="Yunna Board view showing dual-ledger header ($2.27 API Paid, $5.52 Subscription Equivalent), three-device fleet compute routing topology, 24-hour multi-tool waveform, and per-worktree Project Flow swimlanes" width="100%" />
</picture>

*Dual-ledger spend header, on-demand local/cloud compute routing (`MacBook`, `Mac mini`, `Windows`, `Google Colab`, `Google Flow`), 24h multi-tool waveform (`88.3%` cache hit, `$5.85` est. savings), and topic-grouped Project Flow with optional **极客深度视图**.*

<details open>
  <summary><strong>Spend &amp; Prompt Cache Analytics</strong> — Dual ledgers, 7-day trend, and per-model cache breakdown</summary>
  <br />
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/preview-analytics-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/preview-analytics-light.png" />
    <img src="docs/assets/preview-analytics-light.png" alt="Yunna Spend and Cache Analytics view separating API Paid ($2.27) and Subscription Equivalent ($5.52) with an 88.3% cache hit rate trend chart and per-model savings table" width="100%" />
  </picture>
  <p><em>Side-by-side API Paid vs. Subscription Equivalent cards, interactive 7/30/90-day hit-rate &amp; input-volume trend lines, and model/project/tool attribution tables with zero fabricated zeros.</em></p>
</details>

<details>
  <summary><strong>Live Event Stream &amp; Conversation Trace</strong> — Real-time SSE, FTS5 search, and turn-by-turn token audit</summary>
  <br />
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/preview-stream-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/preview-stream-light.png" />
    <img src="docs/assets/preview-stream-light.png" alt="Yunna Live Event Stream view showing conversation-grouped turn.user, tool.call, and turn.assistant steps with per-turn net input, cache read, cache write, output tokens, and cost" width="100%" />
  </picture>
  <p><em>Conversation-grouped trace explorer with device/tool/status filters, SQLite FTS5 full-text search, and step-level breakdown (<code>turn.user</code>, <code>tool.call</code>, <code>turn.assistant</code>).</em></p>
</details>

---

## Why Yunna

- **Zero lock-in, zero cloud relay**: Everything lives in `~/.yunna/host.db` powered by Node.js ≥ 24's built-in `node:sqlite` (`WAL` mode + `FTS5`) with **zero external runtime npm dependencies**.
- **Strictly read-only by default**: The board and Recall MCP never touch API keys, never mutate repositories, and never require `sudo` daemons.
- **Cross-device continuity without SaaS**: Pair an always-on headless **Hub** with a portable **Spoke** laptop over your own Tailscale tailnet using vector-clock delta sync.
- **Honest FinOps math**: Provider token conventions are normalized at ingest; missing cache telemetry or unverified prices render as `—` rather than misleading `0%` or `$0.00`.

> [!NOTE]
> **Explicit non-goals**: Yunna is *not* an AI chat client, multi-agent swarm runner, API proxy, or file preview IDE. Its board and Recall MCP stay strictly read-only; billable cloud submission exists only in a separate, opt-in `yunna-agy-bridge` binary with hard quota caps.

---

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-light.svg" />
  <img src="docs/assets/architecture-light.svg" alt="Yunna local-first architecture showing local collectors and OTLP feeding the loopback token normalizer, dual-ledger SQLite WAL store, Tailscale mesh sync, Web Board, Read-Only Recall MCP, and isolated opt-in execution bridge" width="100%" />
</picture>

```mermaid
flowchart LR
  subgraph Sources["1. Local & Direct Inputs"]
    CLI["Local Agent Logs<br/>Claude · Codex · Pi · Kimi · Antigravity"]
    OTLP["OTLP HTTP/JSON<br/>POST /v1/traces"]
    ARCH["5-Format Archives<br/>yunna --import"]
  end

  subgraph Core["2. Loopback Engine (Node.js ≥ 24)"]
    NORM["Token &amp; Cache Normalizer<br/>Net Uncached Input + Dual Ledger"]
    DB[("SQLite WAL + FTS5<br/>~/.yunna/host.db")]
    SYNC["Tailscale Hub ↔ Spoke<br/>Vector-Clock Delta Sync"]
  end

  subgraph Surfaces["3. Read-Only Surfaces &amp; Opt-In Bridge"]
    UI["Web Board &amp; Tauri v2 App<br/>SSE · Analytics · Fleet"]
    MCP["yunna-recall-mcp<br/>Egress Secret Redaction"]
    BRIDGE["yunna-agy-bridge (Opt-In)<br/>Quota-Capped Cloud Runs"]
  end

  CLI --> NORM
  OTLP --> NORM
  ARCH --> NORM
  NORM --> DB
  DB <--> SYNC
  DB --> UI
  DB --> MCP
  SYNC -. "postflight spans" .- BRIDGE
```

**Dataflow summary (text equivalent):**
1. **Ingest**: Read-only local log tailers, the built-in OTLP `POST /v1/traces` receiver, and the 5-format offline archive importer feed raw agent turns and tool calls into the local loopback server.
2. **Normalize & Store**: The normalizer converts inclusive vs. net token conventions to a single uncached-input baseline, separates **API Paid** from **Subscription Equivalent**, and appends immutable events to `~/.yunna/host.db` (`node:sqlite` + `FTS5`).
3. **Sync & Surface**: Optional Tailscale Hub ↔ Spoke delta sync merges multi-device timelines; the React Web Board (and optional macOS Tauri v2 wrapper) and read-only `yunna-recall-mcp` query the ledger through an egress secret-redaction boundary.

---

## Supported Collectors

All built-in collectors below are verified against real local session log schemas:

| Collector / Input | Default Source Path or Endpoint | Billing Ledger | Notes |
|---|---|---|---|
| **Claude Code / Desktop** | `~/.claude/projects` | Subscription / API | Tracks turns, sub-agents, compactions, cache read &amp; create |
| **Codex CLI / Desktop** | `~/.codex/sessions`, `~/.codex/archived_sessions` | Subscription / API | Supports plain `.jsonl` and `.jsonl.zst` archives |
| **Pi CLI** | `~/.pi/agent/sessions`, `$PI_CODING_AGENT_DIR/sessions` | API Paid | Reads model switches, compactions, nested tools, cache warming |
| **Kimi CLI** | `~/.kimi-code/sessions` | API Paid / Sub | Multi-turn session logs &amp; tool telemetry |
| **Antigravity CLI / Desktop** | `~/.gemini/antigravity-cli`, `~/.gemini/antigravity` | Subscription / API | Conversation traces and tool execution turns |
| **OTLP HTTP/JSON** | `POST /v1/traces` (`127.0.0.1:18900`) | API Paid | Zero-proxy ingestion for any OpenTelemetry GenAI SDK |
| **Offline Archive Import** | `yunna --import <archive>` | Auto-detected | 5-format archive importer with symlink &amp; ZIP budget guards |

Want to add Cursor, OpenCode, or an internal agent? Yunna ships a pluggable `CollectorPlugin` interface—see [`docs/writing-a-collector.md`](docs/writing-a-collector.md).

---

## Quick Start

### Prerequisites

- **Node.js ≥ 24.0.0** (uses built-in `node:sqlite`; zero runtime npm dependencies; no Rust toolchain required unless building the optional macOS `.app` bundle).

### Install with Your AI Agent (Copy-Paste Prompt)

Paste this prompt directly into **Claude Code**, **Codex**, **Antigravity**, or any terminal-capable coding agent to install and launch Yunna safely:

```text
Install and launch Yunna (https://github.com/MushoC/yunna) locally for me as a read-only observability board:

1. Check `node -v` first. Yunna requires Node.js >= 24 (built-in `node:sqlite`). If my Node version is older, stop and tell me how to upgrade before changing anything.
2. Clone `https://github.com/MushoC/yunna.git` into `~/yunna` (if that directory already exists, ask me before touching it).
3. Run `npm install && npm run build` inside `~/yunna`. Do not run with `sudo` and do not modify any of my other repositories or API keys.
4. Start Yunna with `npm start` (loopback only, default `http://127.0.0.1:18900`) and report the live local URL from the startup log.
5. After confirming the board is reachable, ask me whether I also want to register the optional read-only `yunna-recall-mcp` server or set up Tailscale Hub/Spoke sync (do not edit my MCP or Tailscale configs until I confirm).
```

### Run Manually from Source

```bash
git clone https://github.com/MushoC/yunna.git
cd yunna
npm install
npm run build
npm start
```

Yunna binds strictly to loopback (`http://127.0.0.1:18900`, automatically choosing the next free port if `18900` is occupied, or pin with `--port <n>`) and opens the web board in your browser.

> [!TIP]
> **Distribution note**: Yunna is distributed from source and via SHA-256 checksummed tarballs on [GitHub Releases](https://github.com/MushoC/yunna/releases) (not currently published to the public npm registry). The web board UI supports Simplified Chinese and English (switchable in Settings); CLI flags, HTTP routes, and MCP tool schemas are in English.

### Run as a Headless Hub (Optional)

On an always-on macOS or Linux home machine connected to your Tailnet:

```bash
npm run start:hub
# equivalent: node ./bin/yunna.mjs --headless --hub --port 18900
```

See [Headless Hub &amp; Spoke Sync](docs/reference.md#headless-hub--spoke-sync-tailscale) for the 3-step laptop pairing flow.

---

## Prompt Cache & Dual-Ledger Methodology

Honesty over vanity metrics:

- **Full-Denominator Cache Hit Rate**:

$$\text{Hit Rate} = \frac{\text{cache\_read}}{\text{uncached\_input} + \text{cache\_read} + \text{cache\_write}}$$

Every collector normalizes `tokens_in` to **net uncached input** before storage (deducting `cached_tokens` from OpenAI / Gemini / DeepSeek inclusive inputs while preserving Anthropic's native uncached counts). Only calls reporting cache telemetry enter the denominator; calls without cache fields are excluded rather than penalized as misses.

- **Estimated Net Cache Savings (`est`)**:

$$\text{Net Savings}_{\text{est}} = \text{cache\_read} \cdot (p_{\text{in}} - p_{\text{cache\_read}}) - \text{cache\_write} \cdot \max(0,\, p_{\text{cache\_write}} - p_{\text{in}})$$

When a provider charges a cache-write premium (such as Anthropic `cache_create`), Yunna deducts that write overhead and labels the resulting net figure as an estimate.

- **Strict Dual-Ledger Separation**: **API Paid** and **Subscription Equivalent** are always reported side by side and never summed into one blended total.
- **No Fabricated Zeros**: Missing cache fields or unverified model unit prices display `—` instead of fake `0%` or `$0.00`.

---

## Advanced Capabilities

Expand any topic below for a quick preview, or open the full [Operator Reference](docs/reference.md).

<details>
  <summary><strong>1. Direct API Telemetry via OTLP (No Proxy Required)</strong></summary>

  Point any OpenTelemetry GenAI-compatible SDK or agent directly to Yunna's local OTLP endpoint without routing API keys through a proxy:

  ```bash
  export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="http://127.0.0.1:18900/v1/traces"
  ```

  Full details: [Direct API Ingestion via OTLP](docs/reference.md#direct-api-ingestion-via-otlp).
</details>

<details>
  <summary><strong>2. Read-Only Recall MCP &amp; Cross-Device Session Handoffs</strong></summary>

  Query `~/.yunna/host.db` from any MCP-compatible AI client with automatic secret redaction and non-mutating SQLite reads:

  ```json
  {
    "mcpServers": {
      "yunna-recall": {
        "command": "node",
        "args": ["/path/to/yunna/bin/yunna-recall-mcp.mjs"]
      }
    }
  }
  ```

  Generate bounded Markdown handoff packets via the board's **复制接力包** button, `yunna_build_handoff`, or `GET /api/v1/sessions/:sessionId/handoff`.
  The Board shows [subscription quota](docs/reference.md#subscription-quota) for Codex, Claude, Kimi and Antigravity. Use `yunna_get_subscription_quota` to read the cached windows and weekly API-equivalent usage across synced hosts without launching a CLI.
  Full details: [Read-Only Recall MCP &amp; Session Handoffs](docs/reference.md#read-only-recall-mcp--session-handoffs).
</details>

<details>
  <summary><strong>3. Fleet Compute Routing &amp; On-Demand macOS Storage Audit</strong></summary>

  - **Fleet routing (`yunna_get_fleet_status` / `yunna_recommend_compute`)**: Samples local hardware, Tailscale macOS/Windows peers, and opt-in cloud pools on demand (30s cache, zero background polling) to score placement across `blender_3d`, `cpu_build`, `code_review`, `video_encode`, `cuda_12g`, `cloud_gpu_24g_plus`, and `veo_video`.
  - **Storage audit (`空间巡检 → 深度体检`)**: Read-only APFS container audit classifying safe caches, secondary worktrees, server-offload candidates, and Drive-archive candidates into a user-confirmed review prompt—Yunna never deletes files.

  Full details: [Fleet Compute Recommendations](docs/reference.md#fleet-compute-recommendations--space-review) · [macOS Storage Audit](docs/reference.md#on-demand-storage-audit-on-macos).
</details>

<details>
  <summary><strong>4. Opt-In Execution Bridge &amp; Checksum-Verified Fleet Upgrades</strong></summary>

  - **Isolated execution bridge (`bin/yunna-agy-bridge.mjs`)**: Keeps the board and Recall MCP strictly read-only while offering quota-preflighted, postflight-verified `bridge_colab_run`, `bridge_flow_generate`, and `bridge_delegate_via_antigravity` tools.
  - **Release upgrades**: `yunna upgrade --check` and `yunna upgrade --fleet` verify GitHub Release tarballs against `.sha256` checksums and install with `--ignore-scripts`.

  Full details: [Optional Execution Bridge](docs/reference.md#optional-execution-bridge) · [Release Upgrades](docs/reference.md#release-upgrades).
</details>

---

## Development & Verification

Yunna ships a deterministic 4-layer verification gate that runs entirely offline:

```bash
npm run check           # Full gate: privacy + AST guards + typecheck + tests + 31-route pipeline verifier (34 contracts) + Vite build
npm run check:privacy   # Public-repo sanitization scan (zero personal paths, emails, tokens, or Tailnet domains)
npm run check:guards    # Static AST & boundary contract checks
npm test                # Backend unit, sync, security & edge-case tests (node:test)
npm run build           # Strict TypeScript check + Vite production bundle
npm run app:macos       # Optional: assemble local Tauri v2 macOS .app bundle (requires Rust/Cargo)
```

---

## Contributing & Security

- **Contributing & Collector Plugins**: See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/writing-a-collector.md](docs/writing-a-collector.md).
- **Security Policy & Vulnerability Reporting**: See [SECURITY.md](SECURITY.md) for loopback/Tailnet boundaries, egress secret redaction, and private reporting.
- **Code of Conduct**: See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- **Release History**: See [CHANGELOG.md](CHANGELOG.md).

## License

Copyright © 2026 MushoC. Licensed under the **GNU Affero General Public License v3.0 (`AGPL-3.0-only`)** — see [LICENSE](LICENSE).

In plain terms, you are free to run, study, modify, and self-host Yunna for personal or internal use. If you distribute modified versions or run a modified version as a network service for others, you must make the corresponding source code available under AGPL-3.0. Bundled `JetBrains Mono` font files are licensed under SIL OFL 1.1 and upstream pricing tables under MIT; see [NOTICE](NOTICE) for full third-party attributions.
