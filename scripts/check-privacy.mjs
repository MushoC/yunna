#!/usr/bin/env node
// Public-repository privacy & sanitization gate for Yunna (L1 of the 4-layer inverted pyramid).
// Scans tracked source/docs/configs for personal paths, emails, tailnet hostnames,
// secrets, internal diary markers, and AI co-author trailers.
// Optional local-only blocklist can be placed in gitignored `.privacy-local.json` (`{ "patterns": [...] }`)
// so private terms never need to be stored in plaintext inside the public repository.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', '.yunna', 'fonts', 'target'])
const TEXT_EXTS = new Set([
  '.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts', '.json', '.md', '.css', '.html', '.yml', '.yaml', '.txt', '.sh',
])

const FORBIDDEN_RULES = [
  {
    name: 'Hardcoded macOS/Linux user home path',
    regex: /(?:\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+)(?!\/example)/g,
    allowIn: new Set(['scripts/check-privacy.mjs']),
  },
  {
    name: 'Personal or real email address',
    regex: /[A-Za-z0-9._%+-]+@(?!users\.noreply\.github\.com|example\.com|example\.org)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    allowIn: new Set(['scripts/check-privacy.mjs']),
  },
  {
    name: 'Private Tailnet hostname (.tail*.ts.net)',
    regex: /[a-z0-9-]+\.tail[0-9a-f]+\.ts\.net/gi,
    allowIn: new Set(['scripts/check-privacy.mjs']),
  },
  {
    name: 'Internal diary, review, or ADR marker',
    regex: /\b(?:ADR2?-\d{4}|Owner\s+202\d-\d{2}-\d{2}|T-\d{2,3}\s*[（(]|GZ-\d)\b|Owner\s*(?:宪法|裁定)|202\d-\d{2}-\d{2}\s*(?:本机实读|实测)|实测[（(]202\d-\d{2}-\d{2}[）)]/g,
    allowIn: new Set(['scripts/check-privacy.mjs']),
  },
  {
    name: 'Leftover internal tool or gateway identifier',
    regex: /\b(?:keygw|aigw|desk_list_recent_topics|desk_search_history|desk_get_topic_timeline|desk_get_session_transcript)\b|\.(?:desk)\/(?:config\.json|worktrees)/gi,
    allowIn: new Set(['scripts/check-privacy.mjs']),
  },
  {
    name: 'Potential real API key or secret token',
    regex: /\b(?:sk-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|tskey-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,})\b/g,
    allowIn: new Set(['scripts/check-privacy.mjs', 'server/lib/egress-redact.mjs']),
  },
  {
    name: 'AI trailer in repository files',
    regex: new RegExp(['Co', 'Authored', 'By:'].join('-'), 'gi'),
    allowIn: new Set(['scripts/check-privacy.mjs']),
  },
]

const localBlocklistPath = path.join(ROOT, '.privacy-local.json')
if (fs.existsSync(localBlocklistPath)) {
  const localCfg = JSON.parse(fs.readFileSync(localBlocklistPath, 'utf8'))
  if (Array.isArray(localCfg?.patterns)) {
    for (const entry of localCfg.patterns) {
      if (typeof entry === 'string' && entry.trim()) {
        FORBIDDEN_RULES.push({
          name: 'Local private blocklist match',
          regex: new RegExp(entry, 'gi'),
          allowIn: new Set(['.privacy-local.json', 'scripts/check-privacy.mjs']),
        })
      }
    }
  }
}

function walkFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(ent.name)) continue
    if (ent.name === '.privacy-local.json') continue
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) {
      walkFiles(full, out)
    } else if (ent.isFile()) {
      const ext = path.extname(ent.name).toLowerCase()
      const inGitHooks = path.basename(dir) === '.githooks'
      if (TEXT_EXTS.has(ext) || ent.name === 'LICENSE' || ent.name === 'NOTICE' || (inGitHooks && !ext)) out.push(full)
    }
  }
  return out
}

const files = walkFiles(ROOT)
const findings = []

for (const file of files) {
  const rel = path.relative(ROOT, file).split(path.sep).join('/')
  const content = fs.readFileSync(file, 'utf8')
  const lines = content.split('\n')

  for (const rule of FORBIDDEN_RULES) {
    if (rule.allowIn?.has(rel)) continue
    lines.forEach((line, idx) => {
      rule.regex.lastIndex = 0
      const match = rule.regex.exec(line)
      if (match) {
        findings.push({
          file: rel,
          line: idx + 1,
          rule: rule.name,
          sample: match[0],
          preview: line.trim().slice(0, 120),
        })
      }
    })
  }
}

if (findings.length > 0) {
  console.error(`[check-privacy] FAILED: ${findings.length} potential leak(s) found:\n`)
  for (const f of findings) {
    console.error(`  ${f.file}:${f.line} [${f.rule}] -> ${JSON.stringify(f.sample)}`)
    console.error(`    ${f.preview}`)
  }
  process.exit(1)
}

console.log(`[check-privacy] PASSED: scanned ${files.length} files, 0 leaks found.`)
