import assert from 'node:assert/strict'
import test from 'node:test'
import {
  canonicalModelFamily,
  computeCacheHitRate,
  computeCacheSavingsUsd,
  normalizeOtlpCacheTokens,
  queryCacheAnalytics,
  queryUncostedUsage,
} from '../server/cache-analytics.mjs'
import { openHostDb, randomSpanId, randomTraceId } from '../server/core-db/host-db.mjs'
import { ulid } from '../server/lib/ulid.mjs'
import { buildBoardSummary, projectSessions } from '../server/projections/board-summary.mjs'
import { createPricingService } from '../server/pricing/pricing-service.mjs'

test('normalizeOtlpCacheTokens separates inclusive providers (OpenAI/Gemini/DeepSeek) from net providers (Anthropic)', () => {
  // OpenAI reports prompt_tokens=10000 including cached=8000 -> net input must be 2000
  const openai = normalizeOtlpCacheTokens({
    provider: 'openai',
    inputTokens: 10_000,
    cacheReadTokens: 8_000,
  })
  assert.equal(openai.tokens_in, 2_000)
  assert.equal(openai.tokens_cache_rd, 8_000)
  assert.equal(openai.cache_norm, 'deducted_inclusive_input')

  // Anthropic reports input_tokens=2000 separately from cache_read=8000 and cache_write=1000
  const anthropic = normalizeOtlpCacheTokens({
    provider: 'anthropic',
    inputTokens: 2_000,
    cacheReadTokens: 8_000,
    cacheWriteTokens: 1_000,
  })
  assert.equal(anthropic.tokens_in, 2_000)
  assert.equal(anthropic.tokens_cache_rd, 8_000)
  assert.equal(anthropic.tokens_cache_wr, 1_000)
  assert.equal(anthropic.cache_norm, 'anthropic_native_net')
})

test('computeCacheHitRate uses full denominator and stays honest null when cache telemetry is missing', () => {
  // Full denominator: 8000 / (1000 + 8000 + 1000) = 0.8
  const rate = computeCacheHitRate({ tokens_in: 1_000, tokens_cache_rd: 8_000, tokens_cache_wr: 1_000, hasCacheTelemetry: true })
  assert.ok(Math.abs(rate - 0.8) < 1e-9)

  // Missing cache telemetry -> null (never fabricated 0%)
  assert.equal(computeCacheHitRate({ tokens_in: 5_000, tokens_cache_rd: 0, tokens_cache_wr: 0, hasCacheTelemetry: false }), null)
})

test('computeCacheSavingsUsd deducts cache write premium and returns null when prices are missing', () => {
  // Anthropic Sonnet-like pricing: input $3/M, cache_read $0.3/M, cache_create $3.75/M
  // 1M cache_read saves $2.70; 1M cache_write costs extra $0.75 -> net $1.95
  const res = computeCacheSavingsUsd({
    tokens_cache_rd: 1_000_000,
    tokens_cache_wr: 1_000_000,
    priceSpec: { input: 3, cache_read: 0.3, cache_create: 3.75 },
  })
  assert.ok(Math.abs(res.gross_usd - 2.7) < 1e-9)
  assert.ok(Math.abs(res.write_premium_usd - 0.75) < 1e-9)
  assert.ok(Math.abs(res.net_usd - 1.95) < 1e-9)
  assert.equal(res.has_write_cost, true)

  // Missing cache_create price when cache_write > 0 -> honest null
  const missingWr = computeCacheSavingsUsd({
    tokens_cache_rd: 1_000_000,
    tokens_cache_wr: 100_000,
    priceSpec: { input: 3, cache_read: 0.3, cache_create: null },
  })
  assert.equal(missingWr.net_usd, null)
  assert.equal(missingWr.reason, 'missing_cache_write_price')
})

test('queryCacheAnalytics separates API paid and Subscription equivalent ledgers cleanly', () => {
  const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'test-host' })
  const pricing = createPricingService({ hostDb, network: false })
  try {
    const now = Date.now()
    hostDb.appendEventsBatch([
      {
        event_id: ulid(now - 2000),
        trace_id: randomTraceId(),
        span_id: randomSpanId(),
        source_kind: 'cli',
        source_app: 'claude_code',
        origin_host: 'test-host',
        project_id: 'yunna',
        session_id: 's1',
        kind: 'llm.call',
        actor: 'agent:claude',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        status: 'ok',
        ts_ms: now - 2000,
        billing_source: 'subscription',
        tokens_in: 100_000,
        tokens_out: 10_000,
        tokens_cache_rd: 800_000,
        tokens_cache_wr: 100_000,
        cost_usd: 1.0,
      },
      {
        event_id: ulid(now - 1000),
        trace_id: randomTraceId(),
        span_id: randomSpanId(),
        source_kind: 'otlp',
        source_app: 'custom-sdk',
        origin_host: 'test-host',
        project_id: 'yunna',
        session_id: 's2',
        kind: 'llm.call',
        actor: 'custom-sdk',
        provider: 'openai',
        model: 'gpt-5',
        status: 'ok',
        ts_ms: now - 1000,
        billing_source: 'api_key',
        tokens_in: 200_000,
        tokens_out: 20_000,
        tokens_cache_rd: 800_000,
        tokens_cache_wr: null,
        cost_usd: 0.55,
      },
    ])

    const report = queryCacheAnalytics(hostDb, pricing, { sinceMs: now - 60_000 })
    assert.equal(report.totals.calls, 2)
    assert.ok(Math.abs(report.totals.sub_cost_usd - 1.0) < 1e-6)
    assert.ok(Math.abs(report.totals.api_cost_usd - 0.55) < 1e-6)
    // Total input: (100k+800k+100k) + (200k+800k) = 2M; cache_rd = 1.6M -> 80%
    assert.ok(Math.abs(report.totals.cache_hit_rate - 0.8) < 1e-6)
    assert.ok(report.totals.net_savings_usd > 0)
    assert.equal(report.by_model.length, 2)
    assert.equal(report.by_model_family.length, 2)
    assert.equal(report.by_tool.length, 2)
  } finally {
    pricing.close()
    hostDb.close()
  }
})

const agyCall = (session, step, fields = {}) => ({
  source_kind: 'cli', source_app: 'antigravity', session_id: session, project_id: session,
  model: 'gemini-4-neon', kind: 'llm.call', ts_ms: 1_800_000_000_000, billing_source: 'subscription',
  tokens_in: 30, tokens_out: 8, tokens_cache_rd: 70, cost_usd: 1.5,
  raw_ref: { agy_db: `${session}#${step}` }, ...fields,
})

test('Antigravity forks count the first step globally before date or project filters', t => {
  const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'test' })
  t.after(() => hostDb.close())
  const first = agyCall('root', 'hash_A-b', { event_id: 'a' })
  const later = first.ts_ms + 86_400_000
  hostDb.appendEventsBatch([
    agyCall('fork', 'hash_A-b', { ts_ms: later, cost_usd: null }),
    agyCall('copy', 'hash_A-b', { event_id: 'b', tokens_in: 400, cost_usd: 5 }),
    first,
    agyCall('root', 'hash_A+c=', { tokens_in: 50, cost_usd: null }),
    agyCall('fork', 'hash_A+c=', { ts_ms: later, cost_usd: null }),
  ])
  hostDb.db.exec('PRAGMA query_only = ON')
  const report = queryCacheAnalytics(hostDb, null)
  assert.equal(report.totals.calls, 2)
  assert.equal(report.totals.sub_cost_usd, 1.5)
  assert.equal(report.totals.tokens_out, 16)
  assert.equal(report.totals.cache_hit_rate, 140 / 220)
  for (const rows of [report.by_day, report.by_project, report.by_model, report.by_model_family, report.by_tool]) {
    assert.deepEqual(rows.map(r => r.total_input_tokens), [220])
  }
  assert.equal(queryCacheAnalytics(hostDb, null, { sinceMs: later }).totals.calls, 0)
  assert.equal(queryCacheAnalytics(hostDb, null, { projectId: 'copy' }).totals.calls, 0)
  const uncosted = queryUncostedUsage(hostDb)
  assert.deepEqual([...uncosted.keys()], ['root'])
  assert.equal(uncosted.get('root')[0].tokens_in, 50)
  const pricing = { priceUsage: () => ({ usd: 0.25, priced: true }) }
  const board = buildBoardSummary(hostDb, pricing, null, { nowMs: later })
  const sessions = projectSessions(hostDb, pricing, null, { limit: null, nowMs: later })
  assert.equal(sessions.reduce((n, s) => n + s.calls, 0), 2)
  assert.equal(sessions.reduce((n, s) => n + s.tokens_in, 0), 80)
  assert.equal(board.totals.sub_cost_usd, 1.75)
  assert.equal(board.topics.reduce((n, topic) => n + topic.sub_cost_usd, 0), board.totals.sub_cost_usd)
  assert.equal(hostDb.db.prepare('SELECT COUNT(*) AS n FROM trace_events').get().n, 5)
})

test('Antigravity dedup ignores local step indexes, invalid refs, other sources and excluded calls', t => {
  const hostDb = openHostDb({ dbPath: ':memory:', hostId: 'test' })
  t.after(() => hostDb.close())
  for (const id of ['first', 'second']) {
    hostDb.appendEventsBatch([
      agyCall(id, 'step:7'),
      agyCall(id, ''),
      agyCall(id, 'unused', { raw_ref: null }),
      agyCall(id, 'unused', { raw_ref_json: '{broken' }),
      agyCall(id, 'unused', { raw_ref: { agy_db: 'no-fragment' } }),
      agyCall(id, 'shared', { source_app: 'pi_cli' }),
    ])
  }
  hostDb.appendEventsBatch([
    agyCall('prior', 'shared', { ts_ms: 1, billing_source: 'proxied_dedup' }),
    agyCall('tool', 'shared', { ts_ms: 2, kind: 'tool.call', cost_usd: null, tokens_in: null, tokens_out: null, tokens_cache_rd: null }),
    agyCall('origin', 'shared'),
  ])
  assert.equal(queryCacheAnalytics(hostDb, null, { sourceApp: 'antigravity' }).totals.calls, 11)
  assert.equal(queryCacheAnalytics(hostDb, null).totals.calls, 13)
})

test('canonicalModelFamily groups thinking tiers, channel prefixes, and date snapshots cleanly', () => {
  assert.equal(canonicalModelFamily('gemini-4-neon-high'), 'gemini-4-neon')
  assert.equal(canonicalModelFamily('gemini-4-neon-xhigh'), 'gemini-4-neon')
  assert.equal(canonicalModelFamily('gemini-4-hydrogen-tiered-high'), 'gemini-4-hydrogen')
  assert.equal(canonicalModelFamily('claude-opus-5-5-high'), 'claude-opus-5-5')
  assert.equal(canonicalModelFamily('kimi-code/k3.1-pro'), 'k3.1-pro')
  assert.equal(canonicalModelFamily('claude-opus-4-1-20250805'), 'claude-opus-4-1')
})
