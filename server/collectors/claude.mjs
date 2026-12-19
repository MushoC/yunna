// Built-in Collector Plugin: Claude Code / Desktop (~/.claude/projects)

import fs from 'node:fs'
import path from 'node:path'
import { isClaudeSshMirror } from '../lib/claude-project-key.mjs'
import { normalizeClaudeLine } from './claude-normalizer.mjs'
import { countRecentFiles } from './walk-files.mjs'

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
  detect({ homeDir, recentWindowMs = 7 * 24 * 60 * 60_000 }) {
    const cutoffMs = Date.now() - recentWindowMs
    const roots = this.defaultPaths(homeDir).map(r => {
      const exists = fs.existsSync(r.path)
      return {
        ...r,
        exists,
        recentFiles: exists
          ? countRecentFiles(r.path, { cutoffMs, maxDepth: 4, predicate: name => name.endsWith('.jsonl') })
          : 0,
      }
    })
    return { found: roots.some(r => r.exists), roots }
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
