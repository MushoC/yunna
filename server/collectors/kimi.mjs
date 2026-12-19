// Built-in Collector Plugin: Kimi CLI (~/.kimi-code/sessions)

import fs from 'node:fs'
import path from 'node:path'
import { normalizeKimiLine } from './normalizers.mjs'
import { countRecentFiles } from './walk-files.mjs'

export const kimiCollector = Object.freeze({
  id: 'kimi',
  name: 'Kimi CLI',
  vendor: 'moonshot',
  kind: 'jsonl',
  sourceApp: 'kimi_cli',
  description: 'Reads local Kimi CLI wire.jsonl session telemetry (read-only).',
  defaultPaths(homeDir) {
    return [
      { path: path.join(homeDir, '.kimi-code', 'sessions'), label: '~/.kimi-code/sessions' },
    ]
  },
  detect({ homeDir, recentWindowMs = 7 * 24 * 60 * 60_000 }) {
    const cutoffMs = Date.now() - recentWindowMs
    const roots = this.defaultPaths(homeDir).map(r => {
      const exists = fs.existsSync(r.path)
      return {
        ...r,
        exists,
        recentFiles: exists
          ? countRecentFiles(r.path, { cutoffMs, maxDepth: 7, predicate: name => name === 'wire.jsonl' })
          : 0,
      }
    })
    return { found: roots.some(r => r.exists), roots }
  },
  shouldIncludeFile(filePath) {
    return path.basename(filePath) === 'wire.jsonl'
  },
  normalizeLine(line, ctx) {
    return normalizeKimiLine(line, {
      ...ctx,
      sourceKind: 'cli',
      sourceApp: 'kimi_cli',
    })
  },
})
