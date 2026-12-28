// Cross-tool topic merge candidate ranker (pure function, zero I/O).
// Ranks candidate topics without auto-merging; users confirm merges in the UI.
// Signals:
//   - Location: same cwd (+3), same repo root stripping worktrees (+2), same project (+1)
//   - Time proximity: log decay from +1 down to 0 over 72 hours
//   - Title / preview bigram overlap * 2

export const TOPIC_CANDIDATE_WINDOW_MS = 72 * 3600_000
export const TOPIC_STRONG_CANDIDATE_SCORE = 3.5
const TITLE_MIN_SIMILARITY = 0.2
export const PLACEHOLDER_PREVIEW_RE = /^(?:Codex session|agy)(?: \S*)?$/
const TEMP_CWD_RE = /^(?:\/private)?\/(?:tmp|var\/folders)\//
const WORKTREE_RE = /^(.*?)\/(?:\.claude\/worktrees|\.worktrees)\/[^/]+/

function repoRootOf(cwd) {
  if (!cwd || TEMP_CWD_RE.test(cwd)) return null
  return (WORKTREE_RE.exec(cwd)?.[1] ?? cwd).replace(/\/+$/, '')
}

function titleGrams(row) {
  const preview = PLACEHOLDER_PREVIEW_RE.test(row.first_preview ?? '') ? '' : row.first_preview
  const text = String(row.title || preview || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
  const grams = new Set()
  for (let i = 0; i < text.length - 1; i += 1) grams.add(text.slice(i, i + 2))
  return grams
}

function similarity(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const gram of a) if (b.has(gram)) shared += 1
  return shared / (a.size + b.size - shared)
}

/**
 * @param {{
 *   target: Record<string, any>,
 *   rows: Record<string, any>[],
 *   lastActivityBefore: (sessionId: string, tsMs: number) => number | null,
 *   limit?: number,
 * }} opts
 * @returns {{ session_id: string, match_session_id: string, score: number, is_strong: boolean, location: string | null, gap_ms: number | null, title_similarity: number }[]}
 */
export function rankTopicCandidates({ target, rows, lastActivityBefore, limit = 5 }) {
  const byId = new Map(rows.map(row => [row.session_id, row]))
  // 根会话；父链绕成环时取环里固定的一个，从哪个会话出发都一样
  const rootOf = (sessionId) => {
    const chain = [sessionId]
    for (;;) {
      const parent = byId.get(chain.at(-1))?.parent_session_id
      if (!parent || !byId.has(parent)) return chain.at(-1)
      const loopAt = chain.indexOf(parent)
      if (loopAt !== -1) return chain.slice(loopAt).sort()[0]
      chain.push(parent)
    }
  }
  // 根会话的父会话不在这批行里（太早、没采到）时按那个父会话认主题：同一个父会话的兄弟是同一个主题
  const topicOf = (rootId) => { const parent = byId.get(rootId)?.parent_session_id; return parent && !byId.has(parent) ? parent : rootId }
  const targetTopic = topicOf(rootOf(target.session_id))
  const targetRepo = repoRootOf(target.cwd)
  const targetGrams = titleGrams(target)
  const windowMin = TOPIC_CANDIDATE_WINDOW_MS / 60_000
  const best = new Map()
  for (const row of rows) {
    if (row.session_id === target.session_id || row.is_system_noise) continue
    const rootId = rootOf(row.session_id)
    const topic = topicOf(rootId)
    if (topic === targetTopic) continue // 已经在同一个主题里（包括 target 自己的子会话）
    const location = target.cwd && target.cwd === row.cwd && !TEMP_CWD_RE.test(target.cwd) ? 'cwd'
      : targetRepo && targetRepo === repoRootOf(row.cwd) ? 'repo'
        : target.project_id && target.project_id === row.project_id ? 'project' : null
    const titleSimilarity = similarity(targetGrams, titleGrams(row))
    if (!location && titleSimilarity < TITLE_MIN_SIMILARITY) continue
    const [early, late] = row.started_ms <= target.started_ms ? [row, target] : [target, row]
    const lastMs = early.last_ms >= late.started_ms - TOPIC_CANDIDATE_WINDOW_MS ? lastActivityBefore(early.session_id, late.started_ms) : null
    const gapMs = lastMs != null && late.started_ms - lastMs <= TOPIC_CANDIDATE_WINDOW_MS ? late.started_ms - lastMs : null
    if (gapMs === null && titleSimilarity < TITLE_MIN_SIMILARITY) continue
    const timeScore = gapMs === null ? 0 : 1 - Math.log10(1 + gapMs / 60_000) / Math.log10(1 + windowMin)
    const score = ({ cwd: 3, repo: 2, project: 1 }[location] ?? 0) + timeScore + 2 * titleSimilarity
    if (score > (best.get(topic)?.score ?? -1)) {
      best.set(topic, { session_id: rootId, match_session_id: row.session_id, score, location, gap_ms: gapMs, title_similarity: Number(titleSimilarity.toFixed(3)) })
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit).map((c) => {
    const score = Number(c.score.toFixed(3))
    return { ...c, score, is_strong: score >= TOPIC_STRONG_CANDIDATE_SCORE }
  })
}
