// 5-state causal session liveness, Hayashibara phi-accrual freshness, prompt cache-bust detector,
// shell-safe Teleport resume commands, and sanitized `/api/v1/presence` snapshot builder.

import { execFile } from 'node:child_process'
import { CAUSAL_STATES, PRESENCE_MOODS } from '../contracts/api-contract.mjs'
import { redactEgressJson, redactPrivatePaths } from '../lib/egress-redact.mjs'

const LN10 = Math.LN10
const PROCESS_CACHE_TTL_MS = 4_000
const RUNNING_WINDOW_MS = 90_000
const LONG_COMPUTE_MIN_MS = 30_000
const LONG_COMPUTE_MAX_MS = 20 * 60_000
const AWAITING_WINDOW_MS = 20 * 60_000
const INTERRUPTED_MIN_ORPHAN_MS = 45_000
const INTERRUPTED_MAX_MS = 30 * 60_000
const CACHE_BUST_LOOKBACK_MS = 6 * 3_600_000

const AGENT_APP_TO_FAMILY = Object.freeze({
  claude_code: 'claude',
  claude_cli: 'claude',
  codex: 'codex',
  codex_cli: 'codex',
  antigravity: 'antigravity',
  agy: 'antigravity',
  gemini_cli: 'gemini',
  kimi_cli: 'kimi',
  pi_cli: 'pi',
})

const PROCESS_PATTERNS = [
  { family: 'claude', re: /(?:^|[\\/\s])claude(?:\s|$)/i },
  { family: 'codex', re: /(?:^|[\\/\s])codex(?:\s|$)/i },
  { family: 'antigravity', re: /antigravity|language_server_macos|agy(?:\s|$)/i },
  { family: 'gemini', re: /(?:^|[\\/\s])gemini(?:\s|$)/i },
  { family: 'kimi', re: /(?:^|[\\/\s])kimi(?:\s|$)/i },
  { family: 'pi', re: /(?:^|[\\/\s])pi(?:\s|$)/i },
]

let cachedProcessSnapshot = {
  ready: false,
  sampled_ms: 0,
  families: new Set(),
  count_by_family: {},
}
let inflightProcessProbe = null

export function parsePsOutputForAgents(stdout, sampledMs = Date.now()) {
  const families = new Set()
  /** @type {Record<string, number>} */
  const counts = {}
  for (const rawLine of String(stdout ?? '').split('\n')) {
    const line = rawLine.trim()
    if (!line || line.includes('yunna-recall-mcp') || line.includes('ps -axo')) continue
    for (const { family, re } of PROCESS_PATTERNS) {
      if (re.test(line)) {
        families.add(family)
        counts[family] = (counts[family] ?? 0) + 1
      }
    }
  }
  return {
    ready: true,
    sampled_ms: sampledMs,
    families,
    count_by_family: counts,
  }
}

export function getCachedAgentProcesses() {
  return cachedProcessSnapshot
}

/**
 * Refresh the local CLI process table asynchronously (cached for 4s, non-throwing).
 * @param {{ nowMs?: number, force?: boolean, probeFn?: (() => Promise<string>) | null }} [opts]
 */
export async function refreshAgentProcesses({ nowMs = Date.now(), force = false, probeFn = null } = {}) {
  if (!force && cachedProcessSnapshot.ready && nowMs - cachedProcessSnapshot.sampled_ms < PROCESS_CACHE_TTL_MS) {
    return cachedProcessSnapshot
  }
  if (inflightProcessProbe) return inflightProcessProbe

  inflightProcessProbe = (async () => {
    try {
      const stdout = probeFn
        ? await probeFn()
        : await new Promise((resolve, reject) => {
            const cmd = process.platform === 'win32' ? 'tasklist' : 'ps'
            const args = process.platform === 'win32' ? ['/FO', 'CSV', '/NH'] : ['-axo', 'pid=,comm=,args=']
            execFile(cmd, args, { timeout: 1_500, maxBuffer: 2 * 1024 * 1024 }, (err, out) => {
              if (err) reject(err)
              else resolve(out)
            })
          })
      cachedProcessSnapshot = parsePsOutputForAgents(stdout, nowMs)
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        // Keep ready=false on restricted sandboxes so we never falsely mark sessions as crashed.
        cachedProcessSnapshot = {
          ready: false,
          sampled_ms: nowMs,
          families: new Set(),
          count_by_family: {},
        }
      }
    } finally {
      inflightProcessProbe = null
    }
    return cachedProcessSnapshot
  })()

  return inflightProcessProbe
}

/**
 * Hayashibara phi-accrual freshness score under exponential inter-arrival baseline:
 * phi(t) = -log10(exp(-t / meanMs)) = t / (meanMs * ln(10)), clamped to [0, 10].
 */
export function computeFreshnessPhi(ageMs, expectedIntervalMs = 45_000) {
  if (!Number.isFinite(ageMs) || ageMs <= 0) return 0
  const mu = Math.max(10_000, Number(expectedIntervalMs) || 45_000)
  const phi = ageMs / (mu * LN10)
  return Math.min(10, Math.round(phi * 100) / 100)
}

/**
 * Shell-quote a single argument safely using POSIX single-quoting (zero interpolation).
 */
function shellQuote(arg) {
  const clean = String(arg ?? '').replace(/[\r\n\0]/g, '')
  if (/^[A-Za-z0-9_./:@=-]+$/.test(clean)) return clean
  return `'${clean.replace(/'/g, "'\\''")}'`
}

/**
 * Build a sanitized, copy-ready terminal / SSH resume command for the Teleport HUD & Topic cards.
 */
export function buildTeleportCommand({
  sessionId,
  sourceApp,
  originHost,
  localHostId,
  projectId,
  cwd,
}) {
  const safeSid = String(sessionId ?? '').replace(/[^A-Za-z0-9_.:-]/g, '')
  const family = AGENT_APP_TO_FAMILY[String(sourceApp ?? '')] ?? String(sourceApp ?? 'cli')
  const rawDir = cwd ? redactPrivatePaths(String(cwd)) : (projectId ? `~/Projects/${projectId}` : null)
  const cdPart = rawDir ? `cd ${shellQuote(rawDir)} && ` : ''

  let cliCmd
  if (family === 'claude') {
    cliCmd = safeSid ? `claude --resume ${shellQuote(safeSid)}` : 'claude --continue'
  } else if (family === 'codex') {
    cliCmd = safeSid ? `codex resume ${shellQuote(safeSid)}` : 'codex'
  } else if (family === 'gemini') {
    cliCmd = 'gemini'
  } else if (family === 'kimi') {
    cliCmd = 'kimi'
  } else if (family === 'antigravity') {
    cliCmd = rawDir ? `agy ${shellQuote(rawDir)}` : 'agy .'
  } else {
    cliCmd = family
  }

  const fullLocal = family === 'antigravity' ? cliCmd : `${cdPart}${cliCmd}`
  const isRemote = Boolean(
    originHost
      && localHostId
      && String(originHost).toLowerCase() !== String(localHostId).toLowerCase()
  )
  if (!isRemote) return fullLocal
  const safeHost = String(originHost).replace(/[^A-Za-z0-9_.-]/g, '')
  return safeHost ? `ssh -t ${safeHost} ${shellQuote(fullLocal)}` : fullLocal
}

/**
 * Query latest non-governance event per session + recent prompt cache-bust drops in two bounded queries.
 */
export function queryLivenessSignals(hostDb, sessionIds, nowMs = Date.now()) {
  const lastEvents = new Map()
  const cacheBusts = new Map()
  if (!hostDb?.db || !Array.isArray(sessionIds) || sessionIds.length === 0) {
    return { lastEvents, cacheBusts }
  }

  // Only inspect sessions active in the last 24h to keep board projection sub-millisecond.
  const idsJson = JSON.stringify(sessionIds.slice(0, 400))
  try {
    const tailRows = hostDb.db.prepare(`
      SELECT te.session_id, te.kind, te.status, te.ts_ms, te.duration_ms
      FROM trace_events te
      JOIN (
        SELECT MAX(t.seq) AS max_seq
        FROM json_each(?) AS j
        JOIN trace_events t ON t.session_id = j.value
        WHERE t.kind NOT LIKE 'gov.%' AND t.kind <> 'session.topic.linked'
        GROUP BY t.session_id
      ) latest ON te.seq = latest.max_seq
    `).all(idsJson)
    for (const r of tailRows) {
      lastEvents.set(r.session_id, r)
    }
  } catch (err) {
    console.warn(`[yunna-liveness] tail event query skipped: ${err instanceof Error ? err.message : String(err)}`)
  }

  try {
    const sinceMs = nowMs - CACHE_BUST_LOOKBACK_MS
    const callRows = hostDb.db.prepare(`
      SELECT te.session_id, te.kind, te.model, te.ts_ms,
             COALESCE(te.tokens_in, 0) AS ti,
             COALESCE(te.tokens_cache_rd, 0) AS crd,
             COALESCE(te.tokens_cache_wr, 0) AS cwr
      FROM json_each(?) AS j
      JOIN trace_events te ON te.session_id = j.value
      WHERE te.ts_ms >= ?
        AND te.kind IN ('llm.call', 'chat.compact')
        AND te.billing_source IS NOT 'proxied_dedup'
      ORDER BY te.session_id ASC, te.ts_ms ASC, te.seq ASC
    `).all(idsJson, sinceMs)

    /** @type {Map<string, { hitRate: number, totalIn: number, tsMs: number }>} */
    const prevBySessionModel = new Map()
    for (const r of callRows) {
      if (r.kind === 'chat.compact') {
        // Explicit context compaction intentionally resets prefix cache; clear baseline for this session.
        for (const k of [...prevBySessionModel.keys()]) {
          if (k.startsWith(`${r.session_id}\0`)) prevBySessionModel.delete(k)
        }
        continue
      }
      const totalIn = Number(r.ti) + Number(r.crd) + Number(r.cwr)
      if (totalIn < 4_000 || (r.crd === 0 && r.cwr === 0 && r.ti < 8_000)) continue
      const hitRate = totalIn > 0 ? Number(r.crd) / totalIn : 0
      const key = `${r.session_id}\0${r.model || ''}`
      const prev = prevBySessionModel.get(key)
      if (
        prev
        && r.ts_ms - prev.tsMs <= 30 * 60_000
        && prev.totalIn >= 8_000
        && prev.hitRate >= 0.55
        && hitRate < prev.hitRate - 0.40
      ) {
        cacheBusts.set(r.session_id, {
          prev_hit_rate: Math.round(prev.hitRate * 1000) / 1000,
          curr_hit_rate: Math.round(hitRate * 1000) / 1000,
          drop_pp: Math.round((prev.hitRate - hitRate) * 100),
          ts_ms: r.ts_ms,
        })
      } else if (hitRate >= 0.50) {
        // Cache recovered on subsequent calls
        cacheBusts.delete(r.session_id)
      }
      prevBySessionModel.set(key, { hitRate, totalIn, tsMs: r.ts_ms })
    }
  } catch (err) {
    console.warn(`[yunna-liveness] cache_bust scan skipped: ${err instanceof Error ? err.message : String(err)}`)
  }

  return { lastEvents, cacheBusts }
}

/**
 * Derive one of the 5 causal states (`running`, `awaiting_owner`, `long_compute`, `interrupted`, `idle`)
 * plus Hayashibara phi-accrual freshness score.
 */
export function deriveSessionCausalLiveness({
  sessionState,
  sourceApp,
  originHost,
  localHostId,
  lastEventMs,
  lastEvent = null,
  processSnapshot = cachedProcessSnapshot,
  nowMs = Date.now(),
}) {
  if (sessionState === 'archived' || sessionState === 'closed' || sessionState === 'deleted') {
    return { causal_state: 'idle', freshness_phi: 10 }
  }
  const tsMs = Number(lastEvent?.ts_ms ?? lastEventMs ?? 0)
  if (!Number.isFinite(tsMs) || tsMs <= 0) {
    return { causal_state: 'idle', freshness_phi: 10 }
  }

  const ageMs = Math.max(0, nowMs - tsMs)
  const kind = String(lastEvent?.kind ?? '')
  const status = String(lastEvent?.status ?? 'ok')
  const isLocal = !originHost || !localHostId || String(originHost).toLowerCase() === String(localHostId).toLowerCase()
  const family = AGENT_APP_TO_FAMILY[String(sourceApp ?? '')] ?? null
  const hasProcessInfo = isLocal && Boolean(processSnapshot?.ready) && family !== null
  const processAlive = !hasProcessInfo || processSnapshot.families.has(family)

  const isExplicitFailure = (
    status === 'error'
    || status === 'failed'
    || status === 'aborted'
    || sessionState === 'error'
    || kind === 'tool.error'
    || kind === 'tool.failed'
    || kind === 'session.failed'
  )

  if (isExplicitFailure && ageMs <= INTERRUPTED_MAX_MS) {
    return {
      causal_state: 'interrupted',
      freshness_phi: computeFreshnessPhi(ageMs, 60_000),
    }
  }

  const midTurnPending = kind === 'turn.user' || kind === 'chat.user' || kind === 'tool.call' || kind === 'run.start'

  // Orphan mid-turn detection: session is waiting on tool/model output locally, >45s elapsed, and CLI process is gone.
  if (midTurnPending && hasProcessInfo && !processAlive && ageMs >= INTERRUPTED_MIN_ORPHAN_MS && ageMs <= INTERRUPTED_MAX_MS) {
    return {
      causal_state: 'interrupted',
      freshness_phi: computeFreshnessPhi(ageMs, 45_000),
    }
  }

  // Long compute: active fleet compute progress or sustained tool/run execution >30s with process still alive.
  if (
    (kind === 'fleet.progress' && ageMs <= 10 * 60_000)
    || ((kind === 'tool.call' || kind === 'run.start') && processAlive && ageMs > LONG_COMPUTE_MIN_MS && ageMs <= LONG_COMPUTE_MAX_MS)
  ) {
    return {
      causal_state: 'long_compute',
      freshness_phi: computeFreshnessPhi(ageMs, 150_000),
    }
  }

  // Actively generating / streaming / executing tools within 90s window.
  if (
    ageMs <= RUNNING_WINDOW_MS
    && processAlive
    && (midTurnPending || kind === 'llm.call' || kind === 'tool.result')
  ) {
    return {
      causal_state: 'running',
      freshness_phi: computeFreshnessPhi(ageMs, 35_000),
    }
  }

  // Assistant completed its turn cleanly and is waiting for Owner's next instruction / approval.
  if (
    ageMs <= AWAITING_WINDOW_MS
    && (kind === 'turn.assistant' || kind === 'chat.assistant' || kind === 'run.summary' || kind === 'chat.compact')
  ) {
    return {
      causal_state: 'awaiting_owner',
      freshness_phi: computeFreshnessPhi(ageMs, 180_000),
    }
  }

  // Fallback when trace_events were pruned or only session_view timestamp is hot within 90s.
  if (!kind && ageMs <= RUNNING_WINDOW_MS && processAlive) {
    return {
      causal_state: 'running',
      freshness_phi: computeFreshnessPhi(ageMs, 45_000),
    }
  }

  return {
    causal_state: 'idle',
    freshness_phi: computeFreshnessPhi(ageMs, 120_000),
  }
}

const TOPIC_CAUSAL_PRIORITY = Object.freeze({
  interrupted: 5,
  running: 4,
  long_compute: 3,
  awaiting_owner: 2,
  idle: 1,
})

export function pickDominantCausalState(states) {
  let best = 'idle'
  let bestScore = 0
  for (const st of states) {
    const valid = CAUSAL_STATES.includes(st) ? st : 'idle'
    const score = TOPIC_CAUSAL_PRIORITY[valid] ?? 1
    if (score > bestScore) {
      best = valid
      bestScore = score
    }
  }
  return best
}

/**
 * Build the sanitized `GET /api/v1/presence` payload for Tauri menu bar tray & external ambient companions.
 */
export function buildPresenceSnapshot({
  hostId,
  sessions = [],
  nowMs = Date.now(),
}) {
  let activeAgents = 0
  let awaitingOwner = 0
  let longCompute = 0
  let interrupted = 0
  let cacheBustSessions = 0
  /** @type {Map<string, number>} */
  const activeHostCounts = new Map()

  for (const s of sessions) {
    const cs = s.causal_state || 'idle'
    if (cs === 'running') activeAgents += 1
    else if (cs === 'awaiting_owner') awaitingOwner += 1
    else if (cs === 'long_compute') longCompute += 1
    else if (cs === 'interrupted') interrupted += 1

    if (cs !== 'idle' && s.cache_bust) {
      cacheBustSessions += 1
    }
    if ((cs === 'running' || cs === 'long_compute') && typeof s.origin_host === 'string' && s.origin_host) {
      activeHostCounts.set(s.origin_host, (activeHostCounts.get(s.origin_host) ?? 0) + 1)
    }
  }

  let primaryTarget = null
  let topCount = 0
  for (const [h, count] of activeHostCounts.entries()) {
    if (count > topCount) {
      primaryTarget = h
      topCount = count
    }
  }

  /** @type {(typeof PRESENCE_MOODS)[number]} */
  let mood = 'idle'
  if (interrupted > 0) mood = 'alert'
  else if (longCompute > 0) mood = 'heavy_compute'
  else if (activeAgents > 0) mood = 'focused'
  else if (awaitingOwner > 0) mood = 'awaiting'

  return redactEgressJson({
    ok: true,
    host_id: String(hostId || 'local'),
    observed_ms: nowMs,
    active_agents: activeAgents,
    awaiting_owner: awaitingOwner,
    long_compute: longCompute,
    interrupted,
    cache_bust_sessions: cacheBustSessions,
    primary_compute_target: primaryTarget,
    mood,
  }).value
}
