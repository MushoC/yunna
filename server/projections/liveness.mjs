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
const SIGNAL_CHUNK_SIZE = 400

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
  grok_cli: 'grok',
  grok_build: 'grok',
})

const PROCESS_PATTERNS = [
  { family: 'claude', re: /(?:^|[\\/\s"])claude(?:\.exe)?(?:["\s]|$)/i },
  { family: 'codex', re: /(?:^|[\\/\s"])codex(?:\.exe)?(?:["\s]|$)/i },
  { family: 'antigravity', re: /antigravity|language_server_(?:macos|windows|linux)|(?:^|[\\/\s"])agy(?:\.exe)?(?:["\s]|$)/i },
  { family: 'gemini', re: /(?:^|[\\/\s"])gemini(?:\.exe)?(?:["\s]|$)/i },
  { family: 'kimi', re: /(?:^|[\\/\s"])kimi(?:\.exe)?(?:["\s]|$)/i },
  { family: 'pi', re: /(?:^|[\\/\s"])pi(?:\.exe)?(?:["\s]|$)/i },
  { family: 'grok', re: /Grok Build\.app|(?:^|[\\/\s"])grok(?:\.exe)?(?:["\s]|$)/i },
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
      const code = err && 'code' in err ? err.code : undefined
      if (code !== 'ENOENT') {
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
 * Shell-quote a literal POSIX argument safely; expands leading `~/` via `"$HOME"/...` so bash/zsh resolves home directories.
 */
function shellQuoteLiteral(arg) {
  const clean = String(arg ?? '').replace(/[\r\n\0]/g, '')
  if (/^[A-Za-z0-9_./:@=-]+$/.test(clean)) return clean
  return `'${clean.replace(/'/g, "'\\''")}'`
}

function shellQuotePath(rawPath) {
  const clean = String(rawPath ?? '').replace(/[\r\n\0]/g, '')
  if (clean === '~') return '"$HOME"'
  if (clean.startsWith('~/')) {
    const sub = clean.slice(2)
    return sub ? `"$HOME"/${shellQuoteLiteral(sub)}` : '"$HOME"'
  }
  return shellQuoteLiteral(clean)
}

function stripCollectorSessionNamespace(sessionId, family) {
  const raw = String(sessionId ?? '').trim()
  const prefix = `${family}:`
  const unprefixed = raw.toLowerCase().startsWith(prefix) ? raw.slice(prefix.length) : raw
  return unprefixed.replace(/[^A-Za-z0-9_.-]/g, '')
}

function sanitizePublicHostLabel(host) {
  if (typeof host !== 'string' || !host.trim()) return null
  // Strip private Tailnet / domain suffixes first (e.g. node.<mesh-fqdn> -> node), then run path/host redaction.
  const firstLabel = host.trim().split('.')[0] ?? host.trim()
  const redacted = redactPrivatePaths(firstLabel)
  const safe = redacted.replace(/[^A-Za-z0-9_-]/g, '')
  return safe || null
}

/**
 * Build a sanitized, copy-ready terminal / SSH resume command for known interactive CLI tools.
 * Returns `''` for arbitrary OTLP service spans that do not correspond to a resumable CLI.
 */
export function buildTeleportCommand({
  sessionId,
  sourceApp,
  originHost,
  localHostId,
  projectId,
  cwd,
}) {
  const family = Object.hasOwn(AGENT_APP_TO_FAMILY, String(sourceApp ?? ''))
    ? AGENT_APP_TO_FAMILY[String(sourceApp)]
    : null
  if (!family) return ''

  const resumeId = stripCollectorSessionNamespace(sessionId, family)
  const rawDir = cwd ? redactPrivatePaths(String(cwd)) : (projectId ? `~/Projects/${projectId}` : null)
  const cdPart = rawDir ? `cd ${shellQuotePath(rawDir)} && ` : ''

  let cliCmd
  if (family === 'claude') {
    cliCmd = resumeId ? `claude --resume ${shellQuoteLiteral(resumeId)}` : 'claude --continue'
  } else if (family === 'codex') {
    cliCmd = resumeId ? `codex resume ${shellQuoteLiteral(resumeId)}` : 'codex'
  } else if (family === 'gemini') {
    cliCmd = 'gemini'
  } else if (family === 'kimi') {
    cliCmd = 'kimi'
  } else if (family === 'pi') {
    cliCmd = 'pi'
  } else {
    cliCmd = rawDir ? `agy ${shellQuotePath(rawDir)}` : 'agy .'
  }

  const fullLocal = family === 'antigravity' ? cliCmd : `${cdPart}${cliCmd}`
  const isRemote = Boolean(
    originHost
      && localHostId
      && String(originHost).toLowerCase() !== String(localHostId).toLowerCase()
  )
  if (!isRemote) return fullLocal
  const safeHost = sanitizePublicHostLabel(originHost)
  return safeHost ? `ssh -t ${safeHost} ${shellQuoteLiteral(fullLocal)}` : fullLocal
}

/**
 * Query chronologically latest non-governance event per session + recent prompt cache-bust drops in bounded chunks.
 */
export function queryLivenessSignals(hostDb, sessionIds, nowMs = Date.now()) {
  const lastEvents = new Map()
  const cacheBusts = new Map()
  if (!hostDb?.db || !Array.isArray(sessionIds) || sessionIds.length === 0) {
    return { lastEvents, cacheBusts }
  }

  const tailStmt = hostDb.db.prepare(`
    SELECT session_id, kind, status, ts_ms, duration_ms FROM (
      SELECT t.session_id, t.kind, t.status, t.ts_ms, t.duration_ms,
             ROW_NUMBER() OVER (PARTITION BY t.session_id ORDER BY t.ts_ms DESC, t.seq DESC) AS rn
      FROM json_each(?) AS j
      JOIN trace_events t ON t.session_id = j.value
      WHERE t.kind NOT LIKE 'gov.%' AND t.kind <> 'session.topic.linked'
    )
    WHERE rn = 1
  `)

  const sinceMs = nowMs - CACHE_BUST_LOOKBACK_MS
  const callStmt = hostDb.db.prepare(`
    SELECT te.session_id, te.kind, te.model, te.ts_ms,
           te.tokens_in AS ti,
           te.tokens_cache_rd AS crd,
           te.tokens_cache_wr AS cwr
    FROM json_each(?) AS j
    JOIN trace_events te ON te.session_id = j.value
    WHERE te.ts_ms >= ?
      AND te.kind IN ('llm.call', 'chat.compact')
      AND te.billing_source IS NOT 'proxied_dedup'
    ORDER BY te.session_id ASC, te.ts_ms ASC, te.seq ASC
  `)

  for (let offset = 0; offset < sessionIds.length; offset += SIGNAL_CHUNK_SIZE) {
    const chunkJson = JSON.stringify(sessionIds.slice(offset, offset + SIGNAL_CHUNK_SIZE))
    try {
      for (const r of tailStmt.all(chunkJson)) {
        lastEvents.set(r.session_id, r)
      }
    } catch (err) {
      console.warn(`[yunna-liveness] tail event query skipped: ${err instanceof Error ? err.message : String(err)}`)
    }

    try {
      /** @type {Map<string, { hitRate: number, totalIn: number, tsMs: number }>} */
      const prevBySessionModel = new Map()
      for (const r of callStmt.all(chunkJson, sinceMs)) {
        if (r.kind === 'chat.compact') {
          for (const k of [...prevBySessionModel.keys()]) {
            if (k.startsWith(`${r.session_id}\0`)) prevBySessionModel.delete(k)
          }
          continue
        }
        // Skip calls that did not report cache telemetry at all (NULL !== 0% cache hit).
        if (r.crd === null && r.cwr === null) continue
        const ti = Number(r.ti ?? 0)
        const crd = Number(r.crd ?? 0)
        const cwr = Number(r.cwr ?? 0)
        const totalIn = ti + crd + cwr
        if (totalIn < 4_000) continue
        const hitRate = totalIn > 0 ? crd / totalIn : 0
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
          cacheBusts.delete(r.session_id)
        }
        prevBySessionModel.set(key, { hitRate, totalIn, tsMs: r.ts_ms })
      }
    } catch (err) {
      console.warn(`[yunna-liveness] cache_bust scan skipped: ${err instanceof Error ? err.message : String(err)}`)
    }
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
  const hasCompletedDuration = lastEvent?.duration_ms !== null && lastEvent?.duration_ms !== undefined && Number(lastEvent.duration_ms) >= 0
  const isLocal = !originHost || !localHostId || String(originHost).toLowerCase() === String(localHostId).toLowerCase()
  const family = Object.hasOwn(AGENT_APP_TO_FAMILY, String(sourceApp ?? ''))
    ? AGENT_APP_TO_FAMILY[String(sourceApp)]
    : null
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

  // Open mid-turn calls (excluding OTLP spans that already logged a completed duration_ms).
  const openToolOrRun = (kind === 'tool.call' || kind === 'run.start') && !hasCompletedDuration
  const midTurnPending = kind === 'turn.user' || kind === 'chat.user' || openToolOrRun

  if (midTurnPending && hasProcessInfo && !processAlive && ageMs >= INTERRUPTED_MIN_ORPHAN_MS && ageMs <= INTERRUPTED_MAX_MS) {
    return {
      causal_state: 'interrupted',
      freshness_phi: computeFreshnessPhi(ageMs, 45_000),
    }
  }

  if (
    (kind === 'fleet.progress' && ageMs <= 10 * 60_000)
    || (openToolOrRun && processAlive && ageMs > LONG_COMPUTE_MIN_MS && ageMs <= LONG_COMPUTE_MAX_MS)
  ) {
    return {
      causal_state: 'long_compute',
      freshness_phi: computeFreshnessPhi(ageMs, 150_000),
    }
  }

  if (
    ageMs <= RUNNING_WINDOW_MS
    && processAlive
    && (midTurnPending || kind === 'llm.call' || kind === 'tool.result' || (kind === 'tool.call' && hasCompletedDuration))
  ) {
    return {
      causal_state: 'running',
      freshness_phi: computeFreshnessPhi(ageMs, 35_000),
    }
  }

  if (
    ageMs <= AWAITING_WINDOW_MS
    && (kind === 'turn.assistant' || kind === 'chat.assistant' || kind === 'run.summary' || kind === 'chat.compact')
  ) {
    return {
      causal_state: 'awaiting_owner',
      freshness_phi: computeFreshnessPhi(ageMs, 180_000),
    }
  }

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
      const safeHost = sanitizePublicHostLabel(s.origin_host)
      if (safeHost) activeHostCounts.set(safeHost, (activeHostCounts.get(safeHost) ?? 0) + 1)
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
    host_id: sanitizePublicHostLabel(String(hostId || 'local')) ?? 'local',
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
