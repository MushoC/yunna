# Changelog

All notable changes to Yunna are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- **Bridge**: Preserve `--auth=oauth2` inside the Colab relay guard prompt (`bin/yunna-agy-bridge.mjs`).
- **Fleet / Cloud Quota**: Serialize `cloud-quota-ledger.json` writes with a cross-process lockfile, merge only observed quota fields, and skip persistence for invalid bindings so stale parsers cannot wipe saved balances or `safe_watermark` settings.

### Documentation & Open-Source Governance
- Relicensed Yunna source code under `AGPL-3.0-only` prior to public open-source release (bundled `JetBrains Mono` font remains SIL OFL 1.1; see `NOTICE`).
- Added open-source transparency and community health files (`SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, GitHub Issue & PR templates).
- Rebuilt `README.md` with sanitized live product screenshots, light/dark architecture diagrams, and modular operator documentation (`docs/reference.md`).

## [0.2.0] - 2026-12-28

### Added
- **Pi CLI Collector**: Native observation of Pi session trees (`~/.pi/agent/sessions` and `$PI_CODING_AGENT_DIR/sessions`), including model changes, compactions, nested tool usage, and net input cache telemetry counted toward the API Paid ledger.
- **Session Handoff Prompts**: Copy bounded, secret-redacted Markdown handoff packets from Project Flow, Board topics, `GET /api/v1/sessions/:sessionId/handoff`, or `yunna_build_handoff` in Recall MCP.
- **On-Demand macOS Storage Audit**: APFS container usage bar, 3-bucket review (`可清理` / `卸到服务器` / `存到 Drive`) with Git cleanliness, Mutagen conflict detection, 15% target-volume reserve enforcement, and read-only prompt generation.
- **Fleet Compute Recommendations & Pareto Surplus Routing**: On-demand local/Tailscale/cloud status probing, expected-cost-in-seconds placement scoring, perishable subscription surplus dividend, and executable `dispatch_plan` steps.
- **Tauri v2 Desktop App & Bone-Porcelain Theme**: Native menu-bar desktop wrapper with zero background polling when hidden, plus light (`Bone Post`) and dark (`Night Desk`) themes.
- **Verified Release Upgrades**: `yunna upgrade --check` and `--fleet` with SHA-256 tarball verification and lifecycle scripts disabled.

### Fixed
- Deduplicate shared Antigravity steps across forked sessions and split Claude Code responses across file cursors.
- Keep trend chart geometry in CSS pixels with compact billion-token labels (`1.25B`).
- Identify peer-managed Mutagen conflicts during on-demand macOS storage audits.

## [0.1.0] - 2026-12-19

### Added
- Initial local-first, read-only multi-AI observability board backed by Node.js ≥ 24 `node:sqlite`.
- Built-in collectors for Claude Code/Desktop, Codex CLI/Desktop (including `.jsonl.zst`), Kimi CLI, Antigravity CLI/Desktop, OTLP HTTP/JSON (`POST /v1/traces`), and 5-format offline archive import.
- Tailscale Hub/Spoke vector-clock delta sync with zero cloud relays.
- Three core views: **Board** (topic overview, 24h waveform, Project Flow), **Event Stream** (SSE + SQLite FTS5 full-text search), and **Spend & Cache Analytics** (strictly separated API Paid vs. Subscription Equivalent ledgers and full-denominator prompt cache hit rate).
- Optional read-only Recall MCP server (`yunna-recall-mcp`) with egress secret redaction.
- 4-layer inverted pyramid verification gate (`npm run check`: privacy, AST guards, TypeScript, unit/integration tests, deterministic pipeline verifier, and Vite build).
