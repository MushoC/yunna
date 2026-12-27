// Built-in Collector Plugin: Claude Code / Desktop (~/.claude/projects)

import path from 'node:path'
import { isClaudeSshMirror } from '../lib/claude-project-key.mjs'
import { normalizeClaudeLine } from './claude-normalizer.mjs'
import { detectRoots } from './walk-files.mjs'

export const claudeCollector = Object.freeze({
  id: 'claude',
  name: 'Claude Code / Desktop',
  vendor: 'anthropic',
  kind: 'jsonl',
  sourceApp: 'claude_code',
  description: 'Reads local Claude Code & Desktop JSONL session transcripts (read-only).',
  defaultPaths(homeDir) {
    return [
      { path: path.join(homeDir, '.claude', 'projects'), label: '~/.claude/projects' },
    ]
  },
  detect({ homeDir, recentWindowMs }) {
    return detectRoots(this.defaultPaths(homeDir), { recentWindowMs, maxDepth: 4, predicate: name => name.endsWith('.jsonl') })
  },
  shouldIncludeFile(filePath) {
    if (!filePath.endsWith('.jsonl')) return false
    return !isClaudeSshMirror(filePath)
  },
  normalizeLine(line, ctx) {
    return normalizeClaudeLine(line, {
      ...ctx,
      sourceKind: 'cli',
      sourceApp: 'claude_code',
    })
  },
})
