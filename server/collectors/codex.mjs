// Built-in Collector Plugin: Codex CLI / Desktop (~/.codex/sessions & archived_sessions)

import path from 'node:path'
import { ensureCodexCollectorState, normalizeCodexLine } from './codex-normalizer.mjs'
import { detectRoots } from './walk-files.mjs'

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
  detect({ homeDir, recentWindowMs }) {
    return detectRoots(this.defaultPaths(homeDir), { recentWindowMs, maxDepth: 5, predicate: name => name.endsWith('.jsonl') || name.endsWith('.jsonl.zst') })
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
