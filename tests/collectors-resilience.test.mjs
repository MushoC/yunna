// Collector fault-tolerance regressions: incremental tailer, Claude / Codex / Kimi / agy / OTLP normalizers, registry commit order.
// Every fixture is synthetic: temp dirs under os.tmpdir() (removed in finally) or :memory: SQLite. Never touches real AI logs.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { createAgyTailer } from '../server/collectors/agy-tailer.mjs'
import { claudeCollector } from '../server/collectors/claude.mjs'
import { normalizeClaudeLine } from '../server/collectors/claude-normalizer.mjs'
import { codexCollector } from '../server/collectors/codex.mjs'
import { createCodexCollectorState, normalizeCodexLine } from '../server/collectors/codex-normalizer.mjs'
import { IncrementalFileTailer, normalizeSourcePath } from '../server/collectors/incremental-tailer.mjs'
import { kimiCollector } from '../server/collectors/kimi.mjs'
import { ingestNormalized } from '../server/collectors/normalizers-common.mjs'
import { normalizeKimiLine } from '../server/collectors/normalizers.mjs'
import { normalizeOtlpTracesPayload } from '../server/collectors/otlp-normalizer.mjs'
import { createCollectorRegistry, startCollectorManager } from '../server/collectors/registry.mjs'
import { openHostDb } from '../server/core-db/host-db.mjs'
import { startYunnaStack } from '../server/index.mjs'
import { ULID_RE, ulidDeterministic } from '../server/lib/ulid.mjs'

const MAX_DATE_MS = 8.64e15
const T0 = Date.parse('2026-01-01T00:00:00.000Z')
const EXTREME_TIMESTAMPS = [undefined, null, '', 'not-a-date', 'NaN', 'Infinity', -5, 0, '1960-01-01T00:00:00Z', 1e17, 1e300, true, [1], { t: 1 }]

async function withTmpDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  try {
    return await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// Every read path the board / sync / recall uses must still work (a single unsafe integer makes node:sqlite throw on read)
function assertDbReadable(hostDb) {
  hostDb.db.prepare('SELECT * FROM trace_events').all()
  hostDb.db.prepare('SELECT * FROM usage_daily_rollup').all()
  hostDb.db.prepare('SELECT * FROM session_model_usage').all()
  hostDb.querySessionsView({ state: 'all' })
}

const isValidTs = ts => Number.isSafeInteger(ts) && ts > 0 && ts <= MAX_DATE_MS

// ---------------------------------------------------------------- incremental tailer

test('tailer: half line waits for its newline; CRLF / BOM / blank lines and a 4-byte char across the 1 KiB chunk edge stay intact', async () => {
  await withTmpDir('yunna-tail-', async dir => {
    const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'resilience-host' })
    try {
      const tailer = new IncrementalFileTailer({ hostDb, collectorId: 'resilience', chunkBytes: 1024 })
      assert.equal(tailer.chunkBytes, 1024)
      const file = path.join(dir, 'a.jsonl')
      const first = '﻿{"n":1}\r\n'
      // 😀 (4 bytes in UTF-8) starts 2 bytes before the 1024 chunk boundary
      const pad = 'x'.repeat(1022 - Buffer.byteLength(first) - Buffer.byteLength('{"t":"'))
      fs.writeFileSync(file, `${first}{"t":"${pad}😀中"}\n\n   \n{"n":`)
      const partialAt = fs.statSync(file).size - Buffer.byteLength('{"n":')

      let res = await tailer.tailFile(file)
      const texts = res.lines.map(l => l.text)
      assert.deepEqual(texts.slice(2), ['', '   '])
      assert.equal(texts[0], '﻿{"n":1}', 'CR is trimmed; BOM is left for the JSON line parser to trim')
      assert.equal(JSON.parse(texts[1]).t, `${pad}😀中`)
      assert.equal(texts[1].includes('�'), false, 'multi-byte char split by the chunk edge must not decode as U+FFFD')
      assert.equal(res.byteOffset, partialAt, 'half line must not advance byte_offset')
      const bomEvent = normalizeClaudeLine(`﻿${JSON.stringify({ type: 'user', sessionId: 's', uuid: 'u', timestamp: '2026-01-01T00:00:00Z', message: { content: 'hi' } })}`, {})
      assert.equal(bomEvent.events.length, 1, 'BOM-prefixed first line still parses')

      res = await tailer.tailFile(file)
      assert.equal(res.linesRead, 0)
      assert.equal(res.byteOffset, partialAt)

      fs.appendFileSync(file, '2}\n')
      res = await tailer.tailFile(file)
      assert.deepEqual(res.lines.map(l => l.text), ['{"n":2}'], 'completed line is read exactly once')
      assert.equal(res.byteOffset, fs.statSync(file).size)
      res = await tailer.tailFile(file)
      assert.equal(res.status, 'unchanged')
      assert.equal(res.linesRead, 0)
    } finally {
      hostDb.close()
    }
  })
})

test('tailer: oversized lines are skipped once with their position, the cursor moves past them, an unterminated oversized tail waits', async () => {
  await withTmpDir('yunna-tail-big-', async dir => {
    const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'resilience-host' })
    try {
      const tailer = new IncrementalFileTailer({ hostDb, collectorId: 'resilience', chunkBytes: 1024, maxLineBytes: 4096 })
      const file = path.join(dir, 'big.jsonl')
      const head = `{"ok":1}\n{"big":"${'y'.repeat(5000)}"}\n{"ok":2}\n`
      fs.writeFileSync(file, `${head}{"tail":"${'z'.repeat(5000)}`)
      const skipped = []
      const onOversizedLine = meta => { skipped.push({ lineNo: meta.lineNo, byteOffset: meta.byteOffset }) }

      let res = await tailer.tailFile(file, { onOversizedLine, collectLines: true })
      assert.deepEqual(res.lines.map(l => l.text), ['{"ok":1}', '{"ok":2}'])
      assert.deepEqual(skipped, [{ lineNo: 2, byteOffset: 9 }])
      assert.equal(res.byteOffset, Buffer.byteLength(head), 'unterminated oversized tail is not consumed')

      skipped.length = 0
      fs.appendFileSync(file, '"}\n{"ok":3}\n')
      res = await tailer.tailFile(file, { onOversizedLine, collectLines: true })
      assert.deepEqual(res.lines.map(l => l.text), ['{"ok":3}'])
      assert.deepEqual(skipped, [{ lineNo: 4, byteOffset: Buffer.byteLength(head) }])
      assert.equal(res.byteOffset, fs.statSync(file).size)
      assert.equal(res.lineNo, 5)
    } finally {
      hostDb.close()
    }
  })
})

test('tailer: same-inode rewrite that is shorter, equal-length (newer mtime) or longer re-reads from byte 0', async () => {
  await withTmpDir('yunna-tail-rewrite-', async dir => {
    const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'resilience-host' })
    try {
      const tailer = new IncrementalFileTailer({ hostDb, collectorId: 'resilience' })
      const file = path.join(dir, 'k.jsonl')
      fs.writeFileSync(file, '{"v":1}\n{"v":2}\n')
      await tailer.tailFile(file)

      fs.writeFileSync(file, '{"v":9}\n')
      let res = await tailer.tailFile(file)
      assert.equal(res.status, 'truncated')
      assert.deepEqual(res.lines.map(l => l.text), ['{"v":9}'])

      fs.writeFileSync(file, '{"v":8}\n')
      const st = fs.statSync(file)
      fs.utimesSync(file, st.atime, new Date(st.mtimeMs + 5_000))
      res = await tailer.tailFile(file)
      assert.equal(res.status, 'truncated')
      assert.deepEqual(res.lines.map(l => l.text), ['{"v":8}'])

      fs.writeFileSync(file, '{"v":7}\n{"v":6}\n')
      res = await tailer.tailFile(file)
      assert.equal(res.status, 'truncated')
      assert.deepEqual(res.lines.map(l => l.text), ['{"v":7}', '{"v":6}'])
    } finally {
      hostDb.close()
    }
  })
})

test('tailer: .jsonl.zst keeps its last line even without a trailing newline; corrupt / truncated / over-limit archives fail without a cursor', async () => {
  await withTmpDir('yunna-tail-zst-', async dir => {
    const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'resilience-host' })
    try {
      const tailer = new IncrementalFileTailer({ hostDb, collectorId: 'resilience' })
      const cursorOf = file => hostDb.getCollectorCursor('resilience', normalizeSourcePath(file))

      const ok = path.join(dir, 'rollout-ok.jsonl.zst')
      fs.writeFileSync(ok, zlib.zstdCompressSync(Buffer.from('{"z":1}\n{"z":2}')))
      let res = await tailer.tailFile(ok)
      assert.deepEqual(res.lines.map(l => l.text), ['{"z":1}', '{"z":2}'], 'a compressed file never grows: its unterminated last line is complete')
      res = await tailer.tailFile(ok)
      assert.equal(res.status, 'unchanged')

      const corrupt = path.join(dir, 'rollout-corrupt.jsonl.zst')
      fs.writeFileSync(corrupt, Buffer.from('definitely not zstd'))
      await assert.rejects(tailer.tailFile(corrupt))
      assert.equal(cursorOf(corrupt), null)

      const full = zlib.zstdCompressSync(Buffer.from(Array.from({ length: 3000 }, (_, i) => `{"n":${i}}`).join('\n') + '\n'))
      const truncated = path.join(dir, 'rollout-truncated.jsonl.zst')
      fs.writeFileSync(truncated, full.subarray(0, Math.floor(full.length / 2)))
      await assert.rejects(tailer.tailFile(truncated))
      assert.equal(cursorOf(truncated), null)

      const bomb = path.join(dir, 'rollout-bomb.jsonl.zst')
      fs.writeFileSync(bomb, full)
      await assert.rejects(tailer.tailFile(bomb, { maxDecompressedBytes: 100 }), { code: 'DESK_TAILER_DECOMPRESSED_TOO_LARGE' })
      assert.equal(cursorOf(bomb), null)
    } finally {
      hostDb.close()
    }
  })
})

test('tailer: corrupt or oversized parser_state_json fails loudly and never moves the cursor', async () => {
  await withTmpDir('yunna-tail-state-', async dir => {
    const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'resilience-host' })
    try {
      const tailer = new IncrementalFileTailer({ hostDb, collectorId: 'resilience' })
      const file = path.join(dir, 'p.jsonl')
      fs.writeFileSync(file, '{"p":1}\n')
      await tailer.tailFile(file)
      hostDb.db.prepare("UPDATE collector_cursors SET parser_state_json = '{broken' WHERE collector_id = 'resilience'").run()
      fs.appendFileSync(file, '{"p":2}\n')
      await assert.rejects(tailer.tailFile(file), { code: 'DESK_CURSOR_STATE_CORRUPT' })
      assert.equal(hostDb.getCollectorCursor('resilience', normalizeSourcePath(file)).byte_offset, 8)

      const bloated = path.join(dir, 'q.jsonl')
      fs.writeFileSync(bloated, '{"q":1}\n')
      await assert.rejects(
        tailer.tailFile(bloated, { onLine: (_line, meta) => { meta.parserState.blob = 'x'.repeat(3000) } }),
        { code: 'DESK_CURSOR_STATE_TOO_LARGE' },
      )
      assert.equal(hostDb.getCollectorCursor('resilience', normalizeSourcePath(bloated)), null)
    } finally {
      hostDb.close()
    }
  })
})

// ---------------------------------------------------------------- registry: cursor vs. event commit order

function writeClaudeProject(home, name, lines) {
  const dir = path.join(home, '.claude', 'projects', '-srv-demo')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  fs.writeFileSync(file, lines.join(''))
  return file
}

const claudeUser = (uuid, ts, text, extra = {}) => `${JSON.stringify({ type: 'user', sessionId: 'sess-a', uuid, ...(ts === undefined ? {} : { timestamp: ts }), cwd: '/srv/demo', message: { content: text }, ...extra })}\n`

test('registry: a failed write of the last event batch must not advance the cursor (retry ingests every line)', async () => {
  await withTmpDir('yunna-registry-atomic-', async home => {
    const file = writeClaudeProject(home, 'sess-a.jsonl', [1, 2, 3].map(i => claudeUser(`u${i}`, new Date(T0 + i).toISOString(), `hello ${i}`)))
    const hostDb = openHostDb({ dbPath: path.join(home, 'host.db'), hostId: 'resilience-host' })
    let failNext = true
    const flakyDb = {
      ...hostDb,
      appendEventsBatch(events) {
        if (failNext) {
          failNext = false
          throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' })
        }
        return hostDb.appendEventsBatch(events)
      },
    }
    const count = () => hostDb.db.prepare("SELECT COUNT(*) AS n FROM trace_events WHERE source_app = 'claude_code'").get().n
    const manager = startCollectorManager({ registry: createCollectorRegistry([claudeCollector]), hostDb: flakyDb, hostId: 'resilience-host', homeDir: home, watch: false })
    const warn = console.warn
    console.warn = () => {}
    try {
      await manager.bootstrap()
      assert.equal(count(), 0)
      const cursor = hostDb.getCollectorCursor('yunna-jsonl-tailer', normalizeSourcePath(file))
      assert.ok(!cursor || cursor.byte_offset === 0, 'cursor must stay put while its events are not durable')
      await manager.bootstrap()
      assert.equal(count(), 3, 'retry must ingest every line')
    } finally {
      console.warn = warn
      await manager.close()
      hostDb.close()
    }
  })
})

test('registry: a log its writer keeps open is read while it grows, and Codex / Kimi sessions get their own titles', async () => {
  await withTmpDir('yunna-open-log-', async dir => {
    const home = fs.realpathSync(dir)
    const codexId = '01990000-0000-7000-8000-000000000001'
    const kimiSession = 'session_00000000-0000-4000-8000-000000000002'
    const codexDir = path.join(home, '.codex', 'sessions', '2026', '01', '01')
    const kimiDir = path.join(home, '.kimi-code', 'sessions', 'ws', kimiSession)
    fs.mkdirSync(codexDir, { recursive: true })
    fs.mkdirSync(path.join(kimiDir, 'agents', 'main'), { recursive: true })
    fs.writeFileSync(path.join(home, '.codex', 'session_index.jsonl'), `${JSON.stringify({ id: codexId, thread_name: 'Codex title' })}\n`)
    fs.writeFileSync(path.join(kimiDir, 'state.json'), JSON.stringify({ title: 'Kimi title' }))
    fs.writeFileSync(path.join(kimiDir, 'agents', 'main', 'wire.jsonl'), `${JSON.stringify({ type: 'usage.record', time: Date.now(), model: 'kimi-code/k2', usage: { inputOther: 3, output: 2 } })}\n`)

    const fd = fs.openSync(path.join(codexDir, `rollout-2026-01-01T00-00-00-${codexId}.jsonl`), 'a')
    const write = (type, payload) => fs.writeSync(fd, `${JSON.stringify({ timestamp: new Date().toISOString(), type, payload })}\n`)
    const tokens = n => ({ input_tokens: n, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: n + 1 })
    write('session_meta', { id: codexId, cwd: '/work/demo' })
    write('turn_context', { model: 'gpt-5' })

    const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'resilience-host' })
    const manager = startCollectorManager({ registry: createCollectorRegistry([codexCollector, kimiCollector]), hostDb, hostId: 'resilience-host', homeDir: home })
    try {
      manager.startWatchers()
      await manager.bootstrap()
      write('event_msg', { type: 'token_count', info: { total_token_usage: tokens(10), last_token_usage: tokens(10) } })
      const calls = hostDb.db.prepare("SELECT COUNT(*) AS n FROM trace_events WHERE source_app = 'codex_cli' AND kind = 'llm.call'")
      for (let i = 0; i < 60 && calls.get().n === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 50))
      assert.equal(calls.get().n, 1, 'the call is visible although the writer has not closed the file')
      assert.deepEqual(hostDb.db.prepare('SELECT source_app, title FROM sessions_view ORDER BY source_app').all().map(row => ({ ...row })), [
        { source_app: 'codex_cli', title: 'Codex title' }, { source_app: 'kimi_cli', title: 'Kimi title' },
      ])
    } finally {
      fs.closeSync(fd)
      await manager.close()
      hostDb.close()
    }
  })
})

test('registry: malformed / non-object / extreme-value Claude lines are skipped or neutralised, the DB stays readable and re-reads add nothing', async () => {
  await withTmpDir('yunna-registry-malformed-', async home => {
    const assistant = (uuid, ts, msgId, usage, extra = {}) => `${JSON.stringify({
      type: 'assistant', sessionId: 'sess-a', uuid, timestamp: ts, requestId: `req-${msgId}`, cwd: '/srv/demo',
      message: { id: msgId, model: 'claude-sonnet-x', usage, content: [{ type: 'text', text: `answer ${msgId} \u0000 nul \ud800 lone` }] },
      ...extra,
    })}\n`
    const file = writeClaudeProject(home, 'sess-a.jsonl', [
      `﻿${claudeUser('u1', new Date(T0).toISOString(), 'hello world').replace('\n', '\r\n')}`,
      'null\n', '[]\n', '42\n', '"just a string"\n', 'true\n', '{"type":"user","sessionId":"sess-a"\n', '\n', '   \n',
      assistant('u2', new Date(T0 + 1).toISOString(), 'm-bad', {
        input_tokens: 2 ** 53 + 2, output_tokens: -5, cache_read_input_tokens: 1e300, cache_creation_input_tokens: [7],
      }, { costUSD: -1, durationMs: 1e300 }),
      assistant('u3', new Date(T0 + 2).toISOString(), 'm-ok', { input_tokens: 10, output_tokens: 3 }),
      `${JSON.stringify({ type: 'assistant', sessionId: 'sess-a', uuid: 'u4', timestamp: new Date(T0 + 3).toISOString(), message: { model: 123, content: { not: 'an array' } } })}\n`,
      claudeUser('u5', undefined, 'no timestamp here'),
      '{"type":"user","sessionId":"sess-a","uuid":"u6"',
    ])
    const hostDb = openHostDb({ dbPath: path.join(home, 'host.db'), hostId: 'resilience-host' })
    const manager = startCollectorManager({ registry: createCollectorRegistry([claudeCollector]), hostDb, hostId: 'resilience-host', homeDir: home, watch: false })
    const warn = console.warn
    console.warn = () => {}
    try {
      await manager.bootstrap()
      assertDbReadable(hostDb)
      assert.ok(hostDb.searchEventsFts('answer').length >= 1)
      const rows = hostDb.db.prepare("SELECT kind, ts_ms, tokens_in, tokens_out, tokens_cache_rd, tokens_cache_wr, cost_usd, duration_ms, json_extract(attrs_json, '$.message_id') AS mid FROM trace_events WHERE source_app = 'claude_code' ORDER BY seq").all()
      assert.deepEqual(rows.map(r => r.kind), ['turn.user', 'llm.call', 'llm.call', 'turn.assistant', 'turn.user'])
      const bad = rows.find(r => r.mid === 'm-bad')
      assert.deepEqual(
        [bad.tokens_in, bad.tokens_out, bad.tokens_cache_rd, bad.tokens_cache_wr, bad.cost_usd],
        [null, null, null, null, null],
        'unsafe / negative / non-numeric counters must not reach STRICT INTEGER columns or the ledgers',
      )
      assert.equal(bad.duration_ms, 1, 'an absurd native durationMs is ignored, the usual inferred gap (user turn -> call) applies')
      assert.ok(rows.every(r => isValidTs(r.ts_ms)))
      const usage = hostDb.db.prepare("SELECT SUM(tokens_in) AS tin, SUM(tokens_out) AS tout FROM usage_daily_rollup WHERE source_app = 'claude_code'").get()
      assert.deepEqual([usage.tin, usage.tout], [10, 3])
      const cursor = hostDb.getCollectorCursor('yunna-jsonl-tailer', normalizeSourcePath(file))
      assert.equal(cursor.byte_offset, fs.statSync(file).size - Buffer.byteLength('{"type":"user","sessionId":"sess-a","uuid":"u6"'))

      // Lose the cursor and re-read the whole file: deterministic event_ids (even for the line without a timestamp) add nothing
      const before = rows.length
      hostDb.db.prepare('DELETE FROM collector_cursors').run()
      await manager.bootstrap()
      assert.equal(hostDb.db.prepare("SELECT COUNT(*) AS n FROM trace_events WHERE source_app = 'claude_code'").get().n, before)
    } finally {
      console.warn = warn
      await manager.close()
      hostDb.close()
    }
  })
})

// ---------------------------------------------------------------- timestamps & deterministic IDs

test('ulidDeterministic: negative / fractional / NaN / Infinity / beyond-48-bit times still give a well-formed ULID; valid times keep their IDs', () => {
  assert.equal(ulidDeterministic('codex:token:s:1700000000000:x', 1_700_000_000_000), '01HF7YAT00N0QD2WPFPJPNHJAV')
  assert.equal(ulidDeterministic('seed', 0), '000000000036S5GNQ1R58CN0TC')
  for (const ms of [-1, -1e15, 1.5, Number.NaN, Infinity, -Infinity, 2 ** 48, 2 ** 60, 1e300]) {
    const id = ulidDeterministic('seed', ms)
    assert.match(id, ULID_RE, `ms=${ms}`)
    assert.ok(id[0] <= '7', `48-bit ULID time overflow for ms=${ms}: ${id}`)
  }
})

test('Claude / Codex: missing or extreme timestamps give a stable, well-formed event_id and an in-range ts_ms', () => {
  const claudeLine = ts => JSON.stringify({
    type: 'assistant', sessionId: 's1', uuid: 'u1', requestId: 'r1', ...(ts === undefined ? {} : { timestamp: ts }),
    message: { id: 'm1', model: 'claude-x', usage: { input_tokens: 10, output_tokens: 5 }, content: 'hi' },
  })
  assert.equal(normalizeClaudeLine(claudeLine('2026-01-01T00:00:00.000Z'), { parserState: {} }).events[0].event_id, '01KDVDNA00HR6SWY8ZCY9FF6AJ')
  const codexLine = ts => JSON.stringify({
    ...(ts === undefined ? {} : { timestamp: ts }), type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, output_tokens: 10 }, last_token_usage: { input_tokens: 100, output_tokens: 10 } } },
  })
  for (const ts of EXTREME_TIMESTAMPS) {
    const label = `timestamp=${JSON.stringify(ts)}`
    const a = normalizeClaudeLine(claudeLine(ts), { nowMs: T0, parserState: {} }).events[0]
    const b = normalizeClaudeLine(claudeLine(ts), { nowMs: T0 + 60_000, parserState: {} }).events[0]
    assert.equal(a.event_id, b.event_id, `claude ${label}`)
    assert.match(a.event_id, ULID_RE, `claude ${label}`)
    assert.ok(isValidTs(a.ts_ms), `claude ${label} ts_ms=${a.ts_ms}`)

    const c = normalizeCodexLine(codexLine(ts), createCodexCollectorState({ sessionId: 'x' }), { nowMs: T0 }).events[0]
    const d = normalizeCodexLine(codexLine(ts), createCodexCollectorState({ sessionId: 'x' }), { nowMs: T0 + 60_000 }).events[0]
    assert.equal(c.event_id, d.event_id, `codex ${label}`)
    assert.match(c.event_id, ULID_RE, `codex ${label}`)
    assert.ok(isValidTs(c.ts_ms), `codex ${label} ts_ms=${c.ts_ms}`)
  }
})

test('Claude / Codex / Kimi: unsafe, negative or non-numeric counters become null instead of poisoning the DB', async () => {
  const claude = normalizeClaudeLine(JSON.stringify({
    type: 'assistant', sessionId: 's1', uuid: 'u1', requestId: 'r1', timestamp: '2026-01-01T00:00:00Z', durationMs: -10, costUSD: 'NaN',
    message: { id: 'm1', model: 'claude-x', usage: { input_tokens: '12', output_tokens: true, cache_read_input_tokens: 2 ** 63, cache_creation_input_tokens: { n: 1 } }, content: 'x' },
  }), { parserState: {} }).events[0]
  assert.deepEqual([claude.tokens_in, claude.tokens_out, claude.tokens_cache_rd, claude.tokens_cache_wr, claude.duration_ms, claude.cost_usd], [12, null, null, null, null, null])

  const codex = normalizeCodexLine(JSON.stringify({
    timestamp: '2026-01-01T00:00:00Z', type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1e300, output_tokens: -4, reasoning_output_tokens: 2 ** 53 } } },
  }), createCodexCollectorState({ sessionId: 'x' }), {}).events[0]
  assert.deepEqual([codex.tokens_in, codex.tokens_out, codex.tokens_reasoning], [null, null, null])

  const kimiPath = path.join(os.tmpdir(), 'kimi-sessions', 'session_00000000-0000-4000-8000-000000000000', 'agents', 'main', 'wire.jsonl')
  const kimi = (time, usage) => normalizeKimiLine(JSON.stringify({ type: 'usage.record', time, model: 'kimi-code/k2', usage }), { sourcePath: kimiPath })
  for (const time of [null, '', -1, 0, 1e300, 'soon', true, [5]]) {
    assert.equal(kimi(time, { inputOther: 1, output: 1 }).events.length, 0, `kimi time=${JSON.stringify(time)} must not produce a 1970 / garbage-ID event`)
  }
  const k = kimi(T0, { inputOther: -5, output: 2 ** 60, inputCacheRead: 7, inputCacheCreation: 3 }).events[0]
  assert.deepEqual([k.tokens_in, k.tokens_out, k.tokens_cache_rd, k.tokens_cache_wr], [0, 0, 7, 3])
  assert.match(k.event_id, ULID_RE)

  const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'resilience-host' })
  try {
    ingestNormalized(hostDb, { events: [claude, codex, k] })
    assertDbReadable(hostDb)
  } finally {
    hostDb.close()
  }
})

test('Codex: arbitrary total_token_usage content is not copied into the 2 KB cursor state', () => {
  const parserState = {}
  const state = createCodexCollectorState({ sessionId: 'x' })
  normalizeCodexLine(JSON.stringify({
    timestamp: '2026-01-01T00:00:00Z', type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { note: 'n'.repeat(4096) } } },
  }), state, { parserState })
  assert.ok(Buffer.byteLength(JSON.stringify(parserState)) < 2048, 'cursor parser state must stay under the 2 KB budget')
})

// ---------------------------------------------------------------- OTLP

const otlpBody = (span, resourceAttrs = []) => ({
  resourceSpans: [{
    resource: { attributes: resourceAttrs },
    scopeSpans: [{ spans: [{ traceId: 'ab'.repeat(16), spanId: 'cd'.repeat(8), name: 'call', ...span }] }],
  }],
})
const sv = (key, stringValue) => ({ key, value: { stringValue } })
const iv = (key, intValue) => ({ key, value: { intValue } })

test('OTLP: bad / missing span times, unsafe counters and non-string or empty provider/model/kind keep ledger semantics and IDs stable', () => {
  const nanosOf = ms => String(BigInt(ms) * 1_000_000n)
  const START_NS = nanosOf(T0)
  const one = (span, nowMs = T0) => normalizeOtlpTracesPayload(otlpBody(span), { nowMs }).events[0]

  for (const start of [undefined, null, '', '0', '-5000000', 'garbage', 1.5, '99999999999999999999999999']) {
    const a = one({ startTimeUnixNano: start, endTimeUnixNano: '1' }, T0)
    const b = one({ startTimeUnixNano: start, endTimeUnixNano: '1' }, T0 + 60_000)
    assert.equal(a.event_id, b.event_id, `retrying a span with startTimeUnixNano=${JSON.stringify(start)} must be idempotent`)
    assert.match(a.event_id, ULID_RE)
    assert.ok(isValidTs(a.ts_ms), `start=${JSON.stringify(start)} ts_ms=${a.ts_ms}`)
    assert.equal(a.duration_ms, null)
  }
  assert.equal(one({ startTimeUnixNano: START_NS, endTimeUnixNano: 'garbage' }).duration_ms, null, 'unreadable end time is unknown, not a 0 ms call')
  assert.equal(one({ startTimeUnixNano: START_NS, endTimeUnixNano: nanosOf(T0 - 1) }).duration_ms, null)
  assert.equal(one({ startTimeUnixNano: START_NS, endTimeUnixNano: nanosOf(T0 + 250) }).duration_ms, 250)

  const counters = one({
    spanId: '11'.repeat(8), startTimeUnixNano: START_NS,
    attributes: [
      sv('gen_ai.system', 'anthropic'), iv('gen_ai.usage.input_tokens', '10000000000000000'), { key: 'gen_ai.usage.output_tokens', value: { boolValue: true } },
      iv('gen_ai.usage.reasoning_tokens', '-50'), { key: 'yunna.cost_usd', value: { doubleValue: -3 } },
    ],
  })
  assert.deepEqual([counters.tokens_in, counters.tokens_out, counters.tokens_reasoning, counters.cost_usd], [null, null, null, null])

  const emptySystem = one({
    spanId: '22'.repeat(8), startTimeUnixNano: START_NS,
    attributes: [sv('gen_ai.system', ''), sv('gen_ai.response.model', ''), sv('gen_ai.request.model', 'gpt-4o'), iv('gen_ai.usage.input_tokens', '1000'), iv('gen_ai.usage.cache_read.input_tokens', '800')],
  })
  assert.equal(emptySystem.provider, 'openai', 'empty gen_ai.system must not block provider inference from the model')
  assert.equal(emptySystem.model, 'gpt-4o')
  assert.equal(emptySystem.tokens_in, 200, 'OpenAI inclusive input must still be netted against cache reads')
  assert.equal(JSON.parse(emptySystem.attrs_json)['yunna.cache_norm'], 'deducted_inclusive_input')

  const odd = one({
    spanId: '33'.repeat(8), startTimeUnixNano: START_NS,
    attributes: [
      { key: 'gen_ai.system', value: { intValue: '5' } }, { key: 'gen_ai.response.model', value: { kvlistValue: { values: [sv('a', 'b')] } } },
      sv('yunna.kind', ''), sv('yunna.source_app', ''), sv('yunna.source_kind', ''),
    ],
  })
  assert.equal(odd.provider, null)
  assert.equal(odd.model, null)
  assert.ok(odd.kind && odd.source_app && odd.source_kind, 'empty yunna.* overrides fall back instead of failing the whole batch')

  const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'resilience-host' })
  try {
    assert.equal(ingestNormalized(hostDb, { events: [counters, emptySystem, odd] }).events.inserted, 3)
    assertDbReadable(hostDb)
  } finally {
    hostDb.close()
  }
})

test('OTLP: malformed payloads (deep nesting, missing ids, non-object) fail as YUNNA_OTLP_PAYLOAD_INVALID with HTTP 400 semantics', () => {
  let deep = { stringValue: 'leaf' }
  for (let i = 0; i < 5_000; i += 1) deep = { arrayValue: { values: [deep] } }
  const cases = [
    otlpBody({ startTimeUnixNano: '1', attributes: [{ key: 'deep', value: deep }] }),
    otlpBody({ traceId: '' }),
    { resourceSpans: 'nope' },
    null,
  ]
  for (const body of cases) {
    assert.throws(() => normalizeOtlpTracesPayload(body, {}), err => err.code === 'YUNNA_OTLP_PAYLOAD_INVALID' && err.status === 400)
  }
})

test('OTLP over HTTP: malformed payload answers 400, retried spans are idempotent, extreme values keep the board readable', async () => {
  await withTmpDir('yunna-otlp-http-', async dir => {
    const fakeHome = path.join(dir, 'home')
    fs.mkdirSync(fakeHome)
    const stack = await startYunnaStack({
      yunnaHome: path.join(dir, 'yunna'), homeDir: fakeHome, hostId: 'otlp-host', port: 0, bindHost: '127.0.0.1', watch: false,
      probes: { networkPricing: false, allowSystemHostProbe: false, probeTailscale: async () => ({ available: false, running: false, reason: 'probe_disabled_in_test', self: null, peers: [], suggested_hub_urls: [] }) },
    })
    const post = async body => {
      const res = await fetch(`${stack.endpoint.url}/v1/traces`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      return { status: res.status, data: await res.json() }
    }
    try {
      const bad = await post({ resourceSpans: [{ scopeSpans: [{ spans: [{ spanId: 'cd'.repeat(8) }] }] }] })
      assert.equal(bad.status, 400)
      assert.equal(bad.data.code, 'YUNNA_OTLP_PAYLOAD_INVALID')

      const noStart = otlpBody({ attributes: [sv('gen_ai.system', 'openai'), iv('gen_ai.usage.output_tokens', '7')] })
      assert.equal((await post(noStart)).data.ingested_events, 1)
      assert.equal((await post(noStart)).data.ingested_events, 0, 'exporter retry of a span without start time must not double count')

      const extreme = otlpBody({
        spanId: 'ef'.repeat(8), startTimeUnixNano: '99999999999999999999999999',
        attributes: [sv('gen_ai.system', 'openai'), iv('gen_ai.usage.input_tokens', '10000000000000000'), iv('gen_ai.usage.output_tokens', '9223372036854775807')],
      })
      assert.equal((await post(extreme)).status, 200)
      for (const route of ['/api/v1/events?limit=50', '/api/v1/sessions', '/api/v1/usage/summary?days=30']) {
        const res = await fetch(`${stack.endpoint.url}${route}`)
        assert.equal(res.status, 200, `${route} must stay readable`)
      }
    } finally {
      await stack.close()
    }
  })
})

// ---------------------------------------------------------------- Antigravity (agy) SQLite + protobuf

const varint = n => {
  const out = []
  let v = BigInt(n)
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) b |= 0x80
    out.push(b)
  } while (v > 0n)
  return Buffer.from(out)
}
const pbVarint = (field, n) => Buffer.concat([varint(field * 8), varint(n)])
const pbBytes = (field, payload) => {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8')
  return Buffer.concat([varint(field * 8 + 2), varint(body.length), body])
}
const agyStep = ({ sec, input, output, callId }) => Buffer.concat([
  pbBytes(1, Buffer.concat([pbVarint(1, sec), pbVarint(2, 0)])),
  pbBytes(9, Buffer.concat([pbVarint(1, 1), pbVarint(2, input), pbVarint(3, output), pbVarint(5, 0), pbBytes(7, callId)])),
])

function writeAgyRoot(root, conversations) {
  fs.mkdirSync(path.join(root, 'conversations'), { recursive: true })
  const summaries = new DatabaseSync(path.join(root, 'conversation_summaries.db'))
  try {
    summaries.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, parent_conversation_id TEXT, last_user_input_time TEXT)')
    for (const conv of conversations) {
      summaries.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(conv.id, 'title', 'preview', 1, conv.lastModified, '[]', null, conv.lastModified)
      const dbFile = path.join(root, 'conversations', `${conv.id}.db`)
      if (conv.raw) fs.writeFileSync(dbFile, conv.raw)
      if (!conv.steps) continue
      const cdb = new DatabaseSync(dbFile)
      try {
        cdb.exec('CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB, metadata BLOB); CREATE TABLE gen_metadata (data BLOB)')
        cdb.prepare('INSERT INTO gen_metadata VALUES (?)').run(Buffer.concat([pbBytes(1, pbBytes(4, pbVarint(1, 1))), pbBytes(3, pbBytes(28, 'gemini-x'))]))
        conv.steps.forEach((meta, idx) => cdb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(idx, 15, Buffer.alloc(0), meta))
      } finally {
        cdb.close()
      }
    }
  } finally {
    summaries.close()
  }
}

test('agy: a conversation with absurd protobuf varints or a corrupt DB does not stall the others; re-sync is idempotent', async () => {
  await withTmpDir('yunna-agy-', async dir => {
    const conv = n => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`
    const sec = Math.floor(T0 / 1000)
    const root = path.join(dir, 'agy')
    writeAgyRoot(root, [
      { id: conv(1), lastModified: '2026-01-01 00:00:01.000000+00:00', steps: [agyStep({ sec, input: 10, output: 5, callId: 'c1' }), agyStep({ sec: sec - 100, input: 1, output: 1, callId: 'c0' })] },
      { id: conv(2), lastModified: '2026-01-01 00:00:02.000000+00:00', steps: [agyStep({ sec: 2 ** 60, input: 2 ** 60, output: 1, callId: 'huge' })] },
      { id: conv(3), lastModified: '2026-01-01 00:00:03.000000+00:00', raw: Buffer.from('this is not a sqlite database') },
      { id: conv(4), lastModified: '2026-01-01 00:00:04.000000+00:00' },
      { id: conv(5), lastModified: '2026-01-01 00:00:05.000000+00:00', steps: [agyStep({ sec, input: 7, output: 7, callId: 'c5' })] },
    ])
    const hostDb = openHostDb({ dbPath: path.join(dir, 'host.db'), hostId: 'resilience-host' })
    const errors = []
    const tailer = createAgyTailer({ hostDb, root, onError: err => errors.push(err.code) })
    try {
      const first = await tailer.sync()
      assert.equal(first.failed, 1, 'only the corrupt conversation DB fails')
      assert.deepEqual(errors, ['DESK_SESSION_FORMAT_UNKNOWN'])
      assertDbReadable(hostDb)
      const rows = hostDb.db.prepare("SELECT session_id, ts_ms, tokens_in FROM trace_events WHERE source_app = 'antigravity' ORDER BY session_id, ts_ms").all()
      assert.deepEqual(rows.map(r => r.session_id.slice(4, 12)), ['00000001', '00000001', '00000002', '00000005'])
      assert.ok(rows.every(r => isValidTs(r.ts_ms)))
      assert.equal(rows.find(r => r.session_id.includes('00000002')).tokens_in, null)

      const second = await tailer.sync()
      assert.equal(second.eventsInserted, 0)
    } finally {
      await tailer.close()
      hostDb.close()
    }
  })
})

test('agy: incremental reads pick up usage that lands late on an in-flight step, survive a rewind, and announce only real inserts', async () => {
  await withTmpDir('yunna-agy-inc-', async dir => {
    const id = '00000001-0000-4000-8000-000000000000'
    const sec = Math.floor(T0 / 1000)
    const root = path.join(dir, 'agy')
    const usage = (callId, at) => agyStep({ sec: at, input: 10, output: 5, callId })
    const inFlight = pbBytes(1, Buffer.concat([pbVarint(1, sec), pbVarint(2, 0)])) // metadata exists, usage does not yet
    writeAgyRoot(root, [{ id, lastModified: '2026-01-01 00:00:01.000000+00:00', steps: [usage('c0', sec), usage('c1', sec + 1), inFlight] }])
    const hostDb = openHostDb({ dbPath: path.join(dir, 'host.db'), hostId: 'resilience-host' })
    let commits = 0
    const tailer = createAgyTailer({ hostDb, root, onCommitted: () => { commits += 1 } })
    const summaries = new DatabaseSync(path.join(root, 'conversation_summaries.db'))
    const conv = new DatabaseSync(path.join(root, 'conversations', `${id}.db`))
    let turn = 1
    const sync = async () => {
      summaries.prepare('UPDATE conversation_summaries SET last_modified_time = ? WHERE conversation_id = ?').run(`2026-01-01 00:00:${String(++turn).padStart(2, '0')}.000000+00:00`, id)
      return (await tailer.sync()).eventsInserted
    }
    const addStep = (idx, type, meta) => conv.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(idx, type, Buffer.alloc(0), meta)
    try {
      assert.equal(await sync(), 2)
      addStep(3, 132, inFlight)
      assert.equal(await sync(), 0, 'nothing is billed before the usage arrives')
      conv.prepare('UPDATE steps SET metadata = ? WHERE idx = 2').run(usage('c2', sec + 2))
      addStep(4, 15, usage('c4', sec + 4))
      assert.equal(await sync(), 2, 'the late usage of step 2 is not skipped')
      assert.equal(await sync(), 0)

      conv.exec('DELETE FROM steps WHERE idx >= 3')
      addStep(3, 14, Buffer.alloc(0))
      addStep(4, 15, inFlight)
      assert.equal(await sync(), 0)
      conv.prepare('UPDATE steps SET metadata = ? WHERE idx = 4').run(usage('c4-edited', sec + 6))
      assert.equal(await sync(), 1, 'an edited last message replaces steps in place: same count, new call')

      for (let i = 5; i < 60; i += 1) addStep(i, 15, usage(`c${i}`, sec + 10 + i))
      assert.equal(await sync(), 55)
      conv.exec('DELETE FROM steps WHERE idx >= 10')
      addStep(10, 15, usage('c10-retry', sec + 99))
      assert.equal(await sync(), 1, 'a rewound conversation is read from the start again')

      for (let i = 11; i < 60; i += 1) addStep(i, 15, usage(`d${i}`, sec + 200 + i))
      assert.equal(await sync(), 49)
      conv.exec('DELETE FROM steps WHERE idx >= 20')
      for (let i = 20; i < 65; i += 1) addStep(i, 15, usage(`e${i}`, sec + 300 + i))
      assert.equal(await sync(), 45, 'rewound and grown past its old length between two reads')

      assert.equal(commits, 7, 'only rounds that inserted something are announced')

      const written = []
      const { patchSessionDisplay } = hostDb
      hostDb.patchSessionDisplay = display => { written.push(display.sessionId); return patchSessionDisplay(display) }
      summaries.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id.replace('1', '2'), 'title', '', 1, '2025-12-01 00:00:00.000000+00:00', '[]', null, null)
      await tailer.sync()
      await sync()
      assert.deepEqual(written, [`agy:${id.replace('1', '2')}`, `agy:${id}`], 'a changed summary list writes only the conversations that changed')
    } finally {
      summaries.close()
      conv.close()
      tailer.close()
      hostDb.close()
    }
  })
})
