import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { openHostDb, randomSpanId, randomTraceId } from '../server/core-db/host-db.mjs'
import { deterministicSpanId } from '../server/lib/trace-ids.mjs'
import { ulid } from '../server/lib/ulid.mjs'
import { callRecallTool, RECALL_TOOLS } from '../server/recall-mcp.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MCP_BIN = path.resolve(__dirname, '../bin/yunna-recall-mcp.mjs')

test('Read-only recall MCP searches history without mutating DB and redacts secrets', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-mcp-'))
  const dbPath = path.join(tmpDir, 'host.db')
  const fakeKey = ['sk', 'proj', '1234567890abcdef1234567890'].join('-')
  const hostDb = openHostDb({ dbPath, hostId: 'local-dev' })
  try {
    const now = Date.now()
    hostDb.appendEventsBatch([
      {
        event_id: ulid(now),
        trace_id: randomTraceId(),
        span_id: randomSpanId(),
        source_kind: 'cli',
        source_app: 'claude_code',
        origin_host: 'local-dev',
        project_id: 'yunna',
        session_id: 'sess-recall-1',
        kind: 'turn.user',
        actor: 'user',
        status: 'ok',
        ts_ms: now,
        summary_text: `Investigate prompt cache hit rate drops with key ${fakeKey}`,
      },
    ])
  } finally {
    hostDb.close()
  }

  try {
    assert.ok(RECALL_TOOLS.length >= 4)
    const searchRes = callRecallTool('yunna_search_history', { query: 'cache hit rate' }, { dbPath })
    const serialized = typeof searchRes === 'string' ? searchRes : JSON.stringify(searchRes)
    assert.match(serialized, /cache hit rate/i)
    // Egress redactor must mask API keys
    assert.ok(!serialized.includes(fakeKey))
    assert.match(serialized, /\[REDACTED_SECRET\]/)

    // Verify stdio bin does not double-wrap tool results and preserves isError + yunna_* naming
    const inputLines = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'yunna_search_history', arguments: { query: 'cache hit rate' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'yunna_search_history', arguments: { query: '' } } }),
    ].join('\n') + '\n'
    const proc = spawnSync(process.execPath, [MCP_BIN], {
      input: inputLines,
      encoding: 'utf8',
      env: { ...process.env, YUNNA_HOST_DB: dbPath },
    })
    assert.equal(proc.status, 0, proc.stderr)
    const responses = proc.stdout.trim().split('\n').map(l => JSON.parse(l))
    assert.equal(responses.length, 2)
    assert.ok(Array.isArray(responses[0].result.content))
    assert.ok(!responses[0].result.content[0].text.startsWith('{\n  "content"'), 'MCP bin must not double-wrap result')
    assert.ok(!responses[0].result.content[0].text.includes(fakeKey))
    assert.equal(responses[1].result.isError, true, 'MCP bin must preserve isError on tool error')
    assert.match(responses[1].result.content[0].text, /yunna_search_history/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('opening an existing host.db sheds its unused indexes in place: same version, append-only rows, and recall still follows span links', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-index-'))
  const dbPath = path.join(tmpDir, 'host.db')
  const indexes = db => db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'trace_events' AND sql IS NOT NULL").all().map(r => r.name)
  try {
    let hostDb = openHostDb({ dbPath, hostId: 'local-dev' })
    const now = Date.now()
    const start = (id, at) => ({
      event_id: ulid(at), trace_id: randomTraceId(), span_id: deterministicSpanId(`session:${id}`), source_kind: 'cli', source_app: 'codex_cli',
      session_id: id, kind: 'session.start', actor: 'system', status: 'ok', ts_ms: at, summary_text: `session ${id}`,
    })
    hostDb.appendEventsBatch([start('codex:parent', now - 2_000), start('codex:child', now - 1_000)])
    hostDb.insertTraceLinks([{
      link_id: 'link-1', from_span_id: deterministicSpanId('session:codex:parent'), to_span_id: deterministicSpanId('session:codex:child'),
      trace_id: randomTraceId(), relation: 'forked_from', confidence: 'exact', evidence_json: '{}', created_ms: now,
    }])
    // What a database written by v0.1.0 still carries
    hostDb.db.exec(`CREATE INDEX idx_te_trace_span ON trace_events(trace_id, span_id);
      CREATE INDEX idx_te_origin_cursor ON trace_events(origin_host, origin_seq);
      CREATE INDEX idx_trace_events_span_id ON trace_events(span_id, session_id) WHERE span_id IS NOT NULL;
      DROP INDEX idx_te_session_span;`)
    hostDb.close()

    hostDb = openHostDb({ dbPath, hostId: 'local-dev' })
    const names = indexes(hostDb.db)
    assert.deepEqual(names.filter(n => ['idx_te_trace_span', 'idx_te_origin_cursor', 'idx_trace_events_span_id'].includes(n)), [])
    assert.ok(names.includes('idx_te_session_span') && names.includes('idx_te_source_ts'), 'fleet pins idx_te_source_ts by name')
    assert.equal(hostDb.db.prepare('PRAGMA user_version').get()?.user_version, 4)
    assert.throws(() => hostDb.db.exec("UPDATE trace_events SET status = 'error'"), /append|immutable|只增|DESK/i)
    assert.throws(() => hostDb.db.exec('DELETE FROM trace_events'), /append|immutable|只增|DESK/i)
    hostDb.close()

    assert.match(JSON.stringify(callRecallTool('yunna_get_topic_timeline', { id: 'codex:child' }, { dbPath })), /codex:parent 后（trace_link）/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
