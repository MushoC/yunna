// Built-in Collector Plugin: Grok Build / CLI (~/.grok/agent-host/sessions & ~/.grok/agent-host-daemon/sessions)
// Reads per-session meta.json + usage.json strictly read-only and emits deterministic llm.call events per turn.

import fs from 'node:fs'
import path from 'node:path'
import { ulidDeterministic } from '../lib/ulid.mjs'
import { deterministicSpanId, deterministicTraceId, providerFromModel } from '../lib/trace-ids.mjs'
import { createDebouncedTailWatcher, DEFAULT_DEBOUNCE_MS } from './incremental-tailer.mjs'
import { clipSummary, nativeTitleOf, nullableFiniteInt, parseTimestampMs, projectIdOf, withPricedCost } from './normalizers-common.mjs'
import { detectRoots } from './walk-files.mjs'

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

export function buildGrokSessionEvents(sessionDir, { originHost = null, pricing = null, resolveProjectId = null, floorMs = -Infinity, sourceKind = 'cli', sourceApp = 'grok_cli' } = {}) {
  const usage = readJsonSafe(path.join(sessionDir, 'usage.json'))
  if (!usage || typeof usage !== 'object') return []
  const meta = readJsonSafe(path.join(sessionDir, 'meta.json'))
  const sessionIdRaw = typeof usage.sessionId === 'string' && usage.sessionId.trim()
    ? usage.sessionId.trim()
    : (typeof meta?.sessionId === 'string' && meta.sessionId.trim() ? meta.sessionId.trim() : path.basename(sessionDir))
  const sessionId = `grok:${sessionIdRaw}`
  const traceId = deterministicTraceId(sessionId)
  const cwd = Array.isArray(meta?.workspacePaths) && typeof meta.workspacePaths[0] === 'string' ? meta.workspacePaths[0] : null
  const projectId = projectIdOf({ resolveProjectId }, cwd)
  const title = nativeTitleOf(meta?.title) ?? null
  const turns = Array.isArray(usage.turns) && usage.turns.length > 0
    ? usage.turns
    : (usage.session && typeof usage.session === 'object' ? [{ turnNumber: 1, turnId: 'summary', endedAt: usage.updatedAt, ...usage.session }] : [])

  const events = []
  for (const turn of turns) {
    if (!turn || typeof turn !== 'object') continue
    const tsMs = parseTimestampMs(turn.endedAt ?? usage.updatedAt ?? meta?.updatedAtMs ?? meta?.createdAtMs, Date.now())
    if (tsMs < floorMs) continue
    const turnKey = String(turn.turnId || turn.turnNumber || tsMs)
    const model = typeof turn.primaryModelId === 'string' && turn.primaryModelId
      ? turn.primaryModelId
      : (turn.modelUsage && typeof turn.modelUsage === 'object' ? Object.keys(turn.modelUsage)[0] : null)
    const dedupSeed = `grok:${sessionIdRaw}:${turnKey}:llm.call`
    const event = {
      event_id: ulidDeterministic(dedupSeed, tsMs),
      trace_id: traceId,
      span_id: deterministicSpanId(dedupSeed),
      parent_span_id: deterministicSpanId(`session:${sessionId}`),
      link_confidence: 'exact',
      source_kind: sourceKind,
      source_app: sourceApp,
      ...(originHost ? { origin_host: originHost } : {}),
      project_id: projectId,
      session_id: sessionId,
      ticket_id: null,
      kind: 'llm.call',
      actor: model ? `agent:grok:${model}` : 'agent:grok',
      provider: providerFromModel(model, 'xai'),
      model,
      status: 'ok',
      ts_ms: tsMs,
      duration_ms: null,
      billing_source: 'subscription',
      tokens_in: nullableFiniteInt(turn.inputTokens),
      tokens_out: nullableFiniteInt(turn.outputTokens),
      tokens_cache_rd: nullableFiniteInt(turn.cachedReadTokens),
      tokens_cache_wr: nullableFiniteInt(turn.cacheCreationTokens),
      tokens_reasoning: nullableFiniteInt(turn.reasoningTokens),
      cost_usd: null,
      summary_text: clipSummary(title || `grok ${model ?? ''}`.trim()),
      attrs_json: JSON.stringify({ title: title ?? undefined, cwd, turn_number: turn.turnNumber ?? null }),
      raw_ref_json: JSON.stringify({ grok_session: `${sessionIdRaw}#${turnKey}` }),
    }
    events.push(withPricedCost(event, { pricing }))
  }
  return events
}

export const grokCollector = Object.freeze({
  id: 'grok',
  name: 'Grok Build / CLI',
  vendor: 'xai',
  kind: 'custom',
  sourceApp: 'grok_cli',
  description: 'Reads local Grok Build / CLI session usage.json & meta.json telemetry (read-only).',
  defaultPaths(homeDir) {
    return [
      { path: path.join(homeDir, '.grok', 'agent-host', 'sessions'), label: '~/.grok/agent-host/sessions', sourceKind: 'cli', sourceApp: 'grok_cli' },
      { path: path.join(homeDir, '.grok', 'agent-host-daemon', 'sessions'), label: '~/.grok/agent-host-daemon/sessions', sourceKind: 'desktop_app', sourceApp: 'grok_build' },
    ]
  },
  detect({ homeDir, recentWindowMs }) {
    return detectRoots(this.defaultPaths(homeDir), { recentWindowMs, maxDepth: 2, predicate: name => name === 'usage.json' || name === 'meta.json' })
  },
  createWatcher({ hostDb, hostId, pricingService, resolveProjectId = null, roots, onEventsCommitted, hotWindowMs = 7 * 24 * 60 * 60_000, watch = true }) {
    const floorMs = Date.now() - hotWindowMs
    const watchers = []

    function syncRoot(root) {
      if (!root?.path || !fs.existsSync(root.path)) return 0
      let entries = []
      try { entries = fs.readdirSync(root.path, { withFileTypes: true }) } catch { return 0 }
      let inserted = 0
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const sessionDir = path.join(root.path, entry.name)
        const events = buildGrokSessionEvents(sessionDir, {
          originHost: hostId,
          pricing: pricingService,
          resolveProjectId,
          floorMs,
          sourceKind: root.sourceKind || 'cli',
          sourceApp: root.sourceApp || 'grok_cli',
        })
        if (events.length > 0) {
          const res = hostDb.appendEventsBatch(events)
          inserted += res?.inserted ?? 0
        }
      }
      if (inserted > 0) onEventsCommitted?.()
      return inserted
    }

    return {
      async bootstrap() {
        for (const root of roots) {
          if (root.exists) syncRoot(root)
        }
      },
      start() {
        if (!watch) return
        for (const root of roots) {
          if (!root.exists) continue
          const w = createDebouncedTailWatcher({
            roots: [root.path],
            debounceMs: DEFAULT_DEBOUNCE_MS,
            filter: filePath => path.basename(filePath) === 'usage.json' || path.basename(filePath) === 'meta.json',
            onFlush: files => {
              let inserted = 0
              const dirs = new Set(files.map(f => path.dirname(f)))
              for (const sessionDir of dirs) {
                const events = buildGrokSessionEvents(sessionDir, {
                  originHost: hostId,
                  pricing: pricingService,
                  resolveProjectId,
                  floorMs,
                  sourceKind: root.sourceKind || 'cli',
                  sourceApp: root.sourceApp || 'grok_cli',
                })
                if (events.length > 0) inserted += hostDb.appendEventsBatch(events)?.inserted ?? 0
              }
              if (inserted > 0) onEventsCommitted?.()
            },
          })
          watchers.push(w)
        }
      },
      async close() {
        for (const w of watchers) {
          try {
            await w.close()
          } catch (err) {
            console.warn(`[yunna-grok] watcher close failed: ${err instanceof Error ? err.message : String(err)}`)
          }
        }
      },
    }
  },
})
