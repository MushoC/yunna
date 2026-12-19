import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { runAstGuards } from '../scripts/check-ast-guards.mjs'

function makeFixture(files, waivers = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-ast-guard-'))
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
  const waiversPath = path.join(dir, 'scripts', 'guard-waivers.json')
  fs.mkdirSync(path.dirname(waiversPath), { recursive: true })
  fs.writeFileSync(waiversPath, JSON.stringify(waivers, null, 2), 'utf8')
  return { dir, waiversPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

test('AST guards pass with zero false positives on clean code', () => {
  const fx = makeFixture({
    'server/lib/util.mjs': 'export const add = (a, b) => a + b\n',
    'server/server.mjs': 'import { add } from "./lib/util.mjs"\nexport async function handle() { try { return add(1, 2) } catch (err) { throw err } }\n',
    'src/app.ts': 'const STEPS = [1, 2, 3] as const\nexport function pick(i: number) { return STEPS[i] ?? 1 }\n',
  })
  try {
    const res = runAstGuards({ rootDir: fx.dir, waiversPath: fx.waiversPath })
    assert.equal(res.ok, true)
    assert.equal(res.totalViolations, 0)
  } finally {
    fx.cleanup()
  }
})

test('AST guards intercept all 5 anti-slop rules + inline suppression + shrinking ratchet', () => {
  const fx = makeFixture({
    'server/lib/bad-layer.mjs': 'import { x } from "../server.mjs"\nexport const y = x\n',
    'server/server.mjs': [
      'import fs from "node:fs"',
      'export const x = 1',
      'export function handle() {',
      '  if (process.env.YUNNA_TEST_NO_REAL_PROBE === "1") return null',
      '  fs.readFileSync("a.json", "utf8")',
      '  try { JSON.parse("{") } catch { /* ignore */ }',
      '  Promise.reject(new Error("x")).catch(() => {})',
      '}',
    ].join('\n'),
    'src/bad.ts': [
      '// @ts-ignore',
      'export const a = (1 as unknown) as string',
      'export const b: any = 2',
      'export const c = document.getElementById("root")!',
    ].join('\n'),
  }, {
    'no-silent-catch': { 'server/unrelated.mjs': 1 },
  })
  try {
    const res = runAstGuards({ rootDir: fx.dir, waiversPath: fx.waiversPath })
    assert.equal(res.ok, false)
    const rulesHit = new Set(res.failures.map(f => f.rule))
    assert.ok(rulesHit.has('no-inline-suppression'))
    assert.ok(rulesHit.has('no-silent-catch'))
    assert.ok(rulesHit.has('no-layer-violation'))
    assert.ok(rulesHit.has('no-ts-type-escape'))
    assert.ok(rulesHit.has('no-test-env-in-prod'))
    assert.ok(rulesHit.has('no-hotpath-sync-io'))
    assert.ok(res.ratchetWarnings.some(w => w.includes('server/unrelated.mjs')))
  } finally {
    fx.cleanup()
  }
})
