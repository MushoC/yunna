// Read-only session projection and Board summary aggregation for Yunna.
// Extracted from server/server.mjs so HTTP transport and domain aggregation stay decoupled.

import { AGY_DUPLICATE_STEP_SQL, queryCacheAnalytics, queryUncostedUsage } from '../cache-analytics.mjs'
import { PLACEHOLDER_PREVIEW_RE } from '../topic-candidates.mjs'
import {
  buildTeleportCommand,
  deriveSessionCausalLiveness,
  getCachedAgentProcesses,
  pickDominantCausalState,
  queryLivenessSignals,
} from './liveness.mjs'

const ACTIVE_WINDOW_MS = 5 * 60_000

function readTopicLinks(hostDb) {
  const map = new Map()
  const rows = hostDb.db.prepare(`
    SELECT session_id, attrs_json, ts_ms
    FROM trace_events
    WHERE kind = 'session.topic.linked' AND session_id IS NOT NULL
    ORDER BY ts_ms ASC, seq ASC
  `).all()
  for (const r of rows) {
    try {
      const attrs = r.attrs_json ? JSON.parse(String(r.attrs_json)) : {}
      const parent = typeof attrs.parent_session_id === 'string' && attrs.parent_session_id.trim()
        ? attrs.parent_session_id.trim()
        : null
      map.set(r.session_id, parent)
    } catch (err) {
      console.warn(`[yunna-board] malformed topic link attrs for session ${r.session_id}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return map
}

function resolveRootTopicId(sessionId, parentById) {
  let cur = sessionId
  const seen = new Set([cur])
  while (parentById.has(cur)) {
    const next = parentById.get(cur)
    if (!next || seen.has(next)) break
    seen.add(next)
    cur = next
  }
  return cur
}

function deriveReadOnlyState(row, nowMs) {
  if (row.state === 'archived' || row.state === 'closed') return 'archived'
  if (row.last_status === 'error' || row.state === 'error' || row.state === 'failed') return 'error'
  const lastMs = Number(row.last_ms)
  if (lastMs > 0 && nowMs - lastMs <= ACTIVE_WINDOW_MS) return 'active'
  return 'idle'
}

function querySessionModelUsageMap(hostDb, sessionIds) {
  const bySession = new Map()
  if (!sessionIds.length || !hostDb?.db) return bySession
  const rows = hostDb.db.prepare(`
    SELECT u.session_id, u.model, u.billing_source,
           u.calls, u.tokens_in, u.tokens_out, u.tokens_cache_rd, u.tokens_cache_wr, u.cost_usd
    FROM json_each(?) AS j
    JOIN session_model_usage AS u ON u.session_id = j.value
    WHERE u.calls > 0
    -- The stored per-session rollup includes fork copies. Reverse only those contributions at read time.
    UNION ALL
    SELECT te.session_id, te.model, te.billing_source, -1, -te.tokens_in, -te.tokens_out,
           -te.tokens_cache_rd, -te.tokens_cache_wr, -te.cost_usd
    FROM trace_events te WHERE ${AGY_DUPLICATE_STEP_SQL}
      AND te.source_kind <> 'gov' AND te.session_id IS NOT NULL
  `).all(JSON.stringify(sessionIds))
  for (const row of rows) {
    let list = bySession.get(row.session_id)
    if (!list) { list = []; bySession.set(row.session_id, list) }
    list.push(row)
  }
  return bySession
}

// Keep the canonical identity for history. Only the Board needs a selectable checkout name.
function checkoutName(project, raw, cwd) {
  if (!project) return null
  const lower = project.toLowerCase()
  const dirs = String(cwd || '').replaceAll('\\', '/').split('/')
  const inside = dirs.findIndex(d => d === '.worktrees' || d === 'worktrees')
  if (inside > 0 && dirs[inside + 1] && (dirs[inside] === '.worktrees' || ['.claude', '.codex'].includes(dirs[inside - 1]))) {
    return project + '-wt-' + dirs[inside + 1]
  }
  for (const part of [raw, ...dirs]) {
    if (typeof part !== 'string' || /[/\\]/.test(part)) continue
    if (part.toLowerCase().startsWith(lower + '-wt-')) return part
    if (part.toLowerCase() === lower + '-wt') {
      const i = dirs.indexOf(part)
      if (i >= 0 && dirs[i + 1]) return part + '-' + dirs[i + 1]
    }
  }
  return project
}

export function projectSessions(
  hostDb,
  pricingService,
  resolveProject,
  { limit = 300, state = 'all', projectId = null, nowMs = Date.now() } = {},
) {
  // The picker and its topics must cover the same set, including older, infrequently used projects.
  const board = limit === null
  const rawRows = board
    ? hostDb.db.prepare(`
        SELECT session_id, parent_session_id, project_id, origin_host, source_app, state, started_ms, last_ms,
               title, first_preview, cwd, tokens_in, tokens_out, tokens_cache_rd, tokens_cache_wr, cost_usd
        FROM sessions_view WHERE state <> 'deleted' ORDER BY last_ms DESC
      `).all()
    : hostDb.querySessionsView({ limit: Math.max(limit, 600) })
  const manualLinks = readTopicLinks(hostDb)

  const parentById = new Map()
  for (const r of rawRows) {
    if (manualLinks.has(r.session_id)) {
      const target = manualLinks.get(r.session_id)
      if (target) parentById.set(r.session_id, target)
    } else if (r.parent_session_id) {
      parentById.set(r.session_id, r.parent_session_id)
    }
  }

  const sessionIds = rawRows.map(r => r.session_id)
  const usageBatch = querySessionModelUsageMap(hostDb, sessionIds)
  const uncosted = pricingService?.priceUsage ? queryUncostedUsage(hostDb) : new Map()
  const recentIdsForLiveness = rawRows
    .filter(r => Number(r.last_ms) >= nowMs - 24 * 3_600_000 && r.state !== 'archived' && r.state !== 'closed')
    .map(r => r.session_id)
  const { lastEvents, cacheBusts } = queryLivenessSignals(hostDb, recentIdsForLiveness, nowMs)
  const processSnapshot = getCachedAgentProcesses()

  const projected = []
  for (const r of rawRows) {
    const resolvedProject = resolveProject ? resolveProject(r.project_id, r.cwd) : (r.project_id ?? null)
    if (projectId && resolvedProject !== projectId) continue
    const derivedState = deriveReadOnlyState(r, nowMs)
    if (state === 'active' && derivedState !== 'active') continue
    if (state === 'archived' && derivedState !== 'archived') continue

    const usageRows = usageBatch.get(r.session_id) ?? []
    let apiUsd = 0
    let subUsd = 0
    const charge = (u, usd) => {
      if (u.billing_source === 'subscription') subUsd += usd ?? 0
      else apiUsd += usd ?? 0
    }
    let calls = 0
    let tokensIn = r.tokens_in ?? 0
    let tokensOut = r.tokens_out ?? 0
    let tokensCacheRd = r.tokens_cache_rd ?? 0
    let tokensCacheWr = r.tokens_cache_wr ?? 0

    if (usageRows.length > 0) {
      tokensIn = 0
      tokensOut = 0
      tokensCacheRd = 0
      tokensCacheWr = 0
      for (const u of usageRows) {
        calls += u.calls ?? 0
        tokensIn += u.tokens_in ?? 0
        tokensOut += u.tokens_out ?? 0
        tokensCacheRd += u.tokens_cache_rd ?? 0
        tokensCacheWr += u.tokens_cache_wr ?? 0
        charge(u, u.cost_usd)
      }
      for (const u of uncosted.get(r.session_id) ?? []) charge(u, pricingService.priceUsage(u.model, u).usd)
    } else if (r.cost_usd) {
      apiUsd = Number(r.cost_usd) || 0
    }

    const totalIn = tokensIn + tokensCacheRd + tokensCacheWr
    const cacheHitRate = totalIn > 0 && (tokensCacheRd > 0 || tokensCacheWr > 0)
      ? tokensCacheRd / totalIn
      : null

    const parentSessionId = parentById.get(r.session_id) ?? null
    const rootTopicId = resolveRootTopicId(r.session_id, parentById)
    const gitBranch = !board && typeof hostDb.getSessionGitBranch === 'function'
      ? hostDb.getSessionGitBranch(r.session_id)
      : null
    const projectForSession = board ? checkoutName(resolvedProject, r.project_id, r.cwd) : resolvedProject
    const { causal_state: causalState, freshness_phi: freshnessPhi } = deriveSessionCausalLiveness({
      sessionState: derivedState === 'archived' ? 'archived' : r.state,
      sourceApp: r.source_app,
      originHost: r.origin_host ?? hostDb.hostId,
      localHostId: hostDb.hostId,
      lastEventMs: r.last_ms,
      lastEvent: lastEvents.get(r.session_id) ?? null,
      processSnapshot,
      nowMs,
    })
    const cacheBust = cacheBusts.get(r.session_id) ?? null
    const teleportCmd = buildTeleportCommand({
      sessionId: r.session_id,
      sourceApp: r.source_app,
      originHost: r.origin_host ?? hostDb.hostId,
      localHostId: hostDb.hostId,
      projectId: projectForSession,
      cwd: r.cwd ?? null,
    })

    projected.push({
      session_id: r.session_id,
      parent_session_id: parentSessionId,
      root_topic_id: rootTopicId,
      manually_linked: manualLinks.has(r.session_id) && manualLinks.get(r.session_id) !== null,
      origin_host: r.origin_host ?? hostDb.hostId,
      source_app: r.source_app ?? 'unknown',
      project_id: projectForSession,
      cwd: r.cwd ?? null,
      git_branch: gitBranch,
      title: r.title || (PLACEHOLDER_PREVIEW_RE.test(r.first_preview ?? '') ? '' : r.first_preview) || '',
      first_preview: r.first_preview ?? null,
      state: derivedState,
      causal_state: causalState,
      freshness_phi: freshnessPhi,
      cache_bust: cacheBust,
      teleport_cmd: teleportCmd,
      first_event_ms: r.started_ms,
      last_event_ms: r.last_ms,
      event_count: r.event_count ?? 0,
      calls,
      tokens_in: tokensIn,
      tokens_out: tokensOut,
      tokens_cache_rd: tokensCacheRd,
      tokens_cache_wr: tokensCacheWr,
      cache_hit_rate: cacheHitRate,
      api_cost_usd: apiUsd,
      sub_cost_usd: subUsd,
    })
  }

  projected.sort((a, b) => (b.last_event_ms || 0) - (a.last_event_ms || 0))
  return board ? projected : projected.slice(0, limit)
}

export function buildBoardSummary(
  hostDb,
  pricingService,
  resolveProject,
  { windowHours = 168, nowMs = Date.now() } = {},
) {
  const sinceMs = nowMs - windowHours * 3_600_000
  const sessions = projectSessions(hostDb, pricingService, resolveProject, { limit: null, nowMs })

  const projectMap = new Map()
  const topicMap = new Map()
  const hostSet = new Set([hostDb.hostId])

  for (const s of sessions) {
    if (s.origin_host) hostSet.add(s.origin_host)
    const projKey = s.project_id || '临时 / 未归类'
    let proj = projectMap.get(projKey)
    if (!proj) {
      proj = {
        project_id: s.project_id,
        name: projKey,
        session_count: 0,
        active_count: 0,
        hosts: new Set(),
        tools: new Set(),
        api_cost_usd: 0,
        sub_cost_usd: 0,
        last_event_ms: 0,
      }
      projectMap.set(projKey, proj)
    }
    proj.session_count += 1
    if (s.state === 'active') proj.active_count += 1
    if (s.origin_host) proj.hosts.add(s.origin_host)
    if (s.source_app) proj.tools.add(s.source_app)
    proj.api_cost_usd += s.api_cost_usd
    proj.sub_cost_usd += s.sub_cost_usd
    if (s.last_event_ms > proj.last_event_ms) proj.last_event_ms = s.last_event_ms

    const tKey = s.root_topic_id
    let topic = topicMap.get(tKey)
    if (!topic) {
      topic = {
        topic_id: tKey,
        title: s.title,
        project_id: s.project_id,
        cwd: s.cwd,
        sessions: [],
        hosts: new Set(),
        tools: new Set(),
        state: 'idle',
        first_event_ms: s.first_event_ms || nowMs,
        last_event_ms: s.last_event_ms || 0,
        api_cost_usd: 0,
        sub_cost_usd: 0,
        tokens_in: 0,
        tokens_out: 0,
        tokens_cache_rd: 0,
        tokens_cache_wr: 0,
      }
      topicMap.set(tKey, topic)
    }
    topic.sessions.push(s)
    if (s.session_id === tKey && s.title) topic.title = s.title
    if (!topic.project_id && s.project_id) topic.project_id = s.project_id
    if (s.origin_host) topic.hosts.add(s.origin_host)
    if (s.source_app) topic.tools.add(s.source_app)
    if (s.state === 'active') topic.state = 'active'
    else if (s.state === 'error' && topic.state !== 'active') topic.state = 'error'
    if (s.first_event_ms && s.first_event_ms < topic.first_event_ms) topic.first_event_ms = s.first_event_ms
    if (s.last_event_ms > topic.last_event_ms) topic.last_event_ms = s.last_event_ms
    topic.api_cost_usd += s.api_cost_usd
    topic.sub_cost_usd += s.sub_cost_usd
    topic.tokens_in += s.tokens_in
    topic.tokens_out += s.tokens_out
    topic.tokens_cache_rd += s.tokens_cache_rd
    topic.tokens_cache_wr += s.tokens_cache_wr
  }

  const waveWindowMs = 24 * 3_600_000
  const bucketCount = 48
  const bucketMs = waveWindowMs / bucketCount
  const waveStartMs = nowMs - waveWindowMs
  const waveform = Array.from({ length: bucketCount }, (_, i) => ({
    index: i,
    start_ms: Math.round(waveStartMs + i * bucketMs),
    end_ms: Math.round(waveStartMs + (i + 1) * bucketMs),
    total: 0,
    by_tool: {},
  }))

  const recent = hostDb.db.prepare(`
    SELECT CAST((ts_ms - ?1) / ?2 AS INTEGER) AS idx, source_app, COUNT(*) AS events
    FROM trace_events
    WHERE ts_ms >= ?1 AND ts_ms < ?1 + ?2 * ?3 AND kind NOT LIKE 'gov.%'
    GROUP BY idx, source_app ORDER BY MIN(ts_ms)
  `).all(waveStartMs, bucketMs, bucketCount)
  for (const { idx, source_app, events } of recent) {
    waveform[idx].total += events
    waveform[idx].by_tool[source_app] = events
  }

  const topics = [...topicMap.values()]
    .map(t => {
      const totalIn = t.tokens_in + t.tokens_cache_rd + t.tokens_cache_wr
      const orderedSlices = t.sessions
        .slice()
        .sort((a, b) => (a.first_event_ms || 0) - (b.first_event_ms || 0))
      const latestSlice = t.sessions.reduce((best, cur) => (!best || (cur.last_event_ms || 0) >= (best.last_event_ms || 0) ? cur : best), null)
      const topicCausalState = pickDominantCausalState(t.sessions.map(s => s.causal_state))
      const minPhi = t.sessions.reduce((m, s) => Math.min(m, Number.isFinite(s.freshness_phi) ? s.freshness_phi : 10), 10)
      const latestCacheBust = t.sessions
        .map(s => s.cache_bust)
        .filter(Boolean)
        .sort((a, b) => b.ts_ms - a.ts_ms)[0] ?? null
      return {
        topic_id: t.topic_id,
        title: t.title,
        project_id: t.project_id,
        cwd: t.cwd,
        state: t.state,
        causal_state: topicCausalState,
        freshness_phi: minPhi,
        cache_bust: latestCacheBust,
        teleport_cmd: latestSlice?.teleport_cmd ?? '',
        latest_session_id: latestSlice?.session_id ?? t.topic_id,
        session_count: t.sessions.length,
        cross_device: t.hosts.size > 1,
        cross_tool: t.tools.size > 1,
        hosts: [...t.hosts],
        tools: [...t.tools],
        first_event_ms: t.first_event_ms,
        last_event_ms: t.last_event_ms,
        api_cost_usd: t.api_cost_usd,
        sub_cost_usd: t.sub_cost_usd,
        tokens_in: t.tokens_in,
        tokens_out: t.tokens_out,
        tokens_cache_rd: t.tokens_cache_rd,
        tokens_cache_wr: t.tokens_cache_wr,
        cache_hit_rate: totalIn > 0 && (t.tokens_cache_rd > 0 || t.tokens_cache_wr > 0)
          ? t.tokens_cache_rd / totalIn
          : null,
        slices: orderedSlices
          .map(s => ({
            session_id: s.session_id,
            parent_session_id: s.parent_session_id,
            project_id: s.project_id,
            title: s.title,
            source_app: s.source_app,
            origin_host: s.origin_host,
            state: s.state,
            causal_state: s.causal_state,
            freshness_phi: s.freshness_phi,
            cache_bust: s.cache_bust,
            teleport_cmd: s.teleport_cmd,
            first_event_ms: s.first_event_ms,
            last_event_ms: s.last_event_ms,
            tokens_in: s.tokens_in,
            tokens_out: s.tokens_out,
            tokens_cache_rd: s.tokens_cache_rd,
            tokens_cache_wr: s.tokens_cache_wr,
            api_cost_usd: s.api_cost_usd,
            sub_cost_usd: s.sub_cost_usd,
            cache_hit_rate: s.cache_hit_rate,
            manually_linked: s.manually_linked,
          })),
      }
    })
    .sort((a, b) => b.last_event_ms - a.last_event_ms)

  const projects = [...projectMap.values()]
    .map(p => ({
      project_id: p.project_id,
      name: p.name,
      session_count: p.session_count,
      active_count: p.active_count,
      hosts: [...p.hosts],
      tools: [...p.tools],
      api_cost_usd: p.api_cost_usd,
      sub_cost_usd: p.sub_cost_usd,
      last_event_ms: p.last_event_ms,
    }))
    .sort((a, b) => b.last_event_ms - a.last_event_ms)

  const cacheSummary = queryCacheAnalytics(hostDb, pricingService, { sinceMs, untilMs: nowMs }) // 只取合计，不必逐行认项目

  return {
    generated_ms: nowMs,
    host_id: hostDb.hostId,
    known_hosts: [...hostSet],
    window_hours: windowHours,
    totals: {
      topics: topics.length,
      sessions: sessions.length,
      active_sessions: sessions.filter(s => s.state === 'active').length,
      cross_device_topics: topics.filter(t => t.cross_device).length,
      api_cost_usd: cacheSummary.totals.api_cost_usd,
      sub_cost_usd: cacheSummary.totals.sub_cost_usd,
      total_tokens: cacheSummary.totals.total_input_tokens + cacheSummary.totals.tokens_out,
      cache_hit_rate: cacheSummary.totals.cache_hit_rate,
      net_savings_usd: cacheSummary.totals.net_savings_usd,
    },
    waveform,
    projects,
    topics,
  }
}
