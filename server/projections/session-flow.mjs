// What each session did, call by call: its sub-agents, context compactions and, on request, the context of every call.

const SUB_AGENT = /[\\/](?:subagents|workflows)[\\/]/
const LARGE_CONTEXT = 100_000
const LEFT = 0.7 // a compaction leaves less than this. Claude's own notes about 138 of them agree

// `calls` are oldest first. Most tools do not log a compaction, so a large context that falls that much counts as one.
export function projectSessionFlow(calls, { context = false } = {}) {
  const flow = {}
  const seen = new Map()
  for (const { session_id, ts_ms, tokens, agent, path, kind, source_app, usage_kind, tokens_before } of calls) {
    const session = flow[session_id] ??= { calls: 0, compactions: 0, peak_tokens: 0, agents: [], ...(context ? { context: [] } : {}) }
    if (source_app === 'pi_cli' && context) session.compaction_ms ??= []
    if (kind === 'chat.compact') {
      session.compactions += 1
      if (context) (session.compaction_ms ??= []).push(ts_ms)
      if (Number.isSafeInteger(tokens_before)) session.peak_tokens = Math.max(session.peak_tokens, tokens_before)
      seen.delete(`${session_id} `)
      continue
    }
    session.calls += 1
    if (source_app === 'pi_cli' && usage_kind) continue
    const lane = SUB_AGENT.test(path ?? '') ? path : agent && agent !== 'main' ? agent : null
    const key = `${session_id} ${lane ?? ''}`
    const last = seen.get(key)
    if (lane) {
      if (last) { last.end_ms = ts_ms; last.calls += 1; continue }
      const started = { start_ms: ts_ms, end_ms: ts_ms, calls: 1 }
      seen.set(key, started)
      session.agents.push(started)
      continue
    }
    if (source_app !== 'pi_cli' && last > LARGE_CONTEXT && tokens < last * LEFT) session.compactions += 1
    seen.set(key, tokens)
    session.peak_tokens = Math.max(session.peak_tokens, tokens)
    session.context?.push([ts_ms, tokens])
  }
  return flow
}
