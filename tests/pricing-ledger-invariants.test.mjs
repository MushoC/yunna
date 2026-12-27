// Ledger invariants: full-denominator prompt cache hit rate, net cache savings & pricing,
// strictly separated "API Paid vs Subscription Equivalent" ledgers, cross-dimension conservation,
// and /api/v1/usage/summary parameter edges. All fixtures live in :memory: SQLite or os.tmpdir().
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  canonicalModelFamily,
  computeCacheHitRate,
  computeCacheSavingsUsd,
  normalizeOtlpCacheTokens,
  queryCacheAnalytics,
} from '../server/cache-analytics.mjs'
import { claudeCollector } from '../server/collectors/claude.mjs'
import { openHostDb, randomSpanId, randomTraceId } from '../server/core-db/host-db.mjs'
import { startYunnaStack } from '../server/index.mjs'
import { ulid } from '../server/lib/ulid.mjs'
import { buildBoardSummary } from '../server/projections/board-summary.mjs'
import {
  PRICING_KV_CATALOG_KEY,
  PRICING_KV_PLUGIN_ID,
  createPricingService,
} from '../server/pricing/pricing-service.mjs'
import { httpGetConditional } from '../server/pricing/pricing-sources.mjs'

const EPS = 1e-9
const HOUR = 3_600_000
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0)

let evSeq = 0
function ev(over) {
  evSeq += 1
  const ts = over.ts_ms ?? NOW - HOUR + evSeq
  return {
    event_id: ulid(ts),
    trace_id: randomTraceId(),
    span_id: randomSpanId(),
    source_kind: 'cli',
    source_app: 'claude_cli',
    origin_host: 'test-host',
    project_id: 'alpha',
    session_id: `s-${evSeq}`,
    kind: 'llm.call',
    status: 'ok',
    ts_ms: ts,
    ...over,
  }
}

function withDb(fn) {
  const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'test-host' })
  const pricing = createPricingService({ hostDb, network: false })
  try {
    return fn(hostDb, pricing)
  } finally {
    pricing.close()
    hostDb.close()
  }
}

const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} vs ${b}`)

test('normalizeOtlpCacheTokens: inclusive deduction never underflows and anomalies never leak', () => {
  const under = normalizeOtlpCacheTokens({ provider: 'openai', inputTokens: 1_000, cacheReadTokens: 5_000 })
  assert.equal(under.tokens_in, 0)
  assert.equal(under.tokens_cache_rd, 5_000)

  for (const bad of [Number.NaN, Infinity, -Infinity, null, undefined, '1000']) {
    const r = normalizeOtlpCacheTokens({ provider: 'openai', inputTokens: bad, cacheReadTokens: 10 })
    assert.equal(r.tokens_in, null, `inputTokens=${String(bad)}`)
    const c = normalizeOtlpCacheTokens({ provider: 'openai', inputTokens: 100, cacheReadTokens: bad })
    assert.equal(c.tokens_in, 100, `cacheReadTokens=${String(bad)} must not deduct`)
    assert.equal(c.tokens_cache_rd, null)
  }
  const neg = normalizeOtlpCacheTokens({ provider: 'deepseek', inputTokens: -50, cacheReadTokens: -10, cacheWriteTokens: -1 })
  assert.ok(neg.tokens_in >= 0 && neg.tokens_cache_rd >= 0 && neg.tokens_cache_wr >= 0)
  // Anthropic-native input is already net: never deducted
  const anth = normalizeOtlpCacheTokens({ provider: 'anthropic', inputTokens: 10, cacheReadTokens: 900 })
  assert.equal(anth.tokens_in, 10)
})

test('computeCacheHitRate stays in [0,1] or null and never fabricates 0 for missing telemetry', () => {
  const samples = [0, 1, 7, 1_000, 1e9, -5, Number.NaN, Infinity, null, undefined]
  for (const a of samples) {
    for (const b of samples) {
      for (const c of samples) {
        const r = computeCacheHitRate({ tokens_in: a, tokens_cache_rd: b, tokens_cache_wr: c })
        assert.ok(r === null || (Number.isFinite(r) && r >= 0 && r <= 1), `rate(${a},${b},${c}) = ${r}`)
      }
    }
  }
  assert.equal(computeCacheHitRate({ tokens_in: 0, tokens_cache_rd: 0, tokens_cache_wr: 0 }), null)
  assert.equal(computeCacheHitRate({ tokens_in: 10, tokens_cache_rd: 10, hasCacheTelemetry: false }), null)
})

test('computeCacheSavingsUsd: invalid unit prices yield honest null (never NaN / Infinity / sign-flipped savings)', () => {
  const base = { input: 3, cache_read: 0.3, cache_create: 3.75 }
  const bads = [Number.NaN, Infinity, -Infinity, -3, '3', null, undefined, {}]
  for (const bad of bads) {
    for (const field of ['input', 'cache_read']) {
      const r = computeCacheSavingsUsd({ tokens_cache_rd: 1e6, tokens_cache_wr: 0, priceSpec: { ...base, [field]: bad } })
      assert.equal(r.net_usd, null, `${field}=${String(bad)}`)
      assert.equal(r.reason, 'missing_price')
    }
    const w = computeCacheSavingsUsd({ tokens_cache_rd: 1e6, tokens_cache_wr: 1e5, priceSpec: { ...base, cache_create: bad } })
    assert.equal(w.net_usd, null, `cache_create=${String(bad)}`)
    assert.equal(w.reason, 'missing_cache_write_price')
  }
  // cache_create is irrelevant when nothing was written
  const noWrite = computeCacheSavingsUsd({ tokens_cache_rd: 1e6, tokens_cache_wr: 0, priceSpec: { ...base, cache_create: null } })
  close(noWrite.net_usd, 2.7, 'read-only savings')
  assert.equal(noWrite.write_premium_usd, 0)
  // no cache activity -> null, never $0
  assert.equal(computeCacheSavingsUsd({ tokens_cache_rd: 0, tokens_cache_wr: 0, priceSpec: base }).net_usd, null)
  // gross - write_premium === net
  const full = computeCacheSavingsUsd({ tokens_cache_rd: 2_345_678, tokens_cache_wr: 345_678, priceSpec: base })
  close(full.gross_usd - full.write_premium_usd, full.net_usd, 'gross - write === net')
  // cache_read priced above input is an honest negative saving, not clamped or hidden
  const inverted = computeCacheSavingsUsd({ tokens_cache_rd: 1e6, priceSpec: { input: 1, cache_read: 2 } })
  close(inverted.net_usd, -1, 'inverted price')
})

test('pricing: dated snapshots resolve like canonicalModelFamily, and priceUsage / savings agree on invalid specs', () => {
  const pricing = createPricingService({ network: false })
  try {
    for (const model of ['gpt-4o-2024-08-06', 'gpt-5-2025-08-07', 'o4-mini-2025-04-16', 'claude-sonnet-4-5-20250929', 'gemini-4-neon-high', 'openai/gpt-5', 'kimi-code/k3.1-pro']) {
      const spec = pricing.getPriceSpec(model)
      assert.ok(spec, `${model} must resolve to a price`)
      assert.deepEqual(spec, pricing.getPriceSpec(canonicalModelFamily(model)), `${model} priced like its family`)
      const priced = pricing.priceUsage(model, { tokens_in: 1_000, tokens_out: 100, tokens_cache_rd: 5_000 })
      assert.equal(priced.priced, true, `${model} priceUsage`)
      assert.ok(Number.isFinite(priced.usd) && priced.usd > 0)
    }
  } finally {
    pricing.close()
  }

  withDb(hostDb => {
    hostDb.pluginKvSet(PRICING_KV_PLUGIN_ID, PRICING_KV_CATALOG_KEY, {
      validated_at: null,
      prices: { 'zz-broken': { input: -1, output: 2, cache_read: 'x', cache_create: null } },
    })
    const pricing2 = createPricingService({ hostDb, network: false })
    try {
      assert.equal(pricing2.priceUsage('zz-broken', { tokens_in: 10, tokens_cache_rd: 10 }).priced, false)
      hostDb.appendEventsBatch([ev({ source_app: 'otlp-sdk', model: 'zz-broken', billing_source: 'api_key', tokens_in: 10, tokens_out: 1, tokens_cache_rd: 1_000, tokens_cache_wr: null })])
      const report = queryCacheAnalytics(hostDb, pricing2, { sinceMs: NOW - 2 * HOUR, untilMs: NOW })
      assert.equal(report.totals.net_savings_usd, null)
      assert.equal(report.totals.savings_coverage, 0)
      assert.equal(report.totals.api_cost_usd, 0)
    } finally {
      pricing2.close()
    }
  })
})

async function withSourceServer(handler, fn) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

const LITELLM_BODY = JSON.stringify({ 'zz-consensus-model': { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, cache_read_input_token_cost: 1e-7 } })
const MODELS_DEV_BODY = JSON.stringify({ 'zz-consensus-model': { cost: { input: 1, output: 2, cache_read: 0.1 } } })

test('pricing refresh consumes the real httpGetConditional contract ({ json, last_modified }) and dedupes concurrent refresh', async () => {
  await withSourceServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', etag: '"v1"', 'last-modified': 'Sat, 19 Dec 2026 00:00:00 GMT' })
    res.end(req.url === '/models-dev' ? MODELS_DEV_BODY : (req.url === '/litellm' ? LITELLM_BODY : '{"data":[]}'))
  }, async base => {
    const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'test-host' })
    let fetches = 0
    const route = url => (url.includes('ccusage') ? '/models-dev' : (url.includes('openrouter') ? '/openrouter' : '/litellm'))
    const pricing = createPricingService({
      hostDb,
      network: true,
      unknownDebounceMs: Number.MAX_SAFE_INTEGER,
      fetchConditional: (url, opts) => { fetches += 1; return httpGetConditional(`${base}${route(url)}`, opts) },
    })
    try {
      assert.equal(pricing.priceUsage('zz-consensus-model', { tokens_in: 1 }).priced, false)
      const [a, b] = await Promise.all([pricing.refresh({ force: true }), pricing.refresh({ force: true })])
      assert.deepEqual(a, b)
      assert.equal(a.refreshed, true)
      assert.equal(fetches, 3, 'concurrent refresh must share one in-flight run')
      const spec = pricing.getPriceSpec('zz-consensus-model')
      assert.ok(spec, 'consensus model must be priced after refresh')
      assert.equal(spec.input, 1)
      assert.equal(spec.cache_read, 0.1)
      const meta = hostDb.pluginKvGet(PRICING_KV_PLUGIN_ID, 'source:litellm:meta')
      assert.equal(meta.etag, '"v1"')
      assert.equal(meta.last_modified, 'Sat, 19 Dec 2026 00:00:00 GMT')

      await pricing.refresh()
      assert.equal(fetches, 3, 'fresh sources are not fetched again')
      await pricing.refresh({ force: true })
      assert.equal(fetches, 6, 'a round without any fetch must not block the next forced one')

      const restarted = createPricingService({ hostDb, network: true, fetchConditional: () => { throw new Error('offline') } })
      await restarted.refresh()
      assert.ok(restarted.getPriceSpec('zz-consensus-model'), 'the first round after a restart keeps models learned earlier')
    } finally {
      pricing.close()
      hostDb.close()
    }
  })
})

test('corrupt pricing KV never crashes service startup; seed prices stay and the next refresh self-heals', async () => {
  const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'test-host' })
  const insert = hostDb.db.prepare('INSERT INTO plugin_kv (plugin_id, ns_key, val_json, updated_ms) VALUES (?, ?, ?, 1)')
  insert.run(PRICING_KV_PLUGIN_ID, PRICING_KV_CATALOG_KEY, '{corrupt')
  insert.run(PRICING_KV_PLUGIN_ID, 'source:litellm:meta', '{corrupt')
  const errors = []
  try {
    await withSourceServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(req.url === '/models-dev' ? MODELS_DEV_BODY : (req.url === '/litellm' ? LITELLM_BODY : '{"data":[]}'))
    }, async base => {
      const route = url => (url.includes('ccusage') ? '/models-dev' : (url.includes('openrouter') ? '/openrouter' : '/litellm'))
      const pricing = createPricingService({
        hostDb,
        network: true,
        unknownDebounceMs: Number.MAX_SAFE_INTEGER,
        onError: err => errors.push(err),
        fetchConditional: (url, opts) => httpGetConditional(`${base}${route(url)}`, opts),
      })
      try {
        assert.ok(errors.length >= 1, 'corruption must be reported, not swallowed')
        assert.ok(pricing.getPriceSpec('claude-sonnet-4-6'), 'seed prices survive a corrupt catalog row')
        pricing.priceUsage('zz-consensus-model', { tokens_in: 1 })
        const res = await pricing.refresh({ force: true })
        assert.equal(res.refreshed, true)
        assert.ok(pricing.getPriceSpec('zz-consensus-model'))
        assert.ok(hostDb.pluginKvGet(PRICING_KV_PLUGIN_ID, PRICING_KV_CATALOG_KEY).prices['zz-consensus-model'])
      } finally {
        pricing.close()
      }
    })
  } finally {
    hostDb.close()
  }
})

test('hit rate denominator only covers calls that report cache fields (mixed bucket is not diluted)', () => {
  withDb((hostDb, pricing) => {
    hostDb.appendEventsBatch([
      ev({ model: 'claude-sonnet-4-6', provider: 'anthropic', billing_source: 'subscription', tokens_in: 1_000, tokens_out: 10, tokens_cache_rd: 8_000, tokens_cache_wr: 1_000 }),
      ev({ model: 'claude-sonnet-4-6', provider: 'anthropic', billing_source: 'api_key', tokens_in: 90_000, tokens_out: 10, tokens_cache_rd: null, tokens_cache_wr: null }),
    ])
    const r = queryCacheAnalytics(hostDb, pricing, { sinceMs: NOW - 2 * HOUR, untilMs: NOW })
    assert.equal(r.totals.calls, 2)
    assert.equal(r.totals.cache_reported_calls, 1)
    assert.equal(r.totals.total_input_tokens, 100_000)
    assert.equal(r.totals.cache_covered_input_tokens, 10_000)
    close(r.totals.cache_hit_rate, 0.8, 'covered hit rate')
    // a bucket with no cache telemetry at all stays null, never 0%
    const onlyBlind = queryCacheAnalytics(hostDb, pricing, { sinceMs: NOW - 2 * HOUR, untilMs: NOW })
      .by_model.find(m => m.model === 'claude-sonnet-4-6')
    assert.ok(onlyBlind.cache_hit_rate !== null)
  })
  withDb((hostDb, pricing) => {
    hostDb.appendEventsBatch([ev({ source_app: 'kimi_cli', model: 'kimi-k3', billing_source: 'subscription', tokens_in: 500, tokens_out: 5 })])
    const r = queryCacheAnalytics(hostDb, pricing, { sinceMs: NOW - 2 * HOUR, untilMs: NOW })
    assert.equal(r.totals.cache_hit_rate, null)
    assert.equal(r.totals.net_savings_usd, null)
    assert.equal(r.totals.savings_coverage, null)
  })
})

test('dual ledger: subscription never leaks into API Paid, proxied_dedup and archive_import never counted', () => {
  withDb((hostDb, pricing) => {
    hostDb.appendEventsBatch([
      ev({ source_app: 'otlp-sdk', model: 'gpt-5', billing_source: 'api_key', tokens_in: 1_000, tokens_out: 100, tokens_cache_rd: 0, cost_usd: 0.5 }),
      ev({ model: 'claude-sonnet-4-6', billing_source: 'subscription', tokens_in: 1_000, tokens_out: 100, tokens_cache_rd: 9_000, tokens_cache_wr: 0, cost_usd: 1 }),
      ev({ model: 'claude-sonnet-4-6', billing_source: 'proxied_dedup', tokens_in: 77_777, tokens_out: 7_777, tokens_cache_rd: 7_777, tokens_cache_wr: 7, cost_usd: 99 }),
      ev({ source_app: 'otlp-sdk', kind: 'otlp.span', model: null, billing_source: null, cost_usd: 0.25 }),
      ev({ source_app: 'otlp-sdk', model: 'gpt-5', billing_source: 'mystery', tokens_in: 10, tokens_out: 1, cost_usd: 0.125 }),
      ev({ source_kind: 'archive_import', source_app: 'chatgpt', kind: 'chat.user', model: null, summary_text: 'q' }),
      ev({ source_kind: 'archive_import', source_app: 'chatgpt', kind: 'chat.assistant', model: 'gpt-5', summary_text: 'a' }),
    ])
    const r = queryCacheAnalytics(hostDb, pricing, { sinceMs: NOW - 2 * HOUR, untilMs: NOW })
    assert.equal(r.totals.calls, 4, 'proxied_dedup + archive chat events excluded')
    assert.equal(r.totals.tokens_in, 2_010)
    assert.equal(r.totals.tokens_cache_rd, 9_000)
    close(r.totals.sub_cost_usd, 1, 'subscription ledger')
    close(r.totals.api_cost_usd, 0.875, 'API ledger (api_key + non-subscription sources)')
    assert.ok(!r.by_tool.some(t => t.source_app === 'chatgpt'))
    for (const t of r.by_tool) {
      if (t.source_app === 'claude_cli') assert.equal(t.api_cost_usd, 0)
    }

    const board = buildBoardSummary(hostDb, pricing, null, { windowHours: 2, nowMs: NOW })
    close(board.totals.api_cost_usd, r.totals.api_cost_usd, 'board API ledger')
    close(board.totals.sub_cost_usd, r.totals.sub_cost_usd, 'board subscription ledger')
    assert.ok(!Object.keys(board.totals).some(k => /cost/.test(k) && !/^(api|sub)_cost_usd$/.test(k)), 'no merged cost total')
  })
})

test('stateless Claude chunk duplicates are counted once, matching the session usage projection', () => {
  withDb((hostDb, pricing) => {
    const ids = JSON.stringify({ message_id: 'msg_a', request_id: 'req_a' })
    hostDb.appendEventsBatch([
      ev({ session_id: 'sc', model: 'claude-sonnet-4-6', billing_source: 'subscription', tokens_in: 100, tokens_out: 10, tokens_cache_rd: 1_000, tokens_cache_wr: 0, attrs_json: ids }),
      ev({ session_id: 'sc', model: 'claude-sonnet-4-6', billing_source: 'subscription', tokens_in: 100, tokens_out: 10, tokens_cache_rd: 1_000, tokens_cache_wr: 0, attrs_json: ids }),
      ev({ session_id: 'sc', model: 'claude-sonnet-4-6', billing_source: 'subscription', tokens_in: 100, tokens_out: 10, tokens_cache_rd: 1_000, tokens_cache_wr: 0, attrs_json: ids }),
      ev({ session_id: 'sc', model: 'claude-sonnet-4-6', billing_source: 'subscription', tokens_in: 5, tokens_out: 1, tokens_cache_rd: 0, tokens_cache_wr: 0, attrs_json: JSON.stringify({ message_id: 'msg_b', request_id: 'req_b' }) }),
      ev({ session_id: 'sc', model: 'claude-sonnet-4-6', billing_source: 'subscription', tokens_in: 7, tokens_out: 1, tokens_cache_rd: 0, tokens_cache_wr: 0 }),
    ])
    const r = queryCacheAnalytics(hostDb, pricing, { sinceMs: NOW - 2 * HOUR, untilMs: NOW })
    const proj = hostDb.db.prepare('SELECT SUM(calls) AS calls, SUM(tokens_in) AS tin, SUM(tokens_cache_rd) AS rd FROM session_model_usage').get()
    assert.equal(r.totals.calls, 3)
    assert.equal(r.totals.calls, proj.calls)
    assert.equal(r.totals.tokens_in, proj.tin)
    assert.equal(r.totals.tokens_cache_rd, proj.rd)
  })
})

test('the board adds calls stored without a cost to the recorded cost of the same session and model', () => {
  withDb((hostDb, pricing) => {
    const call = over => ev({ session_id: 'mixed', model: 'claude-sonnet-4-6', billing_source: 'subscription', tokens_in: 1_000, tokens_out: 100, tokens_cache_rd: 5_000, tokens_cache_wr: 0, ...over })
    const reply = JSON.stringify({ message_id: 'msg_u', request_id: 'req_u' })
    hostDb.appendEventsBatch([
      call({ cost_usd: 5 }),
      call({ attrs_json: reply }),
      call({ attrs_json: reply }), // second chunk of the same reply
      call({ billing_source: 'api_key', cost_usd: 0 }),
      call({ billing_source: 'proxied_dedup' }),
      call({ model: 'never-priced-model' }),
      call({ session_id: 'late', cost_usd: null }),
    ])
    const one = pricing.priceUsage('claude-sonnet-4-6', { tokens_in: 1_000, tokens_out: 100, tokens_cache_rd: 5_000 }).usd
    assert.ok(one > 0)
    const { topics } = buildBoardSummary(hostDb, pricing, null, { windowHours: 2, nowMs: NOW })
    const mixed = topics.find(t => t.topic_id === 'mixed')
    close(mixed.sub_cost_usd, 5 + one, 'recorded cost plus the one call without a cost')
    close(mixed.api_cost_usd, one, 'a cost of zero is a missing cost, on its own ledger')
    close(topics.find(t => t.topic_id === 'late').sub_cost_usd, one, 'nothing recorded at all')
    const page = queryCacheAnalytics(hostDb, pricing).totals
    close(topics.reduce((sum, t) => sum + t.sub_cost_usd, 0), page.sub_cost_usd, 'same subscription ledger as the usage page')
    close(topics.reduce((sum, t) => sum + t.api_cost_usd, 0), page.api_cost_usd, 'same API ledger as the usage page')
  })
})

test('Claude chunks from independent file cursors share one charge, even when the first chunk arrives last', () => {
  withDb((hostDb, pricing) => {
    const chunk = (timestamp, costUSD) => claudeCollector.normalizeLine({
      type: 'assistant', sessionId: 'split', requestId: 'req-split', timestamp, costUSD,
      message: { id: 'msg-split', model: 'claude-sonnet-4-6', usage: { input_tokens: 30, output_tokens: 5 } },
    }, { parserState: {} }).events[0]
    const first = chunk(NOW - 24 * HOUR, 1.25)
    const later = chunk(NOW, 2)
    assert.equal(hostDb.appendEventsBatch([later, first]).inserted, 2)
    const report = queryCacheAnalytics(hostDb, pricing)
    assert.equal(report.totals.calls, 1)
    assert.equal(report.totals.sub_cost_usd, 1.25)
    assert.equal(report.by_day.length, 1)
    assert.equal(queryCacheAnalytics(hostDb, pricing, { sinceMs: NOW - HOUR }).totals.calls, 0)
    for (const table of ['usage_daily_rollup', 'session_model_usage']) {
      const row = hostDb.db.prepare(`SELECT SUM(calls) AS calls, SUM(cost_usd) AS cost FROM ${table}`).get()
      assert.equal(row.calls, 1, table)
      assert.equal(row.cost, 1.25, table)
    }
    assert.equal(hostDb.querySessionsView()[0].tokens_in, 30)
  })
})

test('reopening after a legacy projection rebuild restores current usage even with an unchanged event cursor', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-usage-reopen-'))
  const opts = { dbPath: path.join(home, 'host.db'), hostId: 'test-host' }
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const original = openHostDb(opts)
  try {
    const call = { source_app: 'claude_code', session_id: 'split', tokens_in: 30,
      attrs_json: JSON.stringify({ message_id: 'msg-split', request_id: 'req-split' }) }
    original.appendEventsBatch([ev(call), ev(call)])
    // A previous binary recreated its narrower index and counted both chunks without adding any events.
    original.db.exec(`CREATE INDEX idx_te_claude_call ON trace_events(ts_ms) WHERE source_app = 'claude_cli';
      UPDATE usage_daily_rollup SET calls = 2;
      UPDATE sessions_view SET tokens_in = 60;`)
  } finally {
    original.close()
  }
  const reopened = openHostDb(opts)
  try {
    assert.equal(reopened.db.prepare('SELECT COUNT(*) AS n FROM trace_events').get().n, 2)
    assert.equal(reopened.db.prepare('SELECT SUM(calls) AS calls FROM usage_daily_rollup').get().calls, 1)
    assert.equal(reopened.querySessionsView()[0].tokens_in, 30)
  } finally {
    reopened.close()
  }
})

test('project_id filter uses the same resolved project key as by_project / board / sessions', () => {
  withDb((hostDb, pricing) => {
    hostDb.appendEventsBatch([
      ev({ project_id: 'raw-key-alpha', model: 'claude-sonnet-4-6', billing_source: 'subscription', tokens_in: 10, tokens_out: 1, tokens_cache_rd: 0, tokens_cache_wr: 0 }),
      ev({ project_id: 'alpha', model: 'gpt-5', billing_source: 'api_key', tokens_in: 20, tokens_out: 1, tokens_cache_rd: 0 }),
      ev({ project_id: 'beta', model: 'gpt-5', billing_source: 'api_key', tokens_in: 30, tokens_out: 1, tokens_cache_rd: 0 }),
    ])
    const resolveProject = raw => (raw === 'raw-key-alpha' ? 'alpha' : raw)
    const all = queryCacheAnalytics(hostDb, pricing, { sinceMs: NOW - 2 * HOUR, untilMs: NOW, resolveProject })
    const alphaRow = all.by_project.find(p => p.project === 'alpha')
    const filtered = queryCacheAnalytics(hostDb, pricing, { sinceMs: NOW - 2 * HOUR, untilMs: NOW, resolveProject, projectId: 'alpha' })
    assert.equal(filtered.totals.calls, 2)
    assert.equal(filtered.totals.calls, alphaRow.calls)
    assert.equal(filtered.totals.tokens_in, alphaRow.tokens_in)
    assert.deepEqual(filtered.by_project.map(p => p.project), ['alpha'])
    // without a resolver the raw column is used
    assert.equal(queryCacheAnalytics(hostDb, pricing, { sinceMs: NOW - 2 * HOUR, untilMs: NOW, projectId: 'alpha' }).totals.calls, 1)
  })
})

const SUM_FIELDS = [
  'calls', 'cache_reported_calls', 'tokens_in', 'tokens_out', 'tokens_cache_rd', 'tokens_cache_wr', 'tokens_reasoning',
  'total_input_tokens', 'cache_covered_input_tokens', 'api_cost_usd', 'sub_cost_usd',
]
const SAVINGS_FIELDS = ['net_savings_usd', 'gross_savings_usd', 'write_premium_usd']

function assertBucketSane(b, label) {
  assert.ok(b.cache_hit_rate === null || (b.cache_hit_rate >= 0 && b.cache_hit_rate <= 1), `${label} hit rate ${b.cache_hit_rate}`)
  assert.ok(b.savings_coverage === null || (b.savings_coverage >= 0 && b.savings_coverage <= 1), `${label} coverage`)
  if (b.net_savings_usd !== null) close(b.gross_savings_usd - b.write_premium_usd, b.net_savings_usd, `${label} gross-write=net`)
  assert.ok(b.cache_covered_input_tokens <= b.total_input_tokens, `${label} covered <= total`)
  for (const [k, v] of Object.entries(b)) {
    if (typeof v === 'number') assert.ok(Number.isFinite(v), `${label}.${k} = ${v}`)
  }
}

function assertConserved(parts, whole, label) {
  for (const f of SUM_FIELDS) {
    close(parts.reduce((s, p) => s + p[f], 0), whole[f], `${label}.${f}`)
  }
  for (const f of SAVINGS_FIELDS) {
    const priced = parts.filter(p => p[f] !== null)
    if (whole[f] === null) assert.equal(priced.length, 0, `${label}.${f} null`)
    else close(priced.reduce((s, p) => s + p[f], 0), whole[f], `${label}.${f}`)
  }
}

test('cross-dimension conservation: by_day / by_model / by_model_family(+variants) / by_tool / by_project sum to totals', () => {
  withDb((hostDb, pricing) => {
    const models = ['claude-sonnet-4-6', 'claude-opus-5-5-high', 'claude-opus-5-5', 'gpt-5', 'gpt-4o-2024-08-06', 'gemini-4-neon-high', 'kimi-code/k3.1-pro', 'zz-unpriced-model', null]
    const tools = ['claude_cli', 'codex_cli', 'kimi_cli', 'antigravity', 'otlp-sdk']
    const billing = ['subscription', 'api_key', null, 'proxied_dedup', 'credit']
    const rows = []
    for (let i = 0; i < 90; i += 1) {
      rows.push(ev({
        ts_ms: NOW - (i % 5) * 24 * HOUR - 1_000 - i,
        session_id: `cons-${i % 7}`,
        project_id: i % 4 === 0 ? null : `proj-${i % 3}`,
        source_app: tools[i % tools.length],
        model: models[i % models.length],
        billing_source: billing[i % billing.length],
        tokens_in: i % 6 === 0 ? null : 1_000 + i * 17,
        tokens_out: 100 + i,
        tokens_cache_rd: i % 3 === 0 ? null : i * 1_111,
        tokens_cache_wr: i % 2 === 0 ? null : i * 37,
        tokens_reasoning: i % 5 === 0 ? i : null,
        cost_usd: i % 4 === 1 ? 0.01 * i : (i % 4 === 2 ? 0 : null),
      }))
    }
    hostDb.appendEventsBatch(rows)
    const r = queryCacheAnalytics(hostDb, pricing, { sinceMs: NOW - 10 * 24 * HOUR, untilMs: NOW, resolveProject: raw => raw })
    assert.ok(r.totals.calls > 0 && r.totals.api_cost_usd > 0 && r.totals.sub_cost_usd > 0)
    assert.ok(r.totals.net_savings_usd !== null && r.totals.savings_coverage < 1)
    assertBucketSane(r.totals, 'totals')
    for (const [dim, list] of [['by_day', r.by_day], ['by_model', r.by_model], ['by_model_family', r.by_model_family], ['by_tool', r.by_tool], ['by_project', r.by_project]]) {
      list.forEach((b, i) => assertBucketSane(b, `${dim}[${i}]`))
      assertConserved(list, r.totals, dim)
    }
    for (const fam of r.by_model_family) {
      fam.variants.forEach((v, i) => assertBucketSane(v, `${fam.family}.variants[${i}]`))
      assertConserved(fam.variants, fam, `${fam.family}.variants`)
    }
    for (const ins of r.insights) {
      assert.doesNotMatch(`${ins.title} ${ins.detail}`, /NaN|undefined|null|Infinity/)
    }
  })
})

test('frontend keeps the two ledgers in separate cells and never merges them into one total', () => {
  const src = fs.readFileSync(new URL('../src/components/UsageCachePage.tsx', import.meta.url), 'utf8')
  const mixed = src.split('\n').filter(line => line.includes('api_cost_usd') && line.includes('sub_cost_usd'))
  // the only line touching both ledgers is the shared bar scale (Math.max), never a sum or a fallback
  assert.deepEqual(mixed.map(l => l.trim().startsWith('() => Math.max(0.01')), mixed.map(() => true), mixed.join('\n'))
  assert.doesNotMatch(src, /api_cost_usd\s*\+|\+\s*\w*\.?sub_cost_usd|api_cost_usd\s*\?\?|sub_cost_usd\s*\?\?/)
})

test('HTTP /api/v1/usage/summary clamps days, filters by resolved project_id and source_app; pricing refresh is honest offline', async () => {
  const yunnaHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-m2-home-'))
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-m2-user-'))
  const stack = await startYunnaStack({
    yunnaHome,
    homeDir: fakeHome,
    hostId: 'device-m2',
    port: 0,
    bindHost: '127.0.0.1',
    watch: false,
    probes: {
      networkPricing: false,
      allowSystemHostProbe: false,
      probeTailscale: async () => ({ available: false, running: false, reason: 'probe_disabled_in_test', self: null, peers: [], suggested_hub_urls: [] }),
    },
  })
  try {
    const t = Date.now()
    stack.hostDb.appendEventsBatch([
      ev({ ts_ms: t - HOUR, project_id: 'alpha', model: 'claude-sonnet-4-6', billing_source: 'subscription', tokens_in: 10, tokens_out: 1, tokens_cache_rd: 90, tokens_cache_wr: 0 }),
      ev({ ts_ms: t - 2 * HOUR, project_id: '@laptop/alpha', source_app: 'otlp-sdk', model: 'gpt-5', billing_source: 'api_key', tokens_in: 20, tokens_out: 1, tokens_cache_rd: 0 }),
      ev({ ts_ms: t - 3 * 24 * HOUR, project_id: 'beta', source_app: 'otlp-sdk', model: 'gpt-5', billing_source: 'api_key', tokens_in: 30, tokens_out: 1, tokens_cache_rd: 0 }),
    ])
    const get = async qs => {
      const res = await fetch(`${stack.endpoint.url}/api/v1/usage/summary${qs}`)
      assert.equal(res.status, 200, qs)
      return res.json()
    }
    for (const [qs, days] of [['?days=0', 1], ['?days=-7', 1], ['?days=abc', 30], ['?days=', 30], ['?days=99999', 365], ['?days=1e400', 30], ['?days=2.9', 2], ['', 30]]) {
      const body = await get(qs)
      assert.equal(body.days, days, qs)
      assert.equal(body.until_ms - body.since_ms, days * 24 * HOUR, qs)
    }
    assert.equal((await get('?days=1')).totals.calls, 2)
    assert.equal((await get('?days=7')).totals.calls, 3)
    const alpha = await get('?days=7&project_id=alpha')
    assert.equal(alpha.totals.calls, 2, 'raw device-prefixed key resolves into alpha')
    assert.deepEqual(alpha.by_project.map(p => p.project), ['alpha'])
    const otlp = await get('?days=7&source_app=otlp-sdk')
    assert.equal(otlp.totals.calls, 2)
    assert.equal(otlp.totals.sub_cost_usd, 0)
    assert.equal((await get('?days=7&project_id=nope')).totals.cache_hit_rate, null)

    const refresh = await fetch(`${stack.endpoint.url}/api/v1/pricing/refresh`, { method: 'POST' })
    assert.equal(refresh.status, 200)
    const refreshBody = await refresh.json()
    assert.equal(refreshBody.refreshed, false)
    assert.equal(refreshBody.reason, 'network_disabled')
  } finally {
    await stack.close()
    fs.rmSync(yunnaHome, { recursive: true, force: true })
    fs.rmSync(fakeHome, { recursive: true, force: true })
  }
})
