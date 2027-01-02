import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createBuiltinCollectors, createCollectorRegistry, validateCollectorPlugin } from '../server/collectors/registry.mjs'

test('CollectorRegistry registers six built-in collectors and detects local roots safely', () => {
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
    assert.equal(detected.length, 6)

    const byId = Object.fromEntries(detected.map(d => [d.id, d]))
    assert.equal(byId.claude.found, true)
    assert.equal(byId.claude.enabled, true)
    assert.equal(byId.claude.roots[0].recentFiles, 1)

    assert.equal(byId.codex.found, true)
    assert.equal(byId.kimi.found, false)
    assert.equal(byId.pi.source_app, 'pi_cli')
    assert.equal(byId.antigravity.found, false)
    assert.equal(byId.grok.found, false)
    assert.equal(byId.grok.vendor, 'xai')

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

test('grokCollector reads meta.json + usage.json into deterministic llm.call events', async () => {
  const { buildGrokSessionEvents } = await import('../server/collectors/grok.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-grok-session-'))
  try {
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
      sessionId: 'g-test-1', title: 'Grok test session', workspacePaths: ['/Users/musho/Projects/yunna'],
    }))
    fs.writeFileSync(path.join(dir, 'usage.json'), JSON.stringify({
      sessionId: 'g-test-1',
      updatedAt: '2027-01-02T04:53:36.737Z',
      turns: [{
        turnNumber: 1, turnId: 'turn-1', endedAt: '2027-01-02T04:53:36.737Z',
        inputTokens: 1200, outputTokens: 250, cachedReadTokens: 300, cacheCreationTokens: 0, reasoningTokens: 100,
        primaryModelId: 'grok-4.7',
      }],
    }))
    const events = buildGrokSessionEvents(dir, { originHost: 'neuromage' })
    assert.equal(events.length, 1)
    assert.equal(events[0].session_id, 'grok:g-test-1')
    assert.equal(events[0].provider, 'xai')
    assert.equal(events[0].model, 'grok-4.7')
    assert.equal(events[0].tokens_in, 1200)
    assert.equal(events[0].tokens_out, 250)
    assert.equal(events[0].tokens_reasoning, 100)
    assert.equal(events[0].billing_source, 'subscription')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
