#!/usr/bin/env node
// Deterministic end-to-end self-verification of Yunna's 4 core pipelines and 100% of API_ROUTES.
// Produces zero-timestamp canonical evidence JSON + reproducible sha256 + cross-model guard_diff.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  API_PATHS,
  API_ROUTES,
  SSE_QUOTA_UPDATED_EVENT_NAME,
  SSE_TRACE_EVENT_NAME,
  SUBSCRIPTION_QUOTA_PROVIDERS,
  assertRouteResponse,
  isTraceEventEnvelope,
  sessionHandoffPath,
  sessionTopicCandidatesPath,
  sessionTopicLinkPath,
} from '../server/contracts/api-contract.mjs'
import { importChatArchive } from '../server/core-db/archive-import.mjs'
import { openHostDb } from '../server/core-db/host-db.mjs'
import { startYunnaStack } from '../server/index.mjs'
import { callRecallTool } from '../server/recall-mcp.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const FIXED_NOW_MS = 1_700_000_000_000
// A path can serve multiple contracts (e.g. GET and PUT config). Verify each ID.
const PATH_GROUPS = new Set(API_ROUTES.map(r => r.path ?? r.paths?.join('|') ?? String(r.pattern))).size

const GUARD_PATH_PATTERNS = [
  /^scripts\/check-.*\.mjs$/,
  /^scripts\/guard-waivers\.json$/,
  /^scripts\/verify-pipelines\.mjs$/,
  /^tsconfig.*\.json$/,
  /^package\.json$/,
  /^\.githooks\//,
  /^\.github\/workflows\//,
]

function isGuardFile(relPath) {
  return GUARD_PATH_PATTERNS.some(re => re.test(relPath))
}

function runGitStrict(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function resolveDefaultBaseRef(explicitBase) {
  if (explicitBase) return explicitBase
  if (process.env.YUNNA_GUARD_BASE) return process.env.YUNNA_GUARD_BASE
  for (const candidate of ['main', 'origin/main']) {
    try {
      const baseSha = runGitStrict(['rev-parse', '--verify', candidate]).trim()
      const headSha = runGitStrict(['rev-parse', 'HEAD']).trim()
      if (baseSha && headSha && baseSha !== headSha) return candidate
    } catch (err) {
      void err
    }
  }
  return null
}

function collectGuardDiff(baseRef = null) {
  const touched = new Set()
  const resolvedBase = resolveDefaultBaseRef(baseRef)
  let errorNote = null

  try {
    const statusOut = runGitStrict(['status', '--porcelain', '-uall'])
    for (const line of statusOut.split('\n')) {
      if (!line.trim()) continue
      const file = line.slice(3).trim().split(' -> ').pop()
      if (file && isGuardFile(file)) touched.add(file)
    }
  } catch (err) {
    errorNote = `git status failed: ${err instanceof Error ? err.message : String(err)}`
  }

  if (resolvedBase) {
    try {
      const diffOut = runGitStrict(['diff', '--name-only', `${resolvedBase}...HEAD`])
      for (const line of diffOut.split('\n')) {
        const file = line.trim()
        if (file && isGuardFile(file)) touched.add(file)
      }
      // Enforce monotonic waiver ratchet against baseRef: no (rule, file) count may increase.
      let baseWaiversRaw = null
      try {
        baseWaiversRaw = runGitStrict(['show', `${resolvedBase}:scripts/guard-waivers.json`])
      } catch (err) {
        void err // baseRef may predate guard-waivers.json
      }
      if (baseWaiversRaw) {
        const baseWaivers = JSON.parse(baseWaiversRaw)
        const curWaivers = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'guard-waivers.json'), 'utf8'))
        for (const [rule, fileMap] of Object.entries(curWaivers)) {
          if (rule.startsWith('_') || !fileMap || typeof fileMap !== 'object') continue
          for (const [file, curCount] of Object.entries(fileMap)) {
            const prevCount = baseWaivers?.[rule]?.[file] ?? 0
            assert.ok(
              curCount <= prevCount,
              `Waiver ratchet violation vs ${resolvedBase}: ${rule} in ${file} increased from ${prevCount} to ${curCount}`
            )
          }
        }
      }
    } catch (err) {
      if (err instanceof assert.AssertionError) throw err
      errorNote = `git diff ${resolvedBase}...HEAD failed: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  return { files: [...touched].sort(), baseRef: resolvedBase, errorNote }
}

function computeCodeTreeSha256() {
  const hash = crypto.createHash('sha256')
  const roots = ['bin', 'server', 'src', 'scripts']
  const singleFiles = ['package.json', 'tsconfig.json', 'tsconfig.server.json']
  const relPaths = []

  const walk = relDir => {
    const absDir = path.join(ROOT, relDir)
    if (!fs.existsSync(absDir)) return
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'dist') continue
      const childRel = `${relDir}/${ent.name}`
      if (ent.isDirectory()) walk(childRel)
      else if (ent.isFile()) relPaths.push(childRel)
    }
  }
  for (const r of roots) walk(r)
  for (const f of singleFiles) {
    if (fs.existsSync(path.join(ROOT, f))) relPaths.push(f)
  }
  relPaths.sort()
  for (const rel of relPaths) {
    hash.update(rel)
    hash.update('\0')
    hash.update(fs.readFileSync(path.join(ROOT, rel)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

function verifyContractDeclarationParity() {
  const dtsText = fs.readFileSync(path.join(ROOT, 'server', 'contracts', 'api-contract.d.mts'), 'utf8')
  const match = dtsText.match(/API_PATHS:\s*Readonly<\{([\s\S]*?)\}>/)
  assert.ok(match, 'api-contract.d.mts must declare API_PATHS: Readonly<{ ... }>')
  const dtsKeys = [...match[1].matchAll(/^\s*([A-Za-z0-9_]+)\s*:/gm)].map(m => m[1]).sort()
  const mjsKeys = Object.keys(API_PATHS).sort()
  assert.deepEqual(dtsKeys, mjsKeys, 'api-contract.d.mts API_PATHS keys must match api-contract.mjs 1:1')
}

async function readFirstSseEvent(streamUrl, targetEvent, triggerFn) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 4_000)
  try {
    const res = await fetch(streamUrl, { signal: ac.signal })
    assert.equal(res.status, 200)
    assert.ok(String(res.headers.get('content-type') || '').includes('text/event-stream'))
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    await triggerFn()
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const blocks = buf.split('\n\n')
      buf = blocks.pop() ?? ''
      for (const block of blocks) {
        const lines = block.split('\n')
        const evLine = lines.find(l => l.startsWith('event:'))
        const dataLine = lines.find(l => l.startsWith('data:'))
        if (!evLine || !dataLine) continue
        const eventName = evLine.slice(6).trim()
        if (eventName !== targetEvent) continue
        return { eventName, data: JSON.parse(dataLine.slice(5).trim()), hasId: lines.some(l => l.startsWith('id:')) }
      }
    }
    throw new Error(`SSE stream closed before emitting ${targetEvent}`)
  } finally {
    clearTimeout(timer)
    ac.abort()
  }
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalize(value[key])
    }
    return out
  }
  return value
}

async function fetchContractJson(covered, routeId, url, init = {}) {
  const res = await fetch(url, init)
  const data = await res.json()
  assert.equal(res.status, 200, `Route ${routeId} expected HTTP 200, got ${res.status}: ${JSON.stringify(data)}`)
  assertRouteResponse(routeId, data)
  covered.add(routeId)
  return data
}

export async function runPipelineVerification({ baseRef = null } = {}) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunna-verify-'))
  const hubHome = path.join(workDir, 'hub')
  const spokeHome = path.join(workDir, 'spoke')
  const fakeUserHome = path.join(workDir, 'empty-home')
  const coldDbPath = path.join(workDir, 'cold-recall.db')
  const archiveMdPath = path.join(workDir, 'sample-archive.md')
  const fakeMuseLab = path.join(fakeUserHome, 'muse-lab')
  fs.mkdirSync(path.join(fakeMuseLab, 'showcase'), { recursive: true })
  fs.writeFileSync(path.join(fakeMuseLab, 'showcase', 'index.html'), '<!doctype html><title>Muse</title>\n', 'utf8')

  const fixedNow = () => FIXED_NOW_MS
  const fakeProbes = {
    networkPricing: false,
    allowSystemHostProbe: false,
    now: fixedNow,
    probeSubscriptionQuota: async ({ provider }) => ({
      status: 'ok', source: 'fixture',
      windows: [{
        key: 'weekly', label: SUBSCRIPTION_QUOTA_PROVIDERS.find(p => p.id === provider).weeklyLabel,
        used_percent: 42, window_minutes: 10080, resets_at: new Date(FIXED_NOW_MS + 86_400_000).toISOString(),
      }],
    }),
    upgradeService: {
      check: async () => ({ current: '0.1.0', latest: '0.2.0', available: true, code: 'available' }),
      upgrade: async ({ version }) => ({ ok: version === '0.2.0', code: 'restart' }),
    },
    probeStorage: async () => ({
      home: fakeUserHome, volume: { total_bytes: 1e9, used_bytes: 4e8, free_bytes: 6e8 }, snapshots: 1,
      complete: true, warnings: [], items: [{ kind: 'dev', path: '~/.cache', bytes: 2e8 }],
      projects: [], mirrors: [], inventory: [], warm: null, archives: [],
    }),
    probeFleet: async () => ({
      observed_ms: FIXED_NOW_MS, devices: [], reclaim_bytes: 0, inventory_complete: true,
      pools: [
        { id: 'colab', online: true, balance_ccu: 90, safe_watermark: 50, active_sessions: 0, burn_rate_ccu_per_hour: 0, cold_start_s: 90 },
        { id: 'flow', online: false },
      ],
    }),
    probeTailscale: async () => ({
      available: false,
      running: false,
      reason: 'probe_disabled_in_verify',
      self: null,
      peers: [{ host_name: 'verify-storage', os: 'macos', online: true }],
      suggested_hub_urls: [],
    }),
    museLabDir: fakeMuseLab,
    openMuseShowcase: async () => ({ ok: true, opened: true }),
  }
  const coveredRoutes = new Set()

  const hub = await startYunnaStack({
    yunnaHome: hubHome,
    homeDir: fakeUserHome,
    hostId: 'verify-hub',
    port: 0,
    bindHost: '127.0.0.1',
    hubMode: true,
    watch: false,
    probes: fakeProbes,
  })
  const spoke = await startYunnaStack({
    yunnaHome: spokeHome,
    homeDir: fakeUserHome,
    hostId: 'verify-spoke',
    port: 0,
    bindHost: '127.0.0.1',
    watch: false,
    probes: fakeProbes,
  })

  try {
    assert.ok(typeof hub.syncToken === 'string' && hub.syncToken.length >= 16, 'Hub must initialize syncToken')
    const authHeaders = { Authorization: `Bearer ${hub.syncToken}` }

    // 1. Control & Discovery routes
    const health = await fetchContractJson(coveredRoutes, 'health', `${hub.endpoint.url}${API_PATHS.health}`)
    const presence = await fetchContractJson(coveredRoutes, 'presence', `${hub.endpoint.url}${API_PATHS.presence}`)
    const upgradeUrl = hub.endpoint.url + API_PATHS.upgrade
    const release = await fetchContractJson(coveredRoutes, 'upgrade.status', upgradeUrl)
    const installation = await fetchContractJson(coveredRoutes, 'upgrade.install', upgradeUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: release.latest }),
    })
    assert.equal(installation.ok, true)
    const cfgGet = await fetchContractJson(coveredRoutes, 'config.get', `${spoke.endpoint.url}${API_PATHS.config}`)
    const cfgPut = await fetchContractJson(coveredRoutes, 'config.put', `${spoke.endpoint.url}${API_PATHS.config}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ onboarding_completed: true }),
    })
    const detected = await fetchContractJson(coveredRoutes, 'collectors.detect', `${spoke.endpoint.url}${API_PATHS.collectorsDetect}`)
    assert.ok(detected.collectors.every(c => c.found === false), 'detectAll must honor injected empty homeDir')
    await fetchContractJson(coveredRoutes, 'collectors.rescan', `${spoke.endpoint.url}${API_PATHS.collectorsRescan}`, { method: 'POST' })
    const tsStatus = await fetchContractJson(coveredRoutes, 'tailscale.status', `${spoke.endpoint.url}${API_PATHS.tailscaleStatus}`)
    await fetchContractJson(coveredRoutes, 'pricing.refresh', `${hub.endpoint.url}${API_PATHS.pricingRefresh}`, { method: 'POST' })

    // 2. Pair Spoke -> Hub & verify real SSE live frame push end-to-end
    const paired = await fetchContractJson(coveredRoutes, 'tailscale.pair', `${spoke.endpoint.url}${API_PATHS.tailscalePair}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'spoke', hub_url: hub.endpoint.url, token: hub.syncToken }),
    })

    // 3. Ingest OTLP: 1 OpenAI API paid (inclusive input) + 1 Anthropic subscription (net input),
    //    while subscribed to /api/v1/stream to verify real SSE event name + envelope shape!
    const t0Ns = String((FIXED_NOW_MS - 120_000) * 1_000_000)
    const t1Ns = String((FIXED_NOW_MS - 60_000) * 1_000_000)
    const otlpPayload = {
      resourceSpans: [{
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'verify-suite' } }] },
        scopeSpans: [{
          spans: [
            {
              traceId: '11111111111111111111111111111111',
              spanId: '1111111111111111',
              name: 'verify-openai-call',
              startTimeUnixNano: t0Ns,
              endTimeUnixNano: String(Number(t0Ns) + 200_000_000),
              attributes: [
                { key: 'gen_ai.system', value: { stringValue: 'openai' } },
                { key: 'gen_ai.response.model', value: { stringValue: 'gpt-5' } },
                { key: 'gen_ai.usage.input_tokens', value: { intValue: '10000' } },
                { key: 'gen_ai.usage.cache_read.input_tokens', value: { intValue: '7500' } },
                { key: 'gen_ai.usage.output_tokens', value: { intValue: '500' } },
                { key: 'yunna.project_id', value: { stringValue: 'verify-proj' } },
                { key: 'yunna.session_id', value: { stringValue: 'sess-alpha' } },
              ],
            },
            {
              traceId: '22222222222222222222222222222222',
              spanId: '2222222222222222',
              name: 'verify-anthropic-sub',
              startTimeUnixNano: t1Ns,
              endTimeUnixNano: String(Number(t1Ns) + 300_000_000),
              attributes: [
                { key: 'gen_ai.system', value: { stringValue: 'anthropic' } },
                { key: 'gen_ai.response.model', value: { stringValue: 'claude-sonnet-4-6' } },
                { key: 'gen_ai.usage.input_tokens', value: { intValue: '1000' } },
                { key: 'gen_ai.usage.cache_read.input_tokens', value: { intValue: '3000' } },
                { key: 'gen_ai.usage.output_tokens', value: { intValue: '400' } },
                { key: 'yunna.billing_source', value: { stringValue: 'subscription' } },
                { key: 'yunna.project_id', value: { stringValue: 'verify-proj' } },
                { key: 'yunna.session_id', value: { stringValue: 'sess-beta' } },
              ],
            },
          ],
        }],
      }],
    }
    let otlp1 = null
    const sseFrame = await readFirstSseEvent(`${spoke.endpoint.url}${API_PATHS.stream}?views=all`, SSE_TRACE_EVENT_NAME, async () => {
      // A control frame arrives first. It must not consume the first ledger event.
      const refreshed = await fetchContractJson(coveredRoutes, 'quota.subscriptions.refresh', spoke.endpoint.url + API_PATHS.subscriptionQuotaRefresh, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'codex' }),
      })
      assert.deepEqual(refreshed.providers.filter(p => p.status === 'ok').map(p => p.provider), ['codex'])
      otlp1 = await fetchContractJson(coveredRoutes, 'otlp.traces', `${spoke.endpoint.url}${API_PATHS.otlpTraces}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(otlpPayload),
      })
    })
    assert.equal(sseFrame.eventName, SSE_TRACE_EVENT_NAME, 'SSE frame event name must match SSE_TRACE_EVENT_NAME')
    assert.equal(sseFrame.hasId, true)
    assert.equal(sseFrame.data.id, 1)
    assert.equal(isTraceEventEnvelope(sseFrame.data), true, 'SSE pushed payload must satisfy isTraceEventEnvelope')
    assert.equal(typeof sseFrame.data.id, 'number', 'SSE pushed payload must carry numeric id for client guard')
    coveredRoutes.add('stream')

    const otlpReplay = await fetchContractJson(coveredRoutes, 'otlp.traces', `${spoke.endpoint.url}${API_PATHS.otlpTraces}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(otlpPayload),
    })
    assert.equal(otlp1.ingested_events, 2)
    assert.equal(otlpReplay.ingested_events, 0, 'Duplicate OTLP trace ingest must be idempotent')

    // 5. Sync routes + negative security/boundary assertions
    const syncNow = await fetchContractJson(coveredRoutes, 'sync.now', `${spoke.endpoint.url}${API_PATHS.syncNow}`, { method: 'POST' })
    const syncStatus = await fetchContractJson(coveredRoutes, 'sync.status', `${hub.endpoint.url}${API_PATHS.syncStatus}`, { headers: authHeaders })
    const handshake = await fetchContractJson(coveredRoutes, 'sync.handshake', `${hub.endpoint.url}${API_PATHS.syncHandshake}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ host: 'verify-probe-peer', cursors: {} }),
    })
    const pulled = await fetchContractJson(coveredRoutes, 'sync.pull', `${hub.endpoint.url}${API_PATHS.syncPull}?cursors=%7B%7D&limit=10`, {
      headers: authHeaders,
    })
    const pushed = await fetchContractJson(coveredRoutes, 'sync.push', `${hub.endpoint.url}${API_PATHS.syncPush}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ host: 'verify-spoke', events: [], trace_links: [] }),
    })

    const badAuthRes = await fetch(`${hub.endpoint.url}${API_PATHS.syncHandshake}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer invalid-token' },
      body: JSON.stringify({ host: 'intruder', cursors: {} }),
    })
    assert.equal(badAuthRes.status, 401, 'Invalid sync token must be rejected with 401')

    const badCursorRes = await fetch(`${hub.endpoint.url}${API_PATHS.syncPull}?cursors=%7Bbad`, { headers: authHeaders })
    assert.equal(badCursorRes.status, 400, 'Malformed cursors query must return 400')

    // 6. Board, Sessions, Timeline, Topic Link, Events, Search, Usage/Cache Analytics
    const sessions = await fetchContractJson(coveredRoutes, 'sessions.list', `${hub.endpoint.url}${API_PATHS.sessions}?limit=20`)
    const timeline = await fetchContractJson(coveredRoutes, 'sessions.timeline', `${hub.endpoint.url}${API_PATHS.sessionsTimeline}?session_ids=sess-alpha,sess-beta`)
    const handoff = await fetchContractJson(coveredRoutes, 'sessions.handoff', `${hub.endpoint.url}${sessionHandoffPath('sess-beta')}`)
    assert.equal(handoff.project_id, 'verify-proj')
    assert.match(handoff.prompt, /请先只读核对当前分支与工作区现状，再继续推进/)
    const candidates = await fetchContractJson(coveredRoutes, 'sessions.topicCandidates', `${hub.endpoint.url}${sessionTopicCandidatesPath('sess-beta')}`)
    await fetchContractJson(coveredRoutes, 'sessions.topicLink', `${hub.endpoint.url}${sessionTopicLinkPath('sess-beta')}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parent_session_id: 'sess-alpha' }),
    })
    const board = await fetchContractJson(coveredRoutes, 'board.summary', `${hub.endpoint.url}${API_PATHS.boardSummary}?window_hours=168`)
    assert.equal(board.topics.length, 1, 'Manual topic link must merge sess-beta under sess-alpha')
    assert.equal(board.totals.total_tokens, 14_900)
    const fleet = await fetchContractJson(coveredRoutes, 'fleet.status', `${hub.endpoint.url}${API_PATHS.fleet}?workload=blender_3d`)
    assert.equal(fleet.recommendation.target_id, 'colab')
    assert.equal(fleet.cleanup_prompt, null)
    assert.deepEqual(fleet.layers, { personal: [], cloud: ['colab'], studio: ['flow'] })
    assert.deepEqual(fleet.archive_candidates, [])
    const storageUrl = hub.endpoint.url + API_PATHS.storageAudit
    const audit = await fetchContractJson(coveredRoutes, 'fleet.storageAudit', storageUrl + '?host=verify-storage&refresh=1')
    assert.equal(audit.complete, true)
    const review = await fetchContractJson(coveredRoutes, 'fleet.storagePrompt', storageUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ host: audit.host, observed_ms: audit.observed_ms, selected: [audit.cleanup[0].id] }),
    })
    assert.equal(review.reclaim_bytes, 2e8)
    assert.match(review.prompt, /逐项明确确认/)
    assert.ok(cfgGet.providers.length && cfgGet.providers.every(p => !p.enabled))
    const events = await fetchContractJson(coveredRoutes, 'events.list', `${hub.endpoint.url}${API_PATHS.events}?limit=10`)
    const search = await fetchContractJson(coveredRoutes, 'events.search', `${hub.endpoint.url}${API_PATHS.eventsSearch}?q=verify&limit=1`)
    assert.equal(search.events.length, 1, 'events.search must strictly respect limit=1')

    const usage = await fetchContractJson(coveredRoutes, 'usage.summary', `${hub.endpoint.url}${API_PATHS.usageSummary}?days=30`)
    assert.equal(usage.totals.calls, 2)
    assert.ok(usage.totals.api_cost_usd > 0, 'API paid ledger must be strictly positive for OpenAI API call')
    assert.ok(usage.totals.sub_cost_usd > 0, 'Subscription equivalent ledger must be strictly positive for Anthropic sub call')
    assert.equal(usage.totals.tokens_in, 3500)
    assert.equal(usage.totals.tokens_cache_rd, 10500)
    assert.ok(Math.abs(usage.totals.cache_hit_rate - 0.75) < 1e-9)

    const quotaUrl = hub.endpoint.url + API_PATHS.subscriptionQuota
    const signal = await readFirstSseEvent(hub.endpoint.url + API_PATHS.stream, SSE_QUOTA_UPDATED_EVENT_NAME, async () => {
      const cold = await fetchContractJson(coveredRoutes, 'quota.subscriptions', quotaUrl + '?trigger_refresh=1')
      assert.ok(cold.providers.every(p => p.status === 'pending' && p.refreshing))
    })
    assert.equal(signal.hasId, false)
    assert.deepEqual(signal.data, { observed_at_ms: FIXED_NOW_MS, providers: [SUBSCRIPTION_QUOTA_PROVIDERS[0].id] })
    const quota = await fetchContractJson(coveredRoutes, 'quota.subscriptions', quotaUrl)
    assert.equal(quota.host_id, 'verify-hub')
    assert.equal(quota.usage_scope, 'synced_hosts')
    assert.ok(quota.providers.every(p => p.windows[0].used_percent === 42 && !p.refreshing && !p.expired))
    const claude = quota.providers.find(p => p.provider === 'claude')
    assert.equal(claude.weekly_calls, 1)
    assert.equal(claude.weekly_est_usd, Number(usage.totals.sub_cost_usd.toFixed(6)))
    assert.throws(() => assertRouteResponse('quota.subscriptions', { ...quota, providers: [] }), /YUNNA_CONTRACT_VIOLATION/)
    const recallQuota = callRecallTool('yunna_get_subscription_quota', { provider: 'claude' }, { dbPath: hub.hostDb.path, now: fixedNow })
    const { refreshing, ...cached } = claude
    assert.deepEqual(recallQuota.structuredContent.providers, [cached])

    const ledgerStatus = await fetchContractJson(coveredRoutes, 'ledger.status', `${hub.endpoint.url}${API_PATHS.ledgerStatus}`)
    const ledgerCompact = await fetchContractJson(coveredRoutes, 'ledger.compact', `${hub.endpoint.url}${API_PATHS.ledgerCompact}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'ledger_only', hot_days: 30, vacuum: false }),
    })

    const museInit = await fetchContractJson(coveredRoutes, 'muse.status', `${hub.endpoint.url}${API_PATHS.museStatus}`)
    assert.equal(museInit.available, true)
    assert.equal(museInit.paused, false)
    assert.equal(museInit.showcase_available, true)
    const musePaused = await fetchContractJson(coveredRoutes, 'muse.pause', `${hub.endpoint.url}${API_PATHS.musePause}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: true }),
    })
    assert.equal(musePaused.paused, true)
    assert.equal(musePaused.phase, 'paused')
    const museResumed = await fetchContractJson(coveredRoutes, 'muse.pause', `${hub.endpoint.url}${API_PATHS.musePause}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: false }),
    })
    assert.equal(museResumed.paused, false)
    const museOpened = await fetchContractJson(coveredRoutes, 'muse.open', `${hub.endpoint.url}${API_PATHS.museOpen}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(museOpened.opened, true)

    // Assert 100% route contract coverage
    const uncovered = API_ROUTES.map(r => r.id).filter(id => !coveredRoutes.has(id))
    assert.deepEqual(uncovered, [], `Uncovered routes in API_ROUTES: ${uncovered.join(', ')}`)

    // 7. Offline Archive Import + Cold Read-only Recall MCP redaction & zero-WAL-mutation invariant
    const fakeSecret = ['sk', 'verify1234567890abcdef123456'].join('-')
    fs.writeFileSync(
      archiveMdPath,
      [
        '# Verify Archive Session',
        '',
        '## User',
        `Check synthetic token ${fakeSecret} and user@example.org`,
        '',
        '## Assistant',
        'Confirmed redaction check.',
      ].join('\n'),
      'utf8',
    )
    const imp1 = importChatArchive({ inputPath: archiveMdPath, apply: true, dbPath: coldDbPath })
    const imp2 = importChatArchive({ inputPath: archiveMdPath, apply: true, dbPath: coldDbPath })
    assert.equal(imp1.new_events, 2)
    assert.equal(imp2.new_events, 0, 'Archive import must be idempotent')

    // Ensure cold DB has no active -wal / -shm before Recall MCP opens it
    const coldDb = openHostDb({ dbPath: coldDbPath, hostId: 'verify-cold' })
    coldDb.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;')
    coldDb.close()
    assert.equal(fs.existsSync(`${coldDbPath}-wal`), false)

    const recallSearch = callRecallTool('yunna_search_history', { query: 'synthetic' }, { dbPath: coldDbPath, now: fixedNow })
    const packet = callRecallTool('yunna_build_handoff', { session_id: recallSearch.structuredContent.hits[0].session_id }, { dbPath: coldDbPath })
    assert.match(packet.structuredContent.prompt, /Confirmed redaction check/)
    assert.doesNotMatch(JSON.stringify(packet), /user@example\.org/)
    assert.ok(!JSON.stringify(packet).includes(fakeSecret))
    const recallText = typeof recallSearch === 'string' ? recallSearch : JSON.stringify(recallSearch)
    assert.equal(fs.existsSync(`${coldDbPath}-wal`), false, 'Cold Recall MCP must not create -wal')
    assert.equal(fs.existsSync(`${coldDbPath}-shm`), false, 'Cold Recall MCP must not create -shm')
    assert.ok(recallText.includes('synthetic'), 'Recall MCP must match archive history')
    assert.equal(recallText.includes(fakeSecret), false, 'Recall MCP must redact secret tokens')

    verifyContractDeclarationParity()
    const codeTreeSha256 = computeCodeTreeSha256()

    const evidence = canonicalize({
      schema_version: 2,
      code_tree_sha256: codeTreeSha256,
      pipeline_suite: 'core-pipelines',
      routes_covered: [...coveredRoutes].sort(),
      routes_total: API_ROUTES.length,
      path_groups: PATH_GROUPS,
      invariants: {
        subscription_quota: {
          signal: signal.eventName, control_has_id: signal.hasId, synced_calls: claude.weekly_calls,
          read_only_providers: recallQuota.structuredContent.providers.length,
        },
        sse_live_push: {
          event_name: sseFrame.eventName,
          has_numeric_id: typeof sseFrame.data.id === 'number',
          envelope_valid: isTraceEventEnvelope(sseFrame.data),
        },
        ingest: {
          otlp_first_inserted: otlp1.ingested_events,
          otlp_replay_inserted: otlpReplay.ingested_events,
          archive_first_inserted: imp1.new_events,
          archive_replay_inserted: imp2.new_events,
        },
        analytics: {
          total_calls: usage.totals.calls,
          api_cost_positive: usage.totals.api_cost_usd > 0,
          sub_cost_positive: usage.totals.sub_cost_usd > 0,
          net_tokens_in: usage.totals.tokens_in,
          cache_rd: usage.totals.tokens_cache_rd,
          hit_rate: Number(usage.totals.cache_hit_rate.toFixed(6)),
        },
        board_and_events: {
          health_service: health.service,
          presence_mood: presence.mood,
          ledger_mode: ledgerStatus.mode,
          ledger_pruned: ledgerCompact.pruned_events,
          config_host: cfgGet.host_id,
          config_updated: cfgPut.config.onboarding_completed,
          sessions_count: sessions.sessions.length,
          timeline_alpha_segments: timeline.segments['sess-alpha'].length,
          candidates_target: candidates.session_id,
          board_topics_after_link: board.topics.length,
          fleet_target: fleet.recommendation.target_id,
          total_tokens: board.totals.total_tokens,
          events_listed: events.events.length,
          search_limited_count: search.events.length,
        },
        sync: {
          tailscale_role_before_pair: tsStatus.current_role,
          paired_role: paired.role,
          pushed_inserted: syncNow.pushed_inserted,
          hub_sync_role: syncStatus.role,
          handshake_host: handshake.host,
          pulled_count: pulled.events.length,
          empty_push_inserted: pushed.inserted,
          bad_auth_status: badAuthRes.status,
          bad_cursor_status: badCursorRes.status,
        },
        recall_mcp: {
          cold_wal_mutated: fs.existsSync(`${coldDbPath}-wal`) || fs.existsSync(`${coldDbPath}-shm`),
          matched_archive: recallText.includes('synthetic'),
          secret_redacted: !recallText.includes(fakeSecret),
        },
      },
    })

    const canonicalJson = `${JSON.stringify(evidence, null, 2)}\n`
    const sha256 = crypto.createHash('sha256').update(canonicalJson, 'utf8').digest('hex')
    const guardDiff = collectGuardDiff(baseRef)

    return { evidence, canonicalJson, sha256, guardDiff }
  } finally {
    await spoke.close()
    await hub.close()
    fs.rmSync(workDir, { recursive: true, force: true })
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  // The verifier owns an empty home. Never ingest the caller's external Pi tree.
  delete process.env.PI_CODING_AGENT_DIR
  const args = process.argv.slice(2)
  const writeIdx = args.indexOf('--write')
  const writePath = writeIdx >= 0 ? args[writeIdx + 1] : null
  const baseIdx = args.indexOf('--base')
  const baseRef = baseIdx >= 0 ? args[baseIdx + 1] : null

  const { canonicalJson, sha256, guardDiff } = await runPipelineVerification({ baseRef })
  if (writePath) {
    fs.mkdirSync(path.dirname(path.resolve(writePath)), { recursive: true })
    fs.writeFileSync(path.resolve(writePath), canonicalJson, 'utf8')
  }
  console.log(`[verify-pipelines] PASSED: ${PATH_GROUPS}/${PATH_GROUPS} API routes (${API_ROUTES.length}/${API_ROUTES.length} contracts) + 4 core pipelines verified.`)
  console.log(`Evidence: core-pipelines sha256:${sha256}`)
  if (guardDiff.errorNote) {
    console.log(`GuardDiff: GUARD_DIFF_UNAVAILABLE (${guardDiff.errorNote})`)
  } else if (guardDiff.files.length === 0) {
    console.log(`GuardDiff: none${guardDiff.baseRef ? ` (vs ${guardDiff.baseRef})` : ''}`)
  } else {
    console.log(`GuardDiff: GUARD_FILES_CHANGED${guardDiff.baseRef ? ` (vs ${guardDiff.baseRef})` : ''}: [${guardDiff.files.join(', ')}]`)
  }
}
