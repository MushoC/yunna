#!/usr/bin/env node
// Public-repository privacy & sanitization gate for Yunna (L1 of the 4-layer inverted pyramid).
// Scans tracked source/docs/configs and git commit metadata for personal paths, non-noreply emails,
// tailnet hostnames, secrets, and AI co-author trailers.
// Optional local-only blocklist can be placed in gitignored `.privacy-local.json` (`{ "patterns": [...] }`)
// so private terms never need to be stored in plaintext inside the public repository.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', '.yunna', 'fonts', 'target'])
const TEXT_EXTS = new Set([
  '.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts', '.json', '.md',
  '.css', '.html', '.yml', '.yaml', '.txt', '.sh', '.svg', '.rs', '.toml', '.lock',
])
const SPECIAL_NAMES = new Set(['LICENSE', 'NOTICE', '.gitignore', '.gitattributes'])
const ALLOWED_EMAIL_RE = /@(?:users\.noreply\.github\.com|example\.com|example\.org)$/i

const FORBIDDEN_RULES = [
  {
    name: 'Hardcoded Unix user home path',
    regex: /(?:\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+)(?!\/example)/g,
    allowIn: new Set(['scripts/check-privacy.mjs', 'server/lib/egress-redact.mjs']),
  },
  {
    name: 'Hardcoded Windows user home path',
    regex: /\b[A-Za-z]:\\Users\\(?!example\b)[A-Za-z0-9._-]+/g,
    allowIn: new Set(['scripts/check-privacy.mjs', 'server/lib/egress-redact.mjs']),
  },
  {
    name: 'Personal or real email address',
    regex: /[A-Za-z0-9._%+-]+@(?!users\.noreply\.github\.com|example\.com|example\.org)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    allowIn: new Set(['scripts/check-privacy.mjs', 'package-lock.json', 'src-tauri/Cargo.lock']),
  },
  {
    name: 'Private Tailnet hostname (*.ts.net)',
    regex: /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)+\.ts\.net\b/gi,
    allowIn: new Set(['scripts/check-privacy.mjs', 'server/lib/egress-redact.mjs', 'tests/fleet.test.mjs']),
  },
  {
    name: 'Tailscale CGNAT IPv4 address (100.64.0.0/10)',
    regex: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g,
    allowIn: new Set(['scripts/check-privacy.mjs', 'tests/server-sync-otlp.test.mjs']),
  },
  {
    name: 'Potential real API key, private key, or secret token',
    regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:sk-(?:proj-|ant-[a-z0-9_-]*-)?[A-Za-z0-9_-]{20,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|tskey-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,}|(?:AKIA|ASIA)[0-9A-Z]{16}|ya29\.[\w.-]{20,})\b/g,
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

function isScannable(rel) {
  const base = path.basename(rel)
  if (base === '.privacy-local.json') return false
  const ext = path.extname(base).toLowerCase()
  const inGitHooks = rel.startsWith('.githooks/')
  return TEXT_EXTS.has(ext) || SPECIAL_NAMES.has(base) || (inGitHooks && !ext)
}

function listTrackedFiles() {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return out
      .split('\0')
      .filter(Boolean)
      .filter(isScannable)
      .map(rel => path.join(ROOT, rel))
      .filter(full => fs.existsSync(full) && fs.statSync(full).isFile())
  } catch (err) {
    void err
    return walkFiles(ROOT)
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
      const rel = path.relative(ROOT, full).split(path.sep).join('/')
      if (isScannable(rel)) out.push(full)
    }
  }
  return out
}

function maskSample(sample) {
  const clean = String(sample ?? '')
  if (clean.length <= 6) return '***'
  return `${clean.slice(0, 4)}…(${clean.length} chars)`
}

function checkGitCommitEmails(findings) {
  if (process.env.YUNNA_PRIVACY_SKIP_GIT_EMAILS === '1') return
  try {
    const out = execFileSync('git', ['log', '-n', '200', '--format=%h\t%ae\t%ce'], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    })
    for (const line of out.split('\n')) {
      if (!line.trim()) continue
      const [hash, ae, ce] = line.split('\t')
      for (const [role, email] of [['author', ae], ['committer', ce]]) {
        if (email && !ALLOWED_EMAIL_RE.test(email)) {
          findings.push({
            file: `git:${hash}`,
            line: 0,
            rule: `Non-noreply git ${role} email`,
            masked: maskSample(email),
          })
        }
      }
    }
  } catch (err) {
    void err
  }
}

const files = listTrackedFiles()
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
          masked: maskSample(match[0]),
        })
      }
    })
  }
}

checkGitCommitEmails(findings)

if (findings.length > 0) {
  console.error(`[check-privacy] FAILED: ${findings.length} potential leak(s) found:\n`)
  for (const f of findings) {
    const loc = f.line > 0 ? `${f.file}:${f.line}` : f.file
    console.error(`  ${loc} [${f.rule}] -> ${f.masked}`)
  }
  process.exit(1)
}

console.log(`[check-privacy] PASSED: scanned ${files.length} tracked files + git commit metadata, 0 leaks found.`)
