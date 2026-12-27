# Writing a Collector Plugin for Yunna

Yunna separates core storage/UI from tool-specific log readers via a small `CollectorPlugin` contract (`server/collectors/registry.mjs`).

If you use a coding agent or AI IDE that is not built in yet (such as **Pi**, **Cursor**, **OpenCode**, **Aider**, or **Windsurf**), you can add a collector in a single `.mjs` file without touching the database or UI.

## Collector Contract

Yunna supports two plugin kinds:

### 1. JSONL / Log-file Collector (`kind: 'jsonl'`)

Best for CLI tools that append JSON lines to local session files. Yunna automatically handles incremental byte offsets, file rotation, `.jsonl.zst` decompression, 7-day hot bootstrap, and debounced `fs.watch`.

```js
// server/collectors/my-tool.mjs
import fs from 'node:fs'
import path from 'node:path'
import { deterministicSpanId, deterministicTraceId } from '../lib/trace-ids.mjs'
import { ulidDeterministic } from '../lib/ulid.mjs'

export const myToolCollector = Object.freeze({
  id: 'my-tool',
  name: 'My AI Tool',
  vendor: 'openai', // or 'anthropic', 'google', 'custom'
  kind: 'jsonl',
  sourceApp: 'my_tool',
  description: 'Reads local JSONL transcripts for My AI Tool (read-only).',

  detect({ homeDir }) {
    const dir = path.join(homeDir, '.my-tool', 'sessions')
    const exists = fs.existsSync(dir)
    return {
      found: exists,
      roots: [{ path: dir, label: '~/.my-tool/sessions', exists, recentFiles: 0 }],
    }
  },

  shouldIncludeFile(filePath) {
    return filePath.endsWith('.jsonl')
  },

  normalizeLine(line, ctx) {
    let obj
    try { obj = JSON.parse(line) } catch { return { events: [], links: [] } }
    if (!obj || obj.type !== 'usage') return { events: [], links: [] }

    const lineTs = Number(obj.timestamp)
    // Re-reading the same line must yield the same event_id: never seed IDs with Date.now().
    const idTsMs = Number.isFinite(lineTs) && lineTs > 0 ? lineTs : 0
    const tsMs = idTsMs || Date.now()
    const seed = `my-tool:${obj.session_id}:${obj.turn_id}`
    const cacheRd = Number.isFinite(obj.cached_tokens) ? obj.cached_tokens : null
    const rawIn = Number.isFinite(obj.input_tokens) ? obj.input_tokens : null
    // IMPORTANT: Yunna stores NET uncached input in `tokens_in`.
    // If your provider includes cached tokens inside `input_tokens`, subtract `cacheRd` here.
    const tokensIn = rawIn !== null && cacheRd !== null ? Math.max(0, rawIn - cacheRd) : rawIn

    return {
      events: [{
        event_id: ulidDeterministic(seed, idTsMs),
        trace_id: deterministicTraceId(`my-tool:${obj.session_id}`),
        span_id: deterministicSpanId(seed),
        source_kind: 'cli',
        source_app: 'my_tool',
        origin_host: ctx.originHost ?? null,
        project_id: obj.project ?? null,
        session_id: obj.session_id ?? null,
        kind: 'llm.call',
        actor: 'agent:my-tool',
        provider: obj.provider ?? null,
        model: obj.model ?? null,
        status: 'ok',
        ts_ms: tsMs,
        billing_source: obj.is_subscription ? 'subscription' : 'api_key',
        tokens_in: tokensIn,
        tokens_out: Number.isFinite(obj.output_tokens) ? obj.output_tokens : null,
        tokens_cache_rd: cacheRd,
        tokens_cache_wr: Number.isFinite(obj.cache_write_tokens) ? obj.cache_write_tokens : null,
        tokens_reasoning: null,
        cost_usd: null,
        summary_text: obj.summary ?? null,
        attrs_json: JSON.stringify({ cwd: obj.cwd ?? null }),
      }],
      links: [],
    }
  },
})
```

### 2. Custom Collector (`kind: 'custom'`)

Best for tools backed by SQLite databases (for example, Antigravity or VS Code-based IDEs). Implement `createWatcher({ hostDb, hostId, pricingService, resolveProjectId, roots, hotWindowMs, watch, onEventsCommitted })` returning `{ bootstrap(), start(), close() }`. See `server/collectors/antigravity.mjs` for a complete reference.

## Registering Your Collector

Add your plugin to `createBuiltinCollectors()` in `server/collectors/registry.mjs` (or pass `extraCollectors: [myToolCollector]` to `startYunnaStack()`), add a unit test in `tests/`, and run `npm run check` to verify types, layer boundaries, privacy, and pipeline invariants.

## Token Accounting Rules (Important)

1. **`tokens_in` must be net uncached input**: OpenAI / Gemini / DeepSeek APIs include cached tokens in `prompt_tokens` / `input_tokens`; deduct `tokens_cache_rd` (and `tokens_cache_wr` if included) before returning the event so Yunna's full-denominator hit rate `cache_read / (tokens_in + cache_read + cache_write)` stays accurate across every vendor.
2. **Never fabricate `0` for missing data**: When a tool does not log cache metrics or cost, emit `null` instead of `0`. Yunna renders `null` honestly as `—`.
3. **Strictly read-only**: Open SQLite sources read-only and never mutate the target tool's files or user workspaces.
