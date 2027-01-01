# Changelog

All notable changes to Yunna are listed here.

## [0.3.0] - 2026-12-31

### What's New
- **Path-interned Zstd ledger & dual retention modes (`2B` / `2A`)**: Schema v5 packs step attributes and raw payloads with Node.js built-in Zstd + a deduplicated `source_files` dictionary while permanently preserving all token/spend rows, daily & session rollups, topic anchors, and sync watermarks. Switch between `2B` (`ledger_only`, default) and `2A` (`cold_archive`, exporting `>30d` non-billing step rows to monthly `.jsonl.zst` bundles searchable via Recall MCP).
- **Single-daemon Recall MCP socket proxy**: `yunna-recall-mcp` proxies JSON-RPC over the local daemon's `recall.sock` / Named Pipe so multiple MCP clients share one SQLite and fleet cache, falling back transparently to read-only direct access when offline.
- **Concentric Star-Ring Fleet (`R3-B`) & 3-Tier Project Flow (`R2-A`)**: 2D triangular personal device mesh flanked by cloud compute and studio workbays with explicit 0-burn standby slots and inline dispatch prompts/CLIs; 3-tier semantic zoom (`Horizon` density, `Transit` capsules with toggleable damped shallow-water ripples, and `Steps` context ridges/compaction cliffs); de-boxed master-detail attribution.
- **5-state causal liveness, Teleport HUD & live menu-bar presence**: Causal session lamps (`running`, `awaiting_owner`, `long_compute`, `interrupted`, `idle`) with $\varphi$-accrual hollowing, prompt cache-bust badges (`>40pp` drop), `⌥Y` / `⌘⇧Y` Teleport HUD with IME guards, named SSE heartbeats, sub-second event-driven Hub/Spoke delta sync, and live Tauri tray counts via `/api/v1/presence`.

## [0.2.2] - 2026-12-30

### Bug Fixes
- **Google Colab live occupancy**: Decoupled Colab occupancy probing from the 24-hour balance skip window and 10-minute slow cache. Idle checks now light-probe `colab sessions` on the fast fleet TTL using an isolated `--config` session state path (never modifying `~/.config/colab-cli/sessions.json`), while busy transitions, `stderr` auth diagnostics, and Bridge preflights verify live capacity without stale overwrites.
- **Occupied cloud UI & safety**: Fleet panel and Project Flow now highlight occupied Colab slots with an amber busy indicator, explicit occupied status and allowlisted accelerator label (e.g. `T4`, `L4`, `A100`, `V5E1`, `TPU`), refresh when the tab returns to visibility, and prevent stale ledger observations or unverified null capacity from dispatching jobs.

## [0.2.0] - 2026-12-29

First public open-source release under `AGPL-3.0-only`.

### What's New
- **Pi CLI collector**: Reads `~/.pi/agent/sessions` and `$PI_CODING_AGENT_DIR/sessions`, tracking model switches, compactions, nested tool calls, and net input cache hits under the API Paid ledger.
- **Session handoff packets**: Copy a compact, secret-redacted Markdown summary from Project Flow, Board topics, `GET /api/v1/sessions/:sessionId/handoff`, or `yunna_build_handoff` in Recall MCP to continue work in another tool or on another machine.
- **On-demand macOS storage audit**: Inspect APFS container usage and review cleanable caches, secondary worktrees, server-offload candidates, and Drive-archive candidates via a user-confirmed prompt (Yunna never deletes or uploads files on its own).
- **Multi-machine compute recommendations**: On-demand local, Tailscale peer, and opt-in cloud probing that ranks targets by expected turnaround time and outputs terminal-ready `dispatch_plan` steps.
- **macOS menu-bar desktop wrapper (Tauri v2)**: Lightweight tray status and native window with zero background polling when closed, plus light (`Bone Post`) and dark (`Night Desk`) themes.
- **Checksum-verified upgrades**: `yunna upgrade --check` and `--fleet` verify SHA-256 release tarballs and install with `--ignore-scripts`.
- **Settings page & bilingual UI**: Switch the web board between Simplified Chinese and English in Settings, with localized handoff and storage audit prompts.
- **CLI & open-source hygiene**: Added `yunna --version` / `-v`, `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, visual README, and `docs/reference.md`.

### Security, Privacy & Bug Fixes
- **Sync & Hub boundaries**: Changing a Spoke's Hub URL now clears the previous sync token instead of forwarding it to the new host; anonymous `/api/v1/health` responses on non-loopback interfaces return only `{ ok, service }`.
- **Egress & Recall redaction**: Recall MCP now folds home paths (`~`) and masks Tailnet hostnames on egress; `egress-redact` covers additional token formats (`npm_`, `glpat-`, `hf_`, `Cookie:`, AWS/DB secrets, nested JSON values), redacts summaries before truncation, and keeps OTLP `attrs_json` valid JSON.
- **Packaging & build hygiene**: Release tarballs exclude README preview screenshots (`docs/*.md` only), Tauri release builds no longer embed `CARGO_MANIFEST_DIR`, and `check:privacy` now scans all tracked text files (`.svg`, `.rs`, `.toml`, lockfiles) plus git commit emails without printing raw secret values.
- **Accounting & stability**: Deduplicated shared Antigravity steps across forked sessions, counted split Claude Code responses once across file cursors, serialized `cloud-quota-ledger.json` writes with cross-process locking, preserved `--auth=oauth2` in Colab relay prompts, and kept trend chart geometry consistent in CSS pixels.

## [0.1.0] - 2026-12-19

Initial local-first, read-only multi-AI observability board backed by Node.js >= 24 `node:sqlite` (`WAL` + `FTS5`).
- Built-in collectors for Claude Code/Desktop, Codex CLI/Desktop (including `.jsonl.zst`), Kimi CLI, Antigravity CLI/Desktop, OTLP HTTP/JSON (`POST /v1/traces`), and 5-format offline archive import.
- Tailscale Hub/Spoke vector-clock delta sync with zero cloud relays.
- Board, Live Event Stream (SSE + FTS5), Spend & Prompt Cache Analytics (separate API Paid vs. Subscription Equivalent ledgers), and read-only `yunna-recall-mcp`.
