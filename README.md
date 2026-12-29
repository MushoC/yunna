# Yunna

**Local-first, read-only multi-AI observability board.**

Yunna aggregates AI workflows running across multiple desktop clients, CLI agents, and your own devices (synced over **Tailscale**) into one local SQLite ledger—showing **who is doing what**, **how work hands off across tools and machines**, **how much you spent** (API paid vs. subscription equivalent, strictly separated), and **your real prompt cache hit rate**.

- **Zero lock-in, zero cloud relay**: Everything stays in your local `~/.yunna/host.db` (Node.js ≥ 24 built-in `node:sqlite`).
- **Strictly read-only by default**: Never touches your API keys, never edits your repositories, never requires `sudo` daemons or a Rust toolchain.
- **10-second local start**: Pure Node.js backend with zero external runtime npm dependencies.

---

## What Yunna Does (and Explicitly Does Not Do)

**Core focus:**
1. **Zero-config local agent discovery**: Scans local log directories on startup and lets you check which tools to observe.
2. **Cross-device continuity over Tailscale**: Pair an always-on headless **Hub** (e.g., home Mac/Linux box) with a portable **Spoke** laptop in 3 steps to merge same-workspace / same-topic timelines with zero cloud servers.
3. **Three core views + optional read-only MCP**:
   - **Board**: Cross-agent, cross-device topic overview, 24h activity waveform, manual topic merge/unmerge, and a project flow: one lane per device and cloud, one row per worktree, one capsule per task. A switch (**极客深度视图**, off by default) adds the climb of the context, its compactions and the loops of sub-agents.
   - **Event Stream**: Real-time SSE + historical trace timeline with device/tool/status filters and SQLite FTS5 full-text search.
   - **Spend & Cache Analytics**: Strictly separated **API Paid** vs. **Subscription Equivalent** ledgers, plus full-denominator **Prompt Cache Hit Rate** and estimated net savings.
   - **Optional Read-only Recall MCP (`yunna-recall-mcp`)**: Lets external AI clients query your local event history (secrets redacted on egress).

**Explicit non-goals**: Yunna is *not* an all-in-one AI chat client, multi-agent swarm runner, sandboxed task dispatcher, or file preview IDE.

---

## Supported Collectors & Honest Scope Note

Built-in out of the box (verified against real local session logs):
- **Claude Code / Desktop** (`~/.claude/projects`)
- **Codex CLI / Desktop** (`~/.codex/sessions`, `~/.codex/archived_sessions`, including `.jsonl.zst`)
- **Pi CLI** (`~/.pi/agent/sessions` and `$PI_CODING_AGENT_DIR/sessions`). Reads model changes, compactions, nested tool usage and cache warming. Pi reports net input directly. Calls count toward API Paid.
- **Kimi CLI** (`~/.kimi-code/sessions`)
- **Antigravity CLI / Desktop** (`~/.gemini/antigravity-cli`, `~/.gemini/antigravity`)
- **OTLP HTTP/JSON** (`POST /v1/traces` — zero-proxy ingestion for any OpenTelemetry GenAI SDK/framework)
- **5-format offline archive import** (`yunna --import <archive>`)

> **How can I add Cursor or OpenCode?**
> Yunna is MIT-licensed and ships a clean pluggable `CollectorPlugin` interface ([docs/writing-a-collector.md](docs/writing-a-collector.md))—feel free to open a PR, customize it, or fork it into whatever fits your own stack.

---

## Quick Start (10 Seconds)

Requires **Node.js ≥ 24** (uses built-in `node:sqlite`, zero runtime npm dependencies).

```bash
npx yunna
```

Or run from source:

```bash
git clone https://github.com/MushoC/yunna.git
cd yunna
npm install
npm run build
npm start
```

Yunna starts on `http://127.0.0.1:18900` (or the next free port if 18900 is busy — see the startup log, or pin it with `--port`) and opens the web board automatically.

### Headless Hub Mode (for Tailscale Cross-Device Sync)

On your always-on home machine (macOS or Linux):

```bash
npm run start:hub
# or: node ./bin/yunna.mjs --headless --hub --port 18900
```

Then open **跨设备同步** (Sync) on your laptop (the web UI is currently Simplified Chinese):
1. Select the **Spoke（随身笔记本）** role.
2. Click your detected Tailscale Hub node (or paste its Tailnet HTTPS / HTTP URL) and enter the Hub sync token (stored as `sync.token` in the Hub's `~/.yunna/config.json`).
3. Click **保存并立即握手同步** (Save & Sync) to perform vector-clock delta sync over your private Tailnet.

---

## Direct API Ingestion (Without a Proxy)

You do **not** need a local API proxy or key gateway to track direct API spend and prompt cache hit rates. Point any OpenTelemetry GenAI-compatible client to Yunna's built-in OTLP HTTP/JSON endpoint:

```bash
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="http://127.0.0.1:18900/v1/traces"
```

Yunna automatically normalizes provider-specific token semantics (for example, deducting `cached_tokens` from OpenAI / Gemini / DeepSeek inclusive `input_tokens`, while preserving Anthropic's native uncached `input_tokens`).

---

## Prompt Cache Hit Rate & Cost Methodology

Honesty over vanity metrics:

- **Full-denominator Cache Hit Rate**:
  $$\text{Hit Rate} = \frac{\text{cache\_read}}{\text{uncached\_input} + \text{cache\_read} + \text{cache\_write}}$$
  Every collector normalizes `tokens_in` to net uncached input before storage, making Anthropic, OpenAI, Gemini, DeepSeek, and Kimi directly comparable on one scale. Only calls that report cache fields enter the denominator (the same scope as the API's `formula` field); calls without cache telemetry are excluded rather than counted as misses.
- **Estimated Net Cache Savings (`est`)**:
  - Gross read savings = $\text{cache\_read} \times (\text{price}_{\text{input}} - \text{price}_{\text{cache\_read}})$.
  - When a model incurs cache write overhead (e.g., Anthropic `cache_create`), Yunna subtracts the write premium $\text{cache\_write} \times (\text{price}_{\text{cache\_create}} - \text{price}_{\text{input}})$ and labels it clearly as `est`.
- **No fabricated zeros**: If a tool doesn't report cache fields or a model lacks verified unit prices, Yunna displays `—` instead of `0%` or `$0.00`.
- **Two strictly separated ledgers**: **API Paid** and **Subscription Equivalent** are always displayed side by side and never summed together.

---

## Optional Read-Only Recall MCP

Expose your local `~/.yunna/host.db` history to MCP-compatible AI clients (strictly read-only, opens SQLite without mutating WAL on idle DBs, redacts API keys and secrets on egress):

```json
{
  "mcpServers": {
    "yunna-recall": {
      "command": "npx",
      "args": ["-y", "-p", "yunna", "yunna-recall-mcp"]
    }
  }
}
```

If you run Yunna with `--home <dir>`, give the MCP server the same location via `"env": { "YUNNA_HOME": "<dir>" }` (or point `YUNNA_HOST_DB` at the database file).

### Continue a session on another device

Choose a task in Project Flow or a session in the selected Board topic, then use **复制接力包**. Paste the redacted Markdown into the next tool. If clipboard access is unavailable, select the text in the preview. The handoff uses only indexed session data, so a usage-only session may have no progress summary.

The same packet is available through `yunna_build_handoff({"session_id":"pi:demo"})` or `GET /api/v1/sessions/:sessionId/handoff`. Both accept `limit` (1–12 recent entries, default 6) and `max_chars` (256–4000 characters for the prompt, default 4000). Recorded faults are historical clues to check, not proof that a problem is still open.

### Compute recommendations and space review

The Board and `yunna_get_fleet_status({})` sample the local machine, macOS and Windows peers discovered through Tailscale, and enabled cloud services and studios on demand. Each process caches a snapshot for 30 seconds without polling. A host has three seconds to accept the connection and six to answer. An open Blender window counts as a render only while it uses the GPU or the CPU. SSH uses existing identities and trusted host keys. Windows uses native OpenSSH on port 22.

Use `~/.yunna/fleet.json` (or `$YUNNA_HOME/fleet.json`) to map a Tailscale `host_name` to an SSH alias, name a device, or narrow the scan. Set `id` to the Yunna host ID used by its events. For example, two host overrides can share this file.

```json
{
  "hosts": [
    { "id": "notebook", "local": true, "role": "macbook", "repos": ["~/Projects/demo"] },
    {
      "id": "render", "host_name": "render", "os": "windows", "ssh": "render-win",
      "cache_dirs": [{ "kind": "bake", "path": "D:/scratch/bakes" }, { "kind": "video", "path": "D:/scratch/previews" }]
    }
  ]
}
```

By default Yunna checks secondary worktrees of repositories directly under `~/Projects` and recognizable temporary render and headless browser directories. `repos` accepts main checkout paths. `cache_dirs` accepts `bake`, `video` and `browser` directories. The Board copies a review prompt with paths and measured sizes. Yunna never removes files or submits jobs.

- `yunna_recommend_compute({"workload":"blender_3d","project_id":"demo"})` estimates what the job costs on each machine, cloud pool and cloud sandbox, in seconds, and picks the lowest. The cost is the wait, a margin for the error of that wait, syncing the project, the run itself, and a penalty for occupying the machine you work on (the MacBook if there is one, otherwise the local machine). It is a score and not a duration. A busy machine takes part with the time until it frees enough memory, up to 30 minutes. Each candidate lists these parts and a `score_reason`. Defaults are estimates, and finished jobs you report replace the default run time. Other workloads are `cpu_build`, `code_review`, `video_encode`, `cuda_12g`, `cloud_gpu_24g_plus` and `veo_video`. Optional `expected_run_s` says how long the job would take on this machine, because a long job is worth waiting for a strong one. `min_ram_gb`, `min_vram_gb` and `min_disk_gb` override the defaults. Macs reserve at least 35% of memory after placement.
- `dispatch_plan` turns the choice into steps for an agent with its own terminal: `local`, `tailscale_ssh` (alias, folder and worktree check), `cloud_bridge` (preflight, run, postflight) or `cloud_cli`, plus a `backup` route. Words in angle brackets are for the caller to fill in. Commands travel through stdin, so quotes and several lines are fine. Yunna only prints the plan. Folders mirrored by a running Mutagen session are recognized per project, and `differs_from_local` and `not_mirrored` name what is not the same there. In a worktree pass the name of its own folder as `project_id`. A review billed on top of a plan is listed as `paid_option` and never chosen.
- For measured progress, send existing OTLP trace spans named `fleet.progress` with `workload`, `pid`, fractional `progress` and optional `elapsed_s`, `ram_gb` and `vram_gb`. Add `host` when the job runs on another machine than the Yunna that receives the span. Without `pid` the span belongs to the only running process of that workload. A `fleet.completed` with a `pid` ends that job only, and its duration on the same host supplies a historical mean. Unknown release times stay `null`.
- The local `cloud-quota-ledger.json` under the Yunna home caches results from authenticated `colab usage`, `colab sessions` and `gflow credits user`. Default `safe_watermark` values are 50 CCU and 300 credits. Colab's `cold_start_s` defaults to a 90-second estimate. A cached Colab balance requires zero sessions and zero burn. Flow expires after 24 hours or at its `billing_cycle_reset_day`.
- Use `yunna_get_fleet_status({"refresh":true})` to recheck the enabled pools. **After every external cloud job**, call `yunna_get_fleet_status({"postflight":"colab"})` or use `"flow"`. The named check always bypasses the cache. Verify `postflight_confirmed` before relying on the result. No cloud capacity is reserved by a recommendation.

### On-demand storage audit on macOS

Open **空间巡检 → 深度体检**, choose an online Mac and press **开始深度体检**. Opening the dialog reads the last in-memory snapshot for that device. Only a manual scan runs the local or SSH probes, independently of fleet refreshes, with a 30-second deadline. Partial scans keep available measurements. Other operating systems return `unsupported_os`.

The capacity bar uses total space minus available space across the shared APFS container. **系统与其他** includes unattributed space. Snapshot counts are advisory. Personal folders contribute top-level totals only. Development and AI directories appear at 100 MiB or larger. The scan covers `~/Projects`, `~/LocalProjects` when present, extra `project_roots` (parent directories) and `repos` (main checkouts) on the selected `fleet.json` host, plus local `providers.json` projects.

- **可清理** lists secondary worktrees, temporary directories, caches and rebuildable dependencies. Build directories qualify after 14 idle days based on the later of the last session and Git commit. Generated images, app data and APFS snapshots stay out of the cleanup list.
- **卸到服务器** requires a clean checkout with no local-only commits or active session in the last 30 minutes. A missing Git result or a known Mutagen conflict blocks selection. The audit checks running Mutagen sessions locally and on the selected Mac. A local audit also checks Mac peers with explicit SSH aliases in `fleet.json` for sessions managed there. Git comparisons use existing local refs. Check all peers and remotes again before moving anything.
- **存到 Drive** uses the existing opt-in policy below. Only the listed files count toward the archive size. Originals stay in place, so this size is separate from estimated space savings.

Configure the warm destination only in the local `~/.yunna/providers.json` file. Replace both placeholders with a known fleet ID and an existing absolute directory on that Mac.

```json
{
  "warm_archive": {
    "host": "<fleet_host_id>",
    "path": "<absolute_path>",
    "require_mount": true
  }
}
```

`require_mount` is optional. Set it to `true` for an independent mount. Under `/Volumes/` the external mount must be verified even if the flag is omitted or false. Selections must leave at least 15% of the target volume free after all transfers. **预览** and **复制处置 Prompt** prepare a redacted review plan with JSON data, copy checks, recovery steps and explicit user confirmation. Yunna never runs the plan.

`GET /api/v1/fleet/storage-audit?host=<id>` reads the cached snapshot. Add `&refresh=1` for a new scan. To prepare a prompt, POST a JSON object to the same path with `host`, `observed_ms` and `selected`, an array of item IDs from the latest snapshot. Paths come from the server.

### Opt-in services, studios and archiving

Select local hosts and their tools in **采集源与节点**. Discovery checks configuration key names, local directories and executable presence. Cloud and studio nodes start off. The Claude and Codex worktree switches include `~/.claude/worktrees` and `~/.codex/worktrees` in the device inventory. The Codex image switch counts files in `~/.codex/generated_images`.

Pass `project_id` with `cpu_build` or `code_review`. A host CLI with cloud support becomes a candidate if the main project has a remote origin and no unverified local assets of 100 MiB or more. The detail panel shows the host's sessions and observed limits. Unknown usage windows remain unknown. Project port and domain badges come from origin URLs, Wrangler routes, CNAME and optional local mappings. They do not test network availability.

Optional local configuration in `~/.yunna/providers.json` can add project roots, Drive settings, archive policy, domains and read-only probes.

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

Custom nodes accept `cloud` or `studio`. Enable them in settings or set `enabled` to `true` in the file. Saved UI choices take precedence. Only local configuration can supply trusted read-only commands. They run without a shell and return a single JSON line with `status`, `online` or numeric `balance`, `frozen`, `used`, `total`, `remaining` or `count`. A UI-created node can use a command defined under the same ID.

Drive uses an existing rclone remote, gws or gdrive login. Set `drive.client_id` for a personal OAuth client. Checks, including rate limits, are cached for 45 minutes. Only explicitly allowed main projects under the home directory are eligible for a local `/Project-Archive/` prompt. The blocklist matches literal path fragments and takes priority. An unsupported wildcard (`*` or `?`) disables archive selection. Blocked paths, worktrees, links, credential files, private records and session databases are excluded. Review the file list before approving a copy in another agent. Yunna performs no upload.

### Release upgrades

`yunna upgrade --check` inspects the package's upstream GitHub Release via `gh` independently of project ports. Private releases require a signed-in CLI. The version dot opens a local-only update action. `yunna upgrade` checks the matching tarball and `.sha256` before a global npm installation with lifecycle scripts disabled. Restart Yunna to run the installed version. A source checkout is unchanged.

`yunna upgrade --check --fleet` lists reachable SSH targets with Node.js 24 or later. `yunna upgrade --fleet` also sends the verified bytes to those devices and verifies them again before installation. Only the CLI supports fleet pushes.

### Optional execution bridge

The board and Recall stay read-only. Only the separate `yunna-agy-bridge` executable can submit billable jobs. Add a `binding` field alongside the existing balances in `cloud-quota-ledger.json`. For example, use `"binding": {"colab": {"auth": "adc"}, "flow": {"profile": "studio"}}`. On Colab versions with `-a`, `{"profile": "lab"}` can replace `{"auth": "adc"}`. Changing accounts invalidates prior quota readings.

Copy the Claude Code JSON or Codex TOML from a cloud station on the local board, or start `yunna-agy-bridge --stdio`. For a single invocation, pass a tool name followed by one JSON object.

- `bridge_colab_run` accepts an absolute `script` path to a trusted Python file and an optional `gpu`. It uses `colab run` with automatic shutdown.
- `bridge_flow_generate` requires `prompt` and positive integer `max_credits`. The fixed profile and cap are passed to `gflow video generate`.
- `bridge_delegate_via_antigravity` also requires `provider`. For Flow include `operation` (`scenes`, `characters` or `tools`). Run the client in an Antigravity environment that inherits `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`, with the matching plugin installed. Keep the token out of config files. The relay sends the limits as conversation instructions. `RELAY_IDLE` reports the conversation state only. Check the artifact in Antigravity.

The bridge checks quota before a job unless the matching ledger is safe to reuse. After every attempted submission it checks the balance again, verifies zero Colab sessions and burn, and sends a consumption span to local Yunna on `YUNNA_PORT` (default `18900`). Check `postflight_confirmed` and `otlp_written` before retrying a failed call. For a read-only recommendation, `yunna_recommend_compute` returns `route_mode` and a `bridge` call summary. Add `flow_operation` to a `veo_video` query for the relay route.

---

## Development & Verification

```bash
npm run check           # Full 4-layer gate: privacy + AST guards + typecheck + tests + pipeline verifier + build
npm run check:privacy   # Public-repo sanitization gate (zero personal paths/emails/tokens)
npm test                # Backend unit & Hub/Spoke integration tests (node:test)
npm run build           # TypeScript strict check + Vite production bundle
```

## License

[MIT](./LICENSE) © 2026 MushoC — free to use, modify, self-host, or fork. Bundled monospace font (`JetBrains Mono`) is licensed under SIL OFL 1.1; see [NOTICE](./NOTICE).
