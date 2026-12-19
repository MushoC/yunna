// Built-in Collector Plugin: Codex CLI / Desktop (~/.codex/sessions & archived_sessions)

import fs from 'node:fs'
import path from 'node:path'
import { ensureCodexCollectorState, normalizeCodexLine } from './codex-normalizer.mjs'
import { countRecentFiles } from './walk-files.mjs'

export const codexCollector = Object.freeze({
  id: 'codex',
  name: 'Codex CLI / Desktop',
  vendor: 'openai',
  kind: 'jsonl',
  sourceApp: 'codex_cli',
  description: 'Reads local Codex CLI / Desktop rollout JSONL & .jsonl.zst archives (read-only).',
  defaultPaths(homeDir) {
    return [
      { path: path.join(homeDir, '.codex', 'sessions'), label: '~/.codex/sessions' },
      { path: path.join(homeDir, '.codex', 'archived_sessions'), label: '~/.codex/archived_sessions' },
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
          ? countRecentFiles(r.path, {
            cutoffMs,
            maxDepth: 5,
            predicate: name => name.endsWith('.jsonl') || name.endsWith('.jsonl.zst'),
          })
          : 0,
      }
    })
    return { found: roots.some(r => r.exists), roots }
  },
  shouldIncludeFile(filePath) {
    return filePath.endsWith('.jsonl') || filePath.endsWith('.jsonl.zst')
  },
  normalizeLine(line, ctx) {
    const state = ensureCodexCollectorState(ctx.parserState)
    return normalizeCodexLine(line, state, {
      ...ctx,
      sourceKind: 'cli',
      sourceApp: 'codex_cli',
    })
  },
})
