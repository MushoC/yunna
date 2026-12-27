// Offline archive import fault tolerance: ChatGPT / Claude / DeepSeek / Gemini Takeout / Markdown, directories and .zip.
// Every fixture is synthetic and lives under os.tmpdir() (removed in finally); imports always target an explicit temp DB with env {}.

import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'
import { performance } from 'node:perf_hooks'
import { importChatArchive, loadArchive, parseGeminiTakeout, parseMarkdownArchive } from '../server/core-db/archive-import.mjs'
import { openHostDb } from '../server/core-db/host-db.mjs'

const MAX_DATE_MS = 8.64e15

async function withTmpDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-archive-'))
  try {
    return await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const importInto = (dbPath, inputPath, extra = {}) => importChatArchive({ inputPath, dbPath, apply: true, env: {}, ...extra })

function readAll(dbPath) {
  const hostDb = openHostDb({ dbPath, hostId: 'archive-host' })
  try {
    // Every read path must survive: one unsafe integer makes node:sqlite throw on read
    hostDb.querySessionsView({ state: 'all' })
    hostDb.db.prepare('SELECT * FROM usage_daily_rollup').all()
    return hostDb.db.prepare('SELECT * FROM trace_events ORDER BY seq').all()
  } finally {
    hostDb.close()
  }
}

// Minimal stored (uncompressed) ZIP writer: entries [{ name: string | Buffer, data, utf8?: boolean, symlink?: boolean }]
function buildZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name, 'utf8')
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '', 'utf8')
    const crc = zlib.crc32(data)
    const flags = entry.utf8 === false ? 0 : 0x0800
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(0x21, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(entry.symlink ? 0x0314 : 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(0x21, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(((entry.symlink ? 0o120777 : 0o100644) << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += 30 + name.length + data.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

// Runs an import; a missing system tar / unzip is reported separately so the caller can skip
function attempt(fn) {
  try {
    return { report: fn(), error: null }
  } catch (error) {
    return { report: null, error }
  }
}
const toolMissing = result => result.error?.code === 'DESK_ARCHIVE_UNZIP_MISSING'

test('Gemini Takeout: out-of-range numeric HTML entities and Date-overflowing times are kept / skipped instead of aborting the import', () => {
  const conversations = parseGeminiTakeout([
    {
      header: 'Gemini Apps', title: 'Prompted hello', time: '2026-01-02T03:04:05.000Z',
      safeHtmlItem: [{ html: '<p>answer &#99999999; &#x110000; &#128512; &amp; ok</p>' }],
    },
    { header: 'Gemini Apps', title: 'Prompted far future', time: 1e16, safeHtmlItem: [{ html: '<p>never</p>' }] },
  ])
  assert.equal(conversations.length, 1)
  assert.deepEqual(conversations[0].messages.map(m => m.text), ['hello', 'answer &#99999999; &#x110000; 😀 & ok'])
})

test('ChatGPT: create_time beyond the Date range is treated as unknown, so the imported DB stays readable', async () => {
  await withTmpDir(async dir => {
    const file = path.join(dir, 'conversations.json')
    const node = (id, parent, children, role, text) => ({ id, parent, children, message: { id, author: { role }, create_time: 1e17, content: { content_type: 'text', parts: [text] } } })
    fs.writeFileSync(file, JSON.stringify([{
      conversation_id: 'conv-far', title: 'far future', create_time: 1e17, update_time: 1e17, current_node: 'b',
      mapping: { a: node('a', null, ['b'], 'user', 'question'), b: node('b', 'a', [], 'assistant', 'reply') },
    }]))
    const dbPath = path.join(dir, 'host.db')
    assert.equal(importInto(dbPath, file).new_events, 2)
    const rows = readAll(dbPath)
    assert.equal(rows.length, 2)
    assert.ok(rows.every(r => Number.isSafeInteger(r.ts_ms) && r.ts_ms <= MAX_DATE_MS))
  })
})

test('Markdown: role lines padded with long whitespace runs are classified in linear time; role semantics are unchanged', () => {
  const doc = [
    '# Title', 'Date: 2024-01-01', '## User', 'q1', '### 助手：', 'a1', '**Assistant:**', 'a2', '## You said:', 'q2',
    '## User (via web)', 'q3', '## User 2024-01-01 10:30 PM', 'q4', '## AI 的未来', 'still q4', '```', '## User', '```',
  ].join('\n')
  const [conv] = parseMarkdownArchive(doc, { name: 'chat.md', fallbackMs: 1 })
  assert.equal(conv.title, 'Title')
  assert.deepEqual(conv.messages.map(m => [m.role, m.text]), [
    ['user', 'q1'], ['assistant', 'a1'], ['assistant', 'a2'], ['user', 'q2'], ['user', 'q3'],
    ['user', 'q4\n## AI 的未来\nstill q4\n```\n## User\n```'],
  ])

  const n = 80
  const padded = [
    `## User${' '.repeat(n)}x`,
    `## User${' '.repeat(n)}x`,
    `**User${' '.repeat(n)}x**`,
    `## User:${' \t'.repeat(n / 2)}x`,
    `## User${' '.repeat(5000)}`,
  ]
  const started = performance.now()
  const [slow] = parseMarkdownArchive(['## Assistant', 'hi', ...padded, 'tail'].join('\n'), { name: 'pad.md', fallbackMs: 1 })
  const elapsed = performance.now() - started
  assert.ok(elapsed < 1000, `role detection must not backtrack catastrophically (${Math.round(elapsed)} ms)`)
  assert.deepEqual(slow.messages.map(m => m.role), ['assistant', 'user'], 'padded non-role lines stay body text; a trailing-space role line is still a role')
  assert.equal(slow.messages[0].text, ['hi', ...padded.slice(0, 4)].join('\n'))
})

test('ZIP: an entry whose name is not UTF-8 is skipped with a warning instead of aborting; traversal / hidden / symlink entries are never read', async t => {
  await withTmpDir(async dir => {
    fs.writeFileSync(path.join(dir, 'outside.md'), '## User\nOUTSIDE-MARKER\n')
    const zipDir = path.join(dir, 'export')
    fs.mkdirSync(zipDir)
    const zipPath = path.join(zipDir, 'archive.zip')
    const gbkName = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x2e, 0x6d, 0x64]) // "中文.md" in GBK, no UTF-8 flag
    fs.writeFileSync(zipPath, buildZip([
      { name: 'ok.md', data: '## User\nhello from zip\n## Assistant\nhi\n' },
      { name: gbkName, data: '## User\ngbk entry\n', utf8: false },
      { name: '../evil.md', data: '## User\nEVIL-MARKER\n' },
      { name: '.hidden/secret.md', data: '## User\nHIDDEN-MARKER\n' },
      { name: '__MACOSX/ok.md', data: '## User\nMACOSX-MARKER\n' },
      { name: '-dash.md', data: '## User\ndash entry\n' },
      { name: 'glob[1]*?.md', data: '## User\nglob entry\n' },
      { name: '中文 对话.md', data: '## User\nutf8 entry\n' },
      { name: 'link.md', data: '../outside.md', symlink: true },
    ]))
    const dbPath = path.join(dir, 'host.db')
    const result = attempt(() => importInto(dbPath, zipPath))
    if (toolMissing(result)) return t.skip('no system tar / unzip available')
    assert.equal(result.error, null, `one unreadable entry must not abort the whole import: ${result.error}`)
    const { report } = result
    const names = report.files.map(f => f.name)
    // ASCII names must round-trip through both bsdtar and Info-ZIP; non-ASCII names depend on the host tool's codepage
    for (const name of ['ok.md', '-dash.md', 'glob[1]*?.md', 'link.md']) assert.ok(names.includes(name), `${name} must be read`)
    const skipped = report.warnings.filter(w => w.includes('从压缩包里取不出来')).length
    assert.equal(names.length + skipped, 6, 'every eligible entry is either read or reported; traversal / hidden / __MACOSX entries are never listed')
    const texts = readAll(dbPath).map(r => JSON.parse(r.attrs_json).content)
    assert.ok(texts.includes('hello from zip'))
    assert.ok(!texts.some(text => /OUTSIDE-MARKER|EVIL-MARKER|HIDDEN-MARKER|MACOSX-MARKER/.test(text)))
  })
})

test('ZIP: bsdtar repeats unreadable-name diagnostics on list and extract, but real errors still fail', async t => {
  await withTmpDir(dir => {
    const zip = path.join(dir, 'names.zip')
    fs.writeFileSync(zip, buildZip([{ name: 'ok.md', data: '## User\nhello\n' }]))
    const skipped = 'tar: Archive entry has empty or unreadable filename ... skipping.'
    const notes = [skipped, 'tar: Pathname cannot be converted from UTF-8 to current locale.', skipped]
    let listError = ''
    const exec = t.mock.method(childProcess, 'execFileSync', (cmd, args) => {
      if (cmd === 'unzip') throw Object.assign(new Error('no unzip'), { code: 'ENOENT' })
      const listing = args[0] === '-tf'
      const member = args.at(-1)
      const extra = listing ? listError : member === 'partial.md' ? 'partial.md: ZIP bad CRC' : ''
      const stdout = listing ? 'ok.md\r\nempty.md\r\npartial.md\r\n' : member === 'empty.md' ? '' : '## User\nhello\n'
      const stderr = [...notes, extra, 'tar: Error exit delayed from previous errors.'].filter(Boolean).join('\r\n')
      throw Object.assign(new Error('tar failed'), { status: 1, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) })
    })
    syncBuiltinESMExports()
    try {
      const { files, conversations, warnings } = loadArchive(zip)
      assert.deepEqual(files.map(f => f.name), ['empty.md', 'ok.md'])
      assert.equal(conversations.length, 1)
      assert.equal(conversations[0].messages[0].text, 'hello')
      assert.equal(warnings.filter(w => w.includes('文件名')).length, 2, 'count each skipped name only once')
      assert.ok(warnings.some(w => w.includes('partial.md')), 'reject partial output on CRC error')
      listError = 'tar: Truncated ZIP file data'
      assert.throws(() => loadArchive(zip), { code: 'DESK_ARCHIVE_UNZIP_FAILED' })
    } finally {
      exec.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('ZIP: corrupt, truncated, over-budget and empty archives fail with a coded error or a warning, never a crash', async t => {
  await withTmpDir(async dir => {
    const dbPath = path.join(dir, 'host.db')
    const write = (name, buf) => {
      const file = path.join(dir, name)
      fs.writeFileSync(file, buf)
      return file
    }
    const full = buildZip([{ name: 'a.md', data: `## User\n${'q'.repeat(4096)}\n` }, { name: 'b.md', data: '## User\nb\n' }])
    const results = {
      corrupt: attempt(() => importInto(dbPath, write('corrupt.zip', Buffer.from('PK\u0003\u0004 definitely not a zip archive')))),
      truncated: attempt(() => importInto(dbPath, write('truncated.zip', full.subarray(0, Math.floor(full.length / 2))))),
      bomb: attempt(() => importInto(dbPath, write('bomb.zip', buildZip([{ name: 'big.md', data: `## User\n${'x'.repeat(300_000)}\n` }])), { maxBytes: 100_000 })),
      empty: attempt(() => importInto(dbPath, write('empty.zip', buildZip([])))),
    }
    if (Object.values(results).some(toolMissing)) return t.skip('no system tar / unzip available')
    assert.equal(results.bomb.error?.code, 'DESK_ARCHIVE_TOO_LARGE')
    // How far a broken archive gets differs between bsdtar and Info-ZIP; either way it is a coded error or a warned, partial report
    for (const name of ['corrupt', 'truncated', 'empty']) {
      const { report, error } = results[name]
      if (error) assert.match(String(error.code), /^DESK_ARCHIVE_/, `${name}: ${error}`)
      else assert.ok(report.warnings.length >= 1 || report.new_events > 0, `${name}: silent empty report`)
    }
    assert.ok(!results.corrupt.report || results.corrupt.report.new_events === 0)
  })
})

test('five formats with BOM / CRLF / bare CR, cyclic parents and empty conversations: chat events only, no ledger fields, re-import adds 0', async () => {
  await withTmpDir(async dir => {
    const root = path.join(dir, 'export')
    const put = (rel, text) => {
      const file = path.join(root, rel)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, text)
    }
    const chatgptNode = (id, parent, children, role, text) => ({ id, parent, children, message: { id, author: { role }, create_time: 1_767_225_600, content: { content_type: 'text', parts: [text] } } })
    put('chatgpt/conversations.json', `﻿${JSON.stringify([
      { conversation_id: 'cg-1', title: 'cycle', current_node: 'r', mapping: { q: chatgptNode('q', 'r', ['r'], 'user', 'q'), r: chatgptNode('r', 'q', [], 'assistant', 'r') } },
      { conversation_id: 'cg-2', title: 'cycle no current', mapping: { q: chatgptNode('q', 'r', ['r'], 'user', 'q2'), r: chatgptNode('r', 'q', [], 'assistant', 'r2') } },
      { conversation_id: 'cg-empty', title: 'empty', mapping: {} },
    ], null, 2).replace(/\n/g, '\r\n')}`)
    put('claude/conversations.json', JSON.stringify([{
      uuid: 'cl-1', name: 'claude chat', created_at: '2026-01-01T00:00:00Z',
      chat_messages: [{ uuid: 'm1', sender: 'human', text: 'hi claude' }, { uuid: 'm2', sender: 'assistant', content: [{ type: 'text', text: 'hello' }] }],
    }]))
    put('deepseek/conversations.json', JSON.stringify([{
      id: 'ds-1', title: 'deepseek chat', inserted_at: '2026-01-01T00:00:00Z',
      mapping: { root: { id: 'root', parent: null, children: ['n1'] }, n1: { id: 'n1', parent: 'root', children: [], message: { inserted_at: '2026-01-01T00:00:01Z', fragments: [{ type: 'REQUEST', content: 'ask' }, { type: 'THINK', content: 'hidden' }, { type: 'RESPONSE', content: 'answer' }] } } },
    }]))
    put('gemini/MyActivity.json', JSON.stringify([{ header: 'Gemini Apps', title: 'Prompted gemini q', time: '2026-01-01T00:00:00Z', safeHtmlItem: [{ html: '<p>gemini a</p>' }] }]))
    put('notes/chat.md', '﻿# Notes\r\nDate: 2026-01-01\r\n## User\r\nmd question\r## Assistant\rmd answer\r\n')

    const dbPath = path.join(dir, 'host.db')
    const first = importInto(dbPath, root)
    assert.deepEqual(Object.keys(first.formats).sort(), ['chatgpt', 'claude', 'deepseek', 'gemini', 'markdown'])
    assert.ok(first.warnings.some(w => w.includes('没有可导入的消息')), 'empty conversation is reported, not imported')
    const second = importInto(dbPath, root)
    assert.equal(second.new_events, 0)
    assert.equal(second.skipped_events, first.new_events)

    const rows = readAll(dbPath)
    assert.equal(rows.length, first.new_events)
    for (const row of rows) {
      assert.equal(row.source_kind, 'archive_import')
      assert.ok(row.kind === 'chat.user' || row.kind === 'chat.assistant', row.kind)
      assert.deepEqual(
        [row.tokens_in, row.tokens_out, row.tokens_cache_rd, row.tokens_cache_wr, row.tokens_reasoning, row.cost_usd, row.billing_source],
        [null, null, null, null, null, null, null],
      )
    }
    const contents = rows.map(r => JSON.parse(r.attrs_json).content)
    for (const text of ['q', 'r', 'q2', 'r2', 'hi claude', 'hello', 'ask', 'answer', 'gemini q', 'gemini a', 'md question', 'md answer']) {
      assert.ok(contents.includes(text), `missing ${text}`)
    }
    assert.ok(!contents.includes('hidden'), 'DeepSeek THINK fragments are not conversation text')
  })
})
