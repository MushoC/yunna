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
   - **Board**: Cross-agent, cross-device topic overview, project groups, 24h activity waveform, and 12-color transfer roadmaps with manual topic merge/unmerge.
   - **Event Stream**: Real-time SSE + historical trace timeline with device/tool/status filters and SQLite FTS5 full-text search.
   - **Spend & Cache Analytics**: Strictly separated **API Paid** vs. **Subscription Equivalent** ledgers, plus full-denominator **Prompt Cache Hit Rate** and estimated net savings.
   - **Optional Read-only Recall MCP (`yunna-recall-mcp`)**: Lets external AI clients query your local event history (secrets redacted on egress).

**Explicit non-goals**: Yunna is *not* an all-in-one AI chat client, multi-agent swarm runner, sandboxed task dispatcher, or file preview IDE.

---

## Supported Collectors & Honest Scope Note

Built-in out of the box (verified against real local session logs):
- **Claude Code / Desktop** (`~/.claude/projects`)
- **Codex CLI / Desktop** (`~/.codex/sessions`, `~/.codex/archived_sessions`, including `.jsonl.zst`)
- **Kimi CLI** (`~/.kimi-code/sessions`)
- **Antigravity CLI / Desktop** (`~/.gemini/antigravity-cli`, `~/.gemini/antigravity`)
- **OTLP HTTP/JSON** (`POST /v1/traces` — zero-proxy ingestion for any OpenTelemetry GenAI SDK/framework)
- **5-format offline archive import** (`yunna --import <archive>`)

> **Why aren't Pi / Cursor / OpenCode built in yet?**
> Straight up: I (the author) don't use Pi or Cursor in my own daily workflow, so I haven't built or verified collectors for them yet. Yunna is MIT-licensed and ships a clean pluggable `CollectorPlugin` interface ([docs/writing-a-collector.md](docs/writing-a-collector.md))—feel free to open a PR, customize it, or fork it into whatever fits your own stack.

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
