import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createBuiltinCollectors, createCollectorRegistry, validateCollectorPlugin } from '../server/collectors/registry.mjs'

test('CollectorRegistry registers five built-in collectors and detects local roots safely', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-detect-'))
  try {
    // Only create Claude and Codex dirs in the fake home
    const claudeDir = path.join(tmpHome, '.claude', 'projects', 'demo')
    const codexDir = path.join(tmpHome, '.codex', 'sessions')
    fs.mkdirSync(claudeDir, { recursive: true })
    fs.mkdirSync(codexDir, { recursive: true })
    fs.writeFileSync(path.join(claudeDir, 'session1.jsonl'), '{"type":"user"}\n')

    const registry = createCollectorRegistry(createBuiltinCollectors())
    const detected = registry.detectAll({ homeDir: tmpHome })
    assert.equal(detected.length, 5)

    const byId = Object.fromEntries(detected.map(d => [d.id, d]))
    assert.equal(byId.claude.found, true)
    assert.equal(byId.claude.enabled, true)
    assert.equal(byId.claude.roots[0].recentFiles, 1)

    assert.equal(byId.codex.found, true)
    assert.equal(byId.kimi.found, false)
    assert.equal(byId.pi.source_app, 'pi_cli')
    assert.equal(byId.antigravity.found, false)

    // User can explicitly disable claude via enabledMap
    const overridden = registry.detectAll({ homeDir: tmpHome, enabledMap: { claude: false, codex: true } })
    const oById = Object.fromEntries(overridden.map(d => [d.id, d]))
    assert.equal(oById.claude.enabled, false)
    assert.equal(oById.codex.enabled, true)
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('CollectorRegistry allows registering a community JSONL collector plugin', () => {
  const registry = createCollectorRegistry([])
  const custom = {
    id: 'sample-cli',
    name: 'Sample CLI',
    vendor: 'custom',
    kind: 'jsonl',
    detect: () => ({ found: false, roots: [] }),
    normalizeLine: () => ({ events: [], links: [] }),
  }
  registry.register(custom)
  assert.equal(registry.get('sample-cli')?.name, 'Sample CLI')

  assert.throws(() => validateCollectorPlugin({ id: 'broken' }), /missing required string field/)
})
