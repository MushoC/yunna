import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { startYunnaStack } from '../server/index.mjs'
import { API_PATHS, assertRouteResponse, matchApiRoute, sessionHandoffPath } from '../server/contracts/api-contract.mjs'
import { openHostDb } from '../server/core-db/host-db.mjs'
import { redactEgressText } from '../server/lib/egress-redact.mjs'
import { buildSessionHandoff } from '../server/projections/session-handoff.mjs'
import { callRecallTool, RECALL_TOOLS } from '../server/recall-mcp.mjs'

const start = Date.UTC(2026, 0, 1)
const id = 'pi:demo / 中文?'
const ev = (kind, ms, summary_text = null, attrs = {}, over = {}) => ({
  source_app: 'pi_cli', origin_host: 'book', source_kind: 'cli', project_id: 'Orbit', session_id: id,
  kind, ts_ms: start + ms, summary_text, attrs, ...over,
})
const guide = '请先只读核对当前分支与工作区现状，再继续推进'
const key = ['sk', 'redactionExample12345678901234'].join('-')
const clean = value => {
  const text = JSON.stringify(value)
  assert.ok(!text.includes(key))
  assert.doesNotMatch(text, /redactionExample|@example\.org|private[XYZ]|unauthorized|hidden-name|secret-body|do-not-copy/)
}

test('session handoff: HTTP and read-only MCP return the same scrubbed, session-specific prompt', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-handoff-'))
  const app = await startYunnaStack({
    homeDir: dir, yunnaHome: dir, hostId: 'book', port: 0, watch: false,
    probes: { networkPricing: false, allowSystemHostProbe: false },
  })
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const { hostDb, endpoint } = app
  const home = ['', 'Users', 'hidden-name', 'Projects', 'Orbit'].join('/')
  hostDb.appendEventsBatch([
    ev('turn.user', 0, 'Implement search', { git_branch: 'feature/search', title: 'Search dev@example.org', cwd: home }),
    ev('turn.assistant', 1, 'Started'),
    ev('turn.user', 2, 'Support Unicode', { worktree: home + '-wt-unicode' }),
    ev('tool.call', 3, 'read', { tool_name: 'read', file_path: home + '/src/一.ts', arguments: 'do-not-copy' }),
    ev('tool.result', 4, 'Cannot read password="privateX secret-body"', { isError: true }),
    ev('llm.call', 5, 'Bad key ' + key, {}, { status: 'error' }),
    ev('turn.assistant', 6, 'Ready GITHUB_TOKEN=privateY', { source_path: 'do-not-copy', apiKey: 'do-not-copy' }),
    ev('llm.call', 7, 'Codex token_count noise'),
    ev('llm.call', 8, 'Kimi usage.record noise'),
    ev('gov.check', 9, 'do-not-copy', {}, { status: 'error' }),
    ev('turn.assistant', 10, 'do-not-copy', {}, { session_id: 'other' }),
  ])
  const route = sessionHandoffPath(id)
  assert.equal(matchApiRoute('GET', route).params.sessionId, id)
  assert.equal(matchApiRoute('POST', route), null)
  const changes = () => hostDb.db.prepare('SELECT total_changes() AS n').get().n
  const before = changes()
  const response = await fetch(endpoint.url + route)
  assert.equal(response.status, 200)
  const packet = assertRouteResponse('sessions.handoff', await response.json())
  clean(packet)
  assert.equal(packet.goal, 'Search [REDACTED_EMAIL]')
  assert.deepEqual([packet.origin_host, packet.project_id, packet.source_app], ['book', 'Orbit', 'pi_cli'])
  assert.deepEqual([packet.started_ms, packet.last_ms, packet.git_branch, packet.worktree],
    [start, start + 8, 'feature/search', '~/Projects/Orbit-wt-unicode'])
  assert.deepEqual(packet.progress.map(p => p.ts_ms), [start + 6, start + 2, start + 1])
  assert.deepEqual(packet.errors.map(p => p.ts_ms), [start + 5, start + 4])
  assert.equal(packet.last_tool, 'read')
  assert.equal(packet.last_path, '~/Projects/Orbit/src/一.ts')
  assert.ok(packet.prompt.includes(guide))
  assert.match(packet.prompt, /近期错误.*REDACTED_SECRET/)
  assert.doesNotMatch(packet.prompt, /noise/)
  assert.equal(packet.truncated, false)
  const tool = RECALL_TOOLS.find(t => t.name === 'yunna_build_handoff')
  assert.equal(tool.annotations.readOnlyHint, true)
  const call = session_id => callRecallTool(tool.name, { session_id }, { dbPath: path.join(dir, 'host.db') })
  const mcp = call(id)
  clean(mcp)
  assert.equal(mcp.content[0].text, packet.prompt)
  assert.deepEqual(mcp.structuredContent, packet)
  const short = await (await fetch(endpoint.url + route + '?limit=1&max_chars=256')).json()
  assert.ok(short.truncated && short.prompt.length <= 256 && short.prompt.includes(guide))
  assert.equal(short.progress.length, 1)
  assert.equal((await fetch(endpoint.url + sessionHandoffPath('missing'))).status, 404)
  assert.equal(call('missing').isError, true)
  assert.equal(changes(), before)
  for (const bad of [{ prompt: '' }, { prompt: 'a'.repeat(4001) }, { progress: [{}] }, { errors: null }, { last_path: {} }, { last_ms: start - 1 }]) {
    assert.throws(() => assertRouteResponse('sessions.handoff', { ...packet, ...bad }), /YUNNA_CONTRACT_VIOLATION/)
  }
  const local = await fetch(endpoint.url + API_PATHS.events)
  const text = await local.text()
  assert.ok(!text.includes(key))
  assert.doesNotMatch(text, /privateX|privateY|@example.org/)
  const issued = await fetch(endpoint.url + API_PATHS.tailscalePair, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'hub' }),
  })
  assert.match((await issued.json()).sync_token, /^[a-f0-9]{48}$/)
})

test('handoff keeps newest progress, original intent, errors and Unicode boundaries through long histories', t => {
  const host = openHostDb({ dbPath: ':memory:', hostId: 'book' })
  t.after(() => host.close())
  host.appendEventsBatch([
    ev('session.start', 0, 'do-not-copy'),
    ev('turn.user', 1, 'Build search'),
    ev('tool.failed', 2, 'unavailable Authorization: Basic unauthorized'),
    ...Array.from({ length: 3200 }, (_, i) => ev('chat.assistant', i + 3, 'preview',
      { content: `step-${i} ` + '🧩'.repeat(286) + key + '🦊'.repeat(150) })),
    ev('llm.call', 3300, 'Kimi usage.record tokens'),
  ])
  host.db.exec('PRAGMA query_only = ON')
  for (const max_chars of [256, 351, 512, 1200, 4000, 9999]) {
    const payload = buildSessionHandoff(host.db, id, { max_chars, limit: 90 })
    assert.ok(payload.truncated && payload.prompt.length <= Math.min(max_chars, 4000))
    assert.equal(payload.goal, 'Build search')
    assert.equal(payload.progress.length, 12)
    assert.ok(payload.prompt.includes(guide) && payload.prompt.includes('step-3199'))
    assert.match(payload.prompt, /unavailable/)
    assert.doesNotMatch(payload.prompt, /step-0 /)
    assert.ok(payload.prompt.isWellFormed() && payload.progress.every(p => p.text.isWellFormed()))
    clean(payload)
  }
  const defaultPacket = buildSessionHandoff(host.db, id)
  assert.equal(defaultPacket.progress.length, 6)
  assert.ok(defaultPacket.prompt.length <= 4000)
})

test('handoff distinguishes an empty index entry, single turn, usage-only, deleted and absent sessions', t => {
  const db = openHostDb({ dbPath: ':memory:', hostId: 'book' })
  t.after(() => db.close())
  db.db.prepare(`INSERT INTO sessions_view(session_id,source_kind,source_app,origin_host,trace_id,started_ms,last_ms,state)
    VALUES ('empty','cli','codex_cli','book','trace',?,?, 'idle')`).run(start, start)
  const get = s => buildSessionHandoff(db.db, s)
  assert.equal(get('absent'), null)
  assert.match(get('empty').prompt, /未记录目标/)
  db.appendEventsBatch([ev('turn.user', 1, 'single goal'),
    ev('llm.call', 2, 'Codex token_count x', {}, { session_id: 'usage' }),
    ev('llm.call', 3, 'abc', { content: [{ type: 'image', data: 'do-not-copy' }] }, { session_id: 'media' })])
  assert.equal(get(id).goal, 'single goal')
  assert.deepEqual(get(id).progress, [])
  assert.deepEqual(get('usage').progress, [])
  assert.doesNotMatch(get('usage').prompt, /token_count/)
  clean(get('media'))
  assert.match(get('media').goal, /未记录目标/, 'an assistant answer is not a user request')
  db.appendEventsBatch([ev('session.deleted', 4)])
  assert.equal(get(id), null)
})

test('assignments, quoted credentials and JSON are scrubbed before truncation and stay idempotent', () => {
  const json = JSON.stringify({ token: 'privateX "privateY" secret-body', other: 'keep' })
  const sample = [json, 'GITHUB_TOKEN=privateZ', 'OPENAI_API_KEY=privateX', 'password="privateX secret-body"',
    'accessToken=Bearer unauthorized', "secret='privateY secret-body'", 'dev@example.org', key]
  for (const original of sample) {
    const scrubbed = redactEgressText(original).text
    clean(scrubbed)
    assert.equal(redactEgressText(scrubbed).text, scrubbed)
  }
  assert.equal(JSON.parse(redactEgressText(json).text).other, 'keep')
})
