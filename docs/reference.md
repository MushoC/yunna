# Yunna Operator Reference

Detailed configuration, API, and workflow documentation for Yunna's advanced capabilities. For quick start and core concepts, return to the [README](../README.md).

## Contents

- [Headless Hub & Spoke Sync (Tailscale)](#headless-hub--spoke-sync-tailscale)
- [Direct API Ingestion via OTLP](#direct-api-ingestion-via-otlp)
- [Read-Only Recall MCP & Session Handoffs](#read-only-recall-mcp--session-handoffs)
- [Fleet Compute Recommendations & Space Review](#fleet-compute-recommendations--space-review)
- [On-Demand Storage Audit on macOS](#on-demand-storage-audit-on-macos)
- [Opt-In Services, Studios & Archiving](#opt-in-services-studios--archiving)
- [Release Upgrades](#release-upgrades)
- [Optional Execution Bridge](#optional-execution-bridge)

---

## Headless Hub & Spoke Sync (Tailscale)

Pair an always-on headless **Hub** (macOS or Linux) with a portable **Spoke** laptop over your private Tailnet with zero cloud servers.

On the always-on Hub machine:

```bash
npm run start:hub
# or: node ./bin/yunna.mjs --headless --hub --port 18900
```

On the portable Spoke laptop, open **跨设备同步** (Sync) in the web board (the web UI is currently Simplified Chinese):

1. Select the **Spoke（随身笔记本）** role.
2. Pick the detected Tailscale Hub node (or paste its Tailnet HTTPS/HTTP URL) and enter the Hub sync token (`sync.token` in the Hub's `~/.yunna/config.json`).
3. Click **保存并立即握手同步** (Save & Sync) to run vector-clock delta sync over Tailscale.

---

## Direct API Ingestion via OTLP

No local API proxy or key gateway is required to track direct API spend and prompt cache hit rates. Point any OpenTelemetry GenAI-compatible SDK or client to Yunna's built-in OTLP HTTP/JSON endpoint:

```bash
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="http://127.0.0.1:18900/v1/traces"
```

Yunna automatically normalizes provider-specific token semantics (deducting `cached_tokens` from OpenAI / Gemini / DeepSeek inclusive `input_tokens`, while preserving Anthropic's native uncached `input_tokens`).

---

## Read-Only Recall MCP & Session Handoffs

### Recall MCP Server (`yunna-recall-mcp`)

Expose your local `~/.yunna/host.db` history to MCP-compatible AI clients. The server opens SQLite strictly read-only (without mutating WAL on idle DBs) and redacts API keys and secrets on egress via `server/lib/egress-redact.mjs`.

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

If you run Yunna with `--home <dir>`, pass the same directory via `"env": { "YUNNA_HOME": "<dir>" }` (or point `YUNNA_HOST_DB` at the database file).

### Subscription Quota

The Board pairs this host's account windows with the API-equivalent value of subscription calls recorded on all synced hosts. Weekly estimates use the provider's reset time minus seven days. Missing or expired weekly resets use the last seven days. Antigravity uses the Gemini weekly window. Unpriced calls are counted separately.

- `GET /api/v1/quota/subscriptions` reads the snapshot. Opening the Board adds `?trigger_refresh=1` to refresh missing or five-minute-old readings in the background. The `quota.updated` SSE control frame signals when to read again.
- `POST /api/v1/quota/subscriptions/refresh` refreshes all providers or one with a JSON body such as `{"provider":"claude"}`.
- `yunna_get_subscription_quota({})` and `yunna_get_subscription_quota({"provider":"claude"})` read SQLite only. Check each provider's `snapshot_age_ms`, `stale` and `expired` flags. A failed refresh preserves the last successful reading.

In watch mode, recent local subscription activity can trigger a check once per provider every five minutes. Each provider also gets a single check five seconds after its next reset. There is no periodic quota polling.

Yunna tries the local `agy` and `kimi` CLIs first. Kimi uses a temporary loopback-only server. For Codex, Claude and fallback checks, Yunna looks for `YUNNA_CODEXBAR_BIN`, then `<yunnaHome>/bin/codexbar/current/CodexBarCLI`, then `CodexBarCLI` or `codexbar` on `PATH`. CodexBar uses `<yunnaHome>/codexbar/config.json`. These external tools use their own logins and may maintain their own logs or caches. Yunna does not install them or edit source logs.

### Continue a Session on Another Device

Choose a task in Project Flow or a session in the selected Board topic, then use **复制接力包** to copy a bounded, secret-redacted Markdown handoff prompt for the next tool. If clipboard access is unavailable, select the text in the preview. The handoff uses indexed session data only, so a usage-only session may have no progress summary.

The same packet is exposed through:
- MCP tool: `yunna_build_handoff({"session_id":"pi:demo"})`
- HTTP API: `GET /api/v1/sessions/:sessionId/handoff`

Both accept `limit` (`1`–`12` recent entries, default `6`) and `max_chars` (`256`–`4000`, default `4000`). Recorded faults are historical clues to verify rather than proof that an issue remains open.

---

## Fleet Compute Recommendations & Space Review

The Board and `yunna_get_fleet_status({})` sample the local machine, macOS and Windows peers discovered through Tailscale, and enabled cloud services and studios on demand. Each process caches a snapshot for 30 seconds without background polling. A peer host has 3 seconds to accept the connection and 6 seconds to answer. An open Blender window counts as a render only while actively using GPU or CPU. SSH uses existing identities and trusted host keys (Windows via native OpenSSH on port 22).

### Host Overrides (`~/.yunna/fleet.json`)

Use `~/.yunna/fleet.json` (or `$YUNNA_HOME/fleet.json`) to map a Tailscale `host_name` to an SSH alias, label a device, or scope directory scans. Set `id` to the Yunna host ID used by its events.

```json
{
  "hosts": [
    { "id": "notebook", "local": true, "role": "macbook", "repos": ["~/Projects/demo"] },
    {
      "id": "render", "host_name": "render", "os": "windows", "ssh": "render-win",
      "cache_dirs": [
        { "kind": "bake", "path": "D:/scratch/bakes" },
        { "kind": "video", "path": "D:/scratch/previews" }
      ]
    }
  ]
}
```

By default Yunna inspects secondary worktrees directly under `~/Projects` and recognizable temporary render or headless browser directories. `repos` accepts main checkout paths; `cache_dirs` accepts `bake`, `video`, and `browser` directories. The Board copies a review prompt with measured sizes and paths; Yunna never removes files or submits jobs.

### Placement Scoring & Dispatch Plans

- `yunna_recommend_compute({"workload":"blender_3d","project_id":"demo"})` scores each local host, peer, cloud pool, and cloud sandbox by expected cost in seconds (wait time + wait uncertainty margin + project sync + estimated run time + workstation occupancy penalty) and picks the lowest score. Supported workloads: `blender_3d`, `cpu_build`, `code_review`, `video_encode`, `cuda_12g`, `cloud_gpu_24g_plus`, and `veo_video`. Optional overrides: `expected_run_s`, `min_ram_gb`, `min_vram_gb`, `min_disk_gb`. Macs reserve at least 35% of memory after placement.
- `dispatch_plan` turns the selected candidate into terminal-ready steps (`local`, `tailscale_ssh`, `cloud_bridge`, or `cloud_cli`, plus a `backup` route). Words in angle brackets are placeholders for the caller. Folders mirrored by a running Mutagen session are recognized per project, and `differs_from_local` / `not_mirrored` flag mismatches. Paid add-on reviews appear as `paid_option` and are never selected automatically.
- **Measured progress spans**: Emit OTLP spans named `fleet.progress` (`workload`, `pid`, fractional `progress`, optional `elapsed_s`, `ram_gb`, `vram_gb`, `host`) and `fleet.completed` (`pid`) so historical run durations replace default estimates.
- **Cloud quota ledger**: Local `cloud-quota-ledger.json` caches results from authenticated `colab usage`, `colab sessions`, and `gflow credits user` (default `safe_watermark`: 50 CCU / 300 credits; Colab `cold_start_s` default: 90s; Flow expires after 24h or on `billing_cycle_reset_day`).
- **Postflight checks**: After every external cloud job, call `yunna_get_fleet_status({"postflight":"colab"})` or `{"postflight":"flow"}` (always bypasses cache) and verify `postflight_confirmed`. Recommendations do not reserve cloud capacity.

---

## On-Demand Storage Audit on macOS

Open **空间巡检 → 深度体检**, choose an online Mac, and click **开始深度体检**. Opening the modal reads the latest in-memory snapshot; only manual triggers run local or SSH probes with a 30-second deadline (partial scans preserve available measurements; non-macOS hosts return `unsupported_os`).

The APFS capacity bar shows `total - available` across the shared container, with unattributed space grouped under **系统与其他**. Personal folders report top-level totals only; development and AI directories appear at 100 MiB or larger.

- **可清理**: Secondary worktrees, temporary directories, caches, and rebuildable dependencies (build directories qualify after 14 idle days based on the later of the last session and Git commit). Generated images, app data, and APFS snapshots are excluded.
- **卸到服务器**: Requires a clean Git checkout with no local-only commits or active session in the past 30 minutes. Missing Git status or detected Mutagen conflicts (checked on both local and peer Macs) block selection.
- **存到 Drive**: Reuses the opt-in archive policy below; originals stay in place.

Configure an optional warm destination in `~/.yunna/providers.json`:

```json
{
  "warm_archive": {
    "host": "<fleet_host_id>",
    "path": "<absolute_path>",
    "require_mount": true
  }
}
```

Selections must leave at least 15% of the target volume free after all transfers. **预览** and **复制处置 Prompt** generate a redacted review plan with copy checks, recovery steps, and explicit user confirmation; Yunna never runs the plan itself.

API endpoints:
- `GET /api/v1/fleet/storage-audit?host=<id>` (append `&refresh=1` to trigger a fresh scan)
- `POST /api/v1/fleet/storage-audit` with `{ "host", "observed_ms", "selected": [...] }` to generate a review prompt

---

## Opt-In Services, Studios & Archiving

Configure local hosts and tools in **采集源与节点**. Cloud and studio nodes start disabled. Optional `~/.yunna/providers.json` supports custom project roots, Drive remotes, archive allowlists/blocklists, egress domain badges, and trusted read-only probe commands:

```json
{
  "projects": ["~/Projects/demo"],
  "drive": { "remote": "drive" },
  "archive_allowlist": ["demo"],
  "archive_blocklist": ["private"],
  "egress_domains": { "demo": { "cloudflare": ["app.example.org"] } },
  "nodes": [
    { "id": "render_lab", "label": "Render Lab", "layer": "studio", "command": ["render-lab", "status", "--json"] }
  ]
}
```

- Custom nodes accept `cloud` or `studio` layers, run without a shell, and return a single JSON line (`status`, `online`, or numeric `balance`, `frozen`, `used`, `total`, `remaining`, `count`).
- Drive checks reuse an existing `rclone`, `gws`, or `gdrive` login (cached 45 minutes). Archive blocklists match literal path fragments and take priority; wildcards (`*`, `?`) disable archive selection. Blocked paths, worktrees, symlinks, credentials, private records, and session databases are always excluded. Yunna performs no upload.

---

## Release Upgrades

```bash
yunna upgrade --check          # inspect latest GitHub Release via gh
yunna upgrade                  # verify tarball + .sha256, install with --ignore-scripts
yunna upgrade --check --fleet  # check reachable SSH peers running Node.js >= 24
yunna upgrade --fleet          # push verified release bytes to peers and re-verify before install
```

Private releases require an authenticated `gh` CLI. A source checkout is left unchanged; restart Yunna after installing an updated package.

---

## Optional Execution Bridge (Experimental)

The Board and Recall MCP stay strictly read-only. Only the separate `yunna-agy-bridge` executable (`bin/yunna-agy-bridge.mjs`) can submit billable cloud jobs. This bridge is **optional and experimental**: direct mode expects external `colab` / `gflow` CLIs on `PATH`, and Antigravity relay mode requires an active local Antigravity session with the corresponding provider plugin enabled (otherwise tools fail safely with `CLI_MISSING` or `ANTIGRAVITY_OFFLINE`). Note that direct Flow calls enforce `--max-credits` via CLI flag, whereas relay mode forwards the budget cap as a guard instruction to the delegated session.

Add a `binding` field to `cloud-quota-ledger.json` (for example, `"binding": {"colab": {"auth": "adc"}, "flow": {"profile": "studio"}}`; changing accounts invalidates prior quota readings). Start `yunna-agy-bridge --stdio` or copy the client snippet from a cloud station card on the local board.

| Tool | Required Inputs | Safety Guard |
|---|---|---|
| `bridge_colab_run` | `script` (absolute path to trusted `.py`), optional `gpu` | Uses `colab run` with automatic shutdown (forbids `--keep`) and post-run zero-session verification |
| `bridge_flow_generate` | `prompt`, positive integer `max_credits` | Passes fixed profile and hard `--max-credits` cap to `gflow video generate` |
| `bridge_delegate_via_antigravity` | `provider`, plus `operation` (`scenes` / `characters` / `tools`) for Flow | Inherits `ANTIGRAVITY_LS_ADDRESS` & `ANTIGRAVITY_CSRF_TOKEN` from runtime env (never config files) and forwards hard caps as relay instructions |

Every submission performs quota preflight (unless the ledger is verified reusable), postflight balance check, zero-session burn verification, and emits a sanitized consumption span to local Yunna on `YUNNA_PORT` (default `18900`). Check `postflight_confirmed` and `otlp_written` before retrying any failed call.
