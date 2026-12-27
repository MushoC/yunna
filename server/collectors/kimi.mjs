// Built-in Collector Plugin: Kimi CLI (~/.kimi-code/sessions)

import path from 'node:path'
import { normalizeKimiLine } from './normalizers.mjs'
import { detectRoots } from './walk-files.mjs'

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
  detect({ homeDir, recentWindowMs }) {
    return detectRoots(this.defaultPaths(homeDir), { recentWindowMs, maxDepth: 7, predicate: name => name === 'wire.jsonl' })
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
