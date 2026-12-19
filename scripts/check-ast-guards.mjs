#!/usr/bin/env node
// Zero-dependency AST architecture & anti-slop guard for Yunna.
// Reuses the repo's installed TypeScript Compiler API (`typescript`) to parse JS/MJS/TS/TSX accurately.

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = path.resolve(__dirname, '..')
const require = createRequire(path.join(DEFAULT_ROOT, 'package.json'))
const ts = require('typescript')

const SCAN_ROOTS = ['bin', 'server', 'src']
const CODE_EXTS = new Set(['.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx', '.mts'])

const INLINE_SUPPRESS_RE = /(?:eslint-disable(?:-next-line|-line)?|@ts-ignore|@ts-expect-error|@ts-nocheck|biome-ignore|yunna-ignore)/g
const TEST_ENV_RE = /^(?:YUNNA_TEST_|NODE_TEST_CONTEXT$|CI$)/

const SYNC_CALL_NAMES = new Set([
  'readFileSync', 'writeFileSync', 'appendFileSync', 'readdirSync', 'statSync', 'lstatSync',
  'existsSync', 'mkdirSync', 'rmSync', 'unlinkSync', 'renameSync', 'openSync', 'readSync',
  'writeSync', 'closeSync', 'fsyncSync', 'fstatSync', 'realpathSync', 'copyFileSync',
  'execSync', 'execFileSync', 'spawnSync',
  'gunzipSync', 'gzipSync', 'zstdDecompressSync', 'deflateSync', 'inflateSync',
])

const RULE_FIX_HINTS = Object.freeze({
  'no-inline-suppression': 'Remove inline suppression comments. Fix the root issue or track legacy files only in scripts/guard-waivers.json (strictly shrinking).',
  'no-silent-catch': "Bind catch (err), explicitly inspect expected error codes (e.g. err?.code === 'ENOENT') or surface via onError/structured error; never silently swallow errors.",
  'no-layer-violation': 'Sink shared pure helpers into server/lib/ or pass instances via dependency injection; never import upward/sideways across layers or form cycles.',
  'no-ts-type-escape': 'Replace non-const `as` casts, `any`, and `!` assertions with runtime type guards, `as const` tuples, or explicit null checks.',
  'no-test-env-in-prod': 'Inject fake probes explicitly via startYunnaStack({ probes }) or function options instead of reading YUNNA_TEST_*/NODE_TEST_CONTEXT/CI in production code.',
  'no-hotpath-sync-io': 'Use fs.promises, cached config, or startup-time async I/O inside HTTP handlers instead of synchronous *Sync calls.',
})

function walkCodeFiles(rootDir) {
  const out = []
  const visitDir = dir => {
    if (!fs.existsSync(dir)) return
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'dist') continue
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) visitDir(full)
      else if (ent.isFile() && CODE_EXTS.has(path.extname(ent.name))) out.push(full)
    }
  }
  for (const sub of SCAN_ROOTS) visitDir(path.join(rootDir, sub))
  return out.sort()
}

function scriptKindFor(filePath) {
  const ext = path.extname(filePath)
  if (ext === '.tsx') return ts.ScriptKind.TSX
  if (ext === '.ts' || ext === '.mts') return ts.ScriptKind.TS
  if (ext === '.jsx') return ts.ScriptKind.JSX
  return ts.ScriptKind.JS
}

function toRel(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/')
}

function resolveImport(rootDir, fromAbs, spec) {
  if (spec.startsWith('node:')) return null
  let candidate = null
  if (spec.startsWith('@/')) candidate = path.join(rootDir, 'src', spec.slice(2))
  else if (spec.startsWith('.')) candidate = path.resolve(path.dirname(fromAbs), spec)
  else return null

  for (const tp of [
    candidate,
    `${candidate}.ts`,
    `${candidate}.tsx`,
    `${candidate}.mjs`,
    `${candidate}.js`,
    path.join(candidate, 'index.ts'),
    path.join(candidate, 'index.tsx'),
    path.join(candidate, 'index.mjs'),
    path.join(candidate, 'index.js'),
  ]) {
    if (fs.existsSync(tp) && fs.statSync(tp).isFile()) return toRel(rootDir, tp)
  }
  return null
}

function layerOf(relPath) {
  if (relPath.startsWith('bin/')) return 'bin'
  if (relPath.startsWith('src/')) return 'web'
  if (relPath.startsWith('server/lib/')) return 'server/lib'
  if (relPath.startsWith('server/contracts/')) return 'server/contracts'
  if (relPath.startsWith('server/core-db/')) return 'server/core-db'
  if (relPath.startsWith('server/pricing/')) return 'server/pricing'
  if (relPath.startsWith('server/collectors/')) return 'server/collectors'
  if (relPath.startsWith('server/projections/')) return 'server/projections'
  if (relPath.startsWith('server/http/')) return 'server/http'
  if (relPath.startsWith('server/')) return 'server/top'
  return 'other'
}

function isDisallowedLayerEdge(fromRel, toRelPath) {
  const lf = layerOf(fromRel)
  const lt = layerOf(toRelPath)

  if (lf === 'server/lib' && lt !== 'server/lib') return `${lf} -> ${lt}`
  if (lf === 'server/contracts' && !['server/contracts', 'server/lib'].includes(lt)) return `${lf} -> ${lt}`
  if (lf === 'server/core-db' && !['server/core-db', 'server/lib', 'server/contracts'].includes(lt)) return `${lf} -> ${lt}`
  if (lf === 'server/pricing' && !['server/pricing', 'server/lib'].includes(lt)) return `${lf} -> ${lt}`
  if (lf === 'server/collectors' && !['server/collectors', 'server/lib', 'server/contracts'].includes(lt)) return `${lf} -> ${lt}`
  if (lf === 'server/projections' && !['server/projections', 'server/lib', 'server/contracts', 'server/top'].includes(lt)) return `${lf} -> ${lt}`
  if (fromRel === 'server/recall-mcp.mjs' && toRelPath === 'server/core-db/host-db.mjs') return 'recall-mcp -> host-db (use server/lib/paths.mjs)'
  if ((fromRel === 'server/server.mjs' || lf === 'server/http') && toRelPath === 'server/core-db/host-db.mjs') {
    return 'http-server -> host-db (inject hostDb, use server/lib/trace-ids.mjs)'
  }
  return null
}

function findCycles(nodes, edges) {
  const adj = new Map(nodes.map(n => [n, []]))
  for (const e of edges) {
    if (adj.has(e.from) && adj.has(e.to)) adj.get(e.from).push(e)
  }
  let idx = 0
  const stack = []
  const onStack = new Set()
  const indices = new Map()
  const lowlink = new Map()
  const sccs = []

  const dfs = v => {
    indices.set(v, idx)
    lowlink.set(v, idx)
    idx += 1
    stack.push(v)
    onStack.add(v)
    for (const e of adj.get(v) || []) {
      const w = e.to
      if (!indices.has(w)) {
        dfs(w)
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)))
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)))
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const comp = []
      let w
      do {
        w = stack.pop()
        onStack.delete(w)
        comp.push(w)
      } while (w !== v)
      if (comp.length > 1 || (adj.get(v) || []).some(e => e.to === v)) sccs.push(comp)
    }
  }

  for (const v of nodes) {
    if (!indices.has(v)) dfs(v)
  }
  return sccs
}

function isSilentDotCatchBody(fnNode, sf) {
  const body = fnNode.body
  if (ts.isBlock(body)) {
    if (body.statements.length === 0) return true
    if (body.statements.length === 1 && ts.isReturnStatement(body.statements[0])) {
      const expr = body.statements[0].expression?.getText(sf).trim() ?? ''
      return ['', 'null', 'undefined', 'false', '[]', '{}'].includes(expr)
    }
    return false
  }
  const text = body.getText(sf).trim()
  return ['null', 'undefined', 'false', '[]', '({})', 'void 0'].includes(text)
}

/**
 * Run all AST guards against a workspace root (or explicit list of absolute file paths).
 * @param {{ rootDir?: string, waiversPath?: string | null }} [opts]
 */
export function runAstGuards({
  rootDir = DEFAULT_ROOT,
  waiversPath = path.join(rootDir, 'scripts', 'guard-waivers.json'),
} = {}) {
  const files = walkCodeFiles(rootDir)
  const relFiles = files.map(f => toRel(rootDir, f))
  const violations = []
  const edges = []

  const addViolation = (rule, file, line, detail) => {
    violations.push({ rule, file, line, detail, fix: RULE_FIX_HINTS[rule] })
  }

  for (const abs of files) {
    const rel = toRel(rootDir, abs)
    const isTs = rel.endsWith('.ts') || rel.endsWith('.tsx') || rel.endsWith('.mts')
    const isProdNode = rel.startsWith('bin/') || rel.startsWith('server/')
    const isHotHttp = rel === 'server/server.mjs' || rel.startsWith('server/http/')
    const text = fs.readFileSync(abs, 'utf8')
    const lines = text.split('\n')
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, scriptKindFor(abs))
    const lineOf = pos => sf.getLineAndCharacterOfPosition(pos).line + 1

    // 0. Ban inline suppressions everywhere
    lines.forEach((line, i) => {
      INLINE_SUPPRESS_RE.lastIndex = 0
      const m = INLINE_SUPPRESS_RE.exec(line)
      if (m) addViolation('no-inline-suppression', rel, i + 1, `Forbidden inline suppression: ${m[0]}`)
    })

    const visit = node => {
      // Imports & re-exports for layer DAG
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const to = resolveImport(rootDir, abs, node.moduleSpecifier.text)
        if (to) {
          const line = lineOf(node.getStart(sf))
          edges.push({ from: rel, to, line })
          const bad = isDisallowedLayerEdge(rel, to)
          if (bad) addViolation('no-layer-violation', rel, line, `Disallowed import ${rel} -> ${to} (${bad})`)
        }
      }
      if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const to = resolveImport(rootDir, abs, node.moduleSpecifier.text)
        if (to) {
          const line = lineOf(node.getStart(sf))
          edges.push({ from: rel, to, line })
          const bad = isDisallowedLayerEdge(rel, to)
          if (bad) addViolation('no-layer-violation', rel, line, `Disallowed re-export ${rel} -> ${to} (${bad})`)
        }
      }

      // 1. no-silent-catch
      if (ts.isCatchClause(node)) {
        const hasBinding = Boolean(node.variableDeclaration)
        const isEmptyOrCommentOnly = node.block.statements.length === 0
        if (!hasBinding && isEmptyOrCommentOnly) {
          addViolation(
            'no-silent-catch',
            rel,
            lineOf(node.getStart(sf)),
            `Unbound empty/comment-only catch block: ${node.block.getText(sf).replace(/\s+/g, ' ').slice(0, 80)}`
          )
        }
      }
      if (
        ts.isCallExpression(node)
        && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === 'catch'
      ) {
        const arg = node.arguments[0]
        if (arg && (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) && isSilentDotCatchBody(arg, sf)) {
          addViolation(
            'no-silent-catch',
            rel,
            lineOf(node.getStart(sf)),
            `Silent .catch handler: ${node.getText(sf).replace(/\s+/g, ' ').slice(0, 80)}`
          )
        }
      }

      // 3. no-ts-type-escape
      if (isTs) {
        if (ts.isAsExpression(node) && node.type.getText(sf).trim() !== 'const') {
          addViolation('no-ts-type-escape', rel, lineOf(node.getStart(sf)), `Forbidden type cast \`as ${node.type.getText(sf).trim()}\``)
        }
        if (ts.isTypeAssertionExpression(node)) {
          addViolation('no-ts-type-escape', rel, lineOf(node.getStart(sf)), `Forbidden angle-bracket type cast`)
        }
        if (node.kind === ts.SyntaxKind.AnyKeyword) {
          addViolation('no-ts-type-escape', rel, lineOf(node.getStart(sf)), 'Forbidden `any` type')
        }
        if (ts.isNonNullExpression(node)) {
          addViolation('no-ts-type-escape', rel, lineOf(node.getStart(sf)), `Forbidden non-null assertion: ${node.getText(sf).slice(0, 60)}`)
        }
      }

      // 4. no-test-env-in-prod
      if (isProdNode && ts.isPropertyAccessExpression(node)) {
        const obj = node.expression.getText(sf)
        const prop = node.name.text
        if ((obj === 'process.env' || obj === 'env') && TEST_ENV_RE.test(prop)) {
          addViolation('no-test-env-in-prod', rel, lineOf(node.getStart(sf)), `Production code reads test env \`${obj}.${prop}\``)
        }
      }

      // 5. no-hotpath-sync-io
      if (isHotHttp && ts.isCallExpression(node)) {
        let name = null
        if (ts.isIdentifier(node.expression)) name = node.expression.text
        else if (ts.isPropertyAccessExpression(node.expression)) name = node.expression.name.text
        if (name && SYNC_CALL_NAMES.has(name)) {
          addViolation('no-hotpath-sync-io', rel, lineOf(node.getStart(sf)), `Synchronous call \`${name}()\` on HTTP hot path`)
        }
      }

      ts.forEachChild(node, visit)
    }

    visit(sf)
  }

  // Cycle check
  for (const comp of findCycles(relFiles, edges)) {
    addViolation('no-layer-violation', comp[0], 1, `Circular dependency SCC: ${comp.join(' <-> ')}`)
  }

  // Group counts by rule -> file
  const counts = {}
  for (const v of violations) {
    counts[v.rule] ??= {}
    counts[v.rule][v.file] = (counts[v.rule][v.file] || 0) + 1
  }

  const waivers = waiversPath && fs.existsSync(waiversPath)
    ? JSON.parse(fs.readFileSync(waiversPath, 'utf8'))
    : {}

  const failures = []
  const ratchetWarnings = []
  const NEVER_WAIVABLE = new Set(['no-inline-suppression', 'no-layer-violation'])

  for (const [rule, fileMap] of Object.entries(counts)) {
    for (const [file, count] of Object.entries(fileMap)) {
      const allowed = NEVER_WAIVABLE.has(rule) ? 0 : (waivers?.[rule]?.[file] ?? 0)
      if (count > allowed) {
        const matching = violations.filter(v => v.rule === rule && v.file === file)
        failures.push({
          rule,
          file,
          actual: count,
          allowed,
          fix: RULE_FIX_HINTS[rule],
          samples: matching.slice(0, 5),
        })
      }
    }
  }

  // Strictly shrinking waiver ratchet check
  for (const [rule, fileMap] of Object.entries(waivers)) {
    if (rule.startsWith('_')) continue
    if (NEVER_WAIVABLE.has(rule) && Object.keys(fileMap || {}).length > 0) {
      ratchetWarnings.push(`Rule "${rule}" cannot be waived in scripts/guard-waivers.json`)
      continue
    }
    for (const [file, allowed] of Object.entries(fileMap || {})) {
      const actual = counts?.[rule]?.[file] ?? 0
      if (actual < allowed) {
        ratchetWarnings.push(
          `Waiver ratchet: ${rule} in ${file} dropped from ${allowed} to ${actual} — lower or remove it in scripts/guard-waivers.json`
        )
      }
    }
  }

  return {
    ok: failures.length === 0 && ratchetWarnings.length === 0,
    filesScanned: files.length,
    totalViolations: violations.length,
    counts,
    failures,
    ratchetWarnings,
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const args = new Set(process.argv.slice(2))
  const res = runAstGuards()
  if (args.has('--print-counts')) {
    console.log(JSON.stringify(res.counts, null, 2))
    process.exit(0)
  }
  if (!res.ok) {
    console.error(`[check-ast-guards] FAILED (${res.failures.length} rule breach(es), ${res.ratchetWarnings.length} ratchet issue(s)):\n`)
    for (const f of res.failures) {
      console.error(`  [${f.rule}] ${f.file}: found ${f.actual}, allowed ${f.allowed}`)
      console.error(`    Fix: ${f.fix}`)
      for (const s of f.samples) {
        console.error(`    - ${s.file}:${s.line}: ${s.detail}`)
      }
    }
    for (const w of res.ratchetWarnings) {
      console.error(`  [ratchet] ${w}`)
    }
    process.exit(1)
  }
  console.log(
    `[check-ast-guards] PASSED: scanned ${res.filesScanned} files, 0 unwaived violations (waived legacy baseline: ${res.totalViolations}).`
  )
}
