// Built-in Collector Plugin: Antigravity CLI & Desktop (~/.gemini/antigravity-cli & ~/.gemini/antigravity)

import path from 'node:path'
import { createAgyTailer } from './agy-tailer.mjs'
import { detectRoots } from './walk-files.mjs'

export const antigravityCollector = Object.freeze({
  id: 'antigravity',
  name: 'Antigravity CLI / Desktop',
  vendor: 'google',
  kind: 'custom',
  sourceApp: 'antigravity',
  description: 'Reads local Antigravity CLI & Desktop SQLite conversation logs (read-only).',
  defaultPaths(homeDir) {
    return [
      { path: path.join(homeDir, '.gemini', 'antigravity-cli'), label: '~/.gemini/antigravity-cli', collectorId: 'agy-cli-tailer' },
      { path: path.join(homeDir, '.gemini', 'antigravity'), label: '~/.gemini/antigravity', collectorId: 'agy-desktop-tailer' },
    ]
  },
  detect({ homeDir, recentWindowMs }) {
    return detectRoots(this.defaultPaths(homeDir), { recentWindowMs, subdir: 'conversations', maxDepth: 0, predicate: name => name.endsWith('.db') })
  },
  createWatcher({ hostDb, hostId, pricingService, resolveProjectId = null, roots, onEventsCommitted, hotWindowMs = 7 * 24 * 60 * 60_000, watch = true }) {
    const emitAfterMs = Date.now() - hotWindowMs
    const tailers = []
    for (const root of roots) {
      if (!root.exists) continue
      const tailer = createAgyTailer({
        hostDb,
        root: root.path,
        collectorId: root.collectorId || 'agy-tailer',
        originHost: hostId,
        pricing: pricingService,
        resolveProjectId,
        emitAfterMs,
        watch,
        onCommitted: onEventsCommitted,
      })
      tailers.push(tailer)
    }
    return {
      async bootstrap() {
        for (const t of tailers) {
          try {
            await t.sync()
          } catch (err) {
            console.warn(`[yunna-agy] bootstrap sync failed: ${err instanceof Error ? err.message : String(err)}`)
          }
        }
      },
      start() {
        // createAgyTailer starts watching automatically when watch=true
      },
      async close() {
        for (const t of tailers) {
          try {
            await t.flush()
            t.close()
          } catch (err) {
            console.warn(`[yunna-agy] tailer close failed: ${err instanceof Error ? err.message : String(err)}`)
          }
        }
      },
    }
  },
})
