// Built-in Collector Plugin: Antigravity CLI & Desktop (~/.gemini/antigravity-cli & ~/.gemini/antigravity)

import fs from 'node:fs'
import path from 'node:path'
import { createAgyTailer } from './agy-tailer.mjs'
import { countRecentFiles } from './walk-files.mjs'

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
  detect({ homeDir, recentWindowMs = 7 * 24 * 60 * 60_000 }) {
    const cutoffMs = Date.now() - recentWindowMs
    const roots = this.defaultPaths(homeDir).map(r => {
      const exists = fs.existsSync(r.path)
      const convDir = path.join(r.path, 'conversations')
      return {
        ...r,
        exists,
        recentFiles: exists
          ? countRecentFiles(convDir, { cutoffMs, maxDepth: 0, predicate: name => name.endsWith('.db') })
          : 0,
      }
    })
    return { found: roots.some(r => r.exists), roots }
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
        onCommitted: events => {
          if (onEventsCommitted && events?.length) onEventsCommitted(events, { is_replayed: false })
        },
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
