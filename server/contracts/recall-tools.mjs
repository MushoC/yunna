// Read-only Recall MCP tool schemas (contract definitions separated from SQLite query implementation).

export const TRANSCRIPT_MAX_CHARS = 100_000
export const TRANSCRIPT_MIN_CHARS = 50

// Default needs in GiB. Explicit MCP minima override the workload defaults.
export const COMPUTE_WORKLOADS = Object.freeze({
  cpu_build: { ram: 4, vram: 0 },
  video_encode: { ram: 6, vram: 4 },
  blender_3d: { ram: 10, vram: 8 },
  cuda_12g: { ram: 8, vram: 12 },
  cloud_gpu_24g_plus: { ram: 16, vram: 24 },
  veo_video: { ram: 0, vram: 0 },
})

const SOURCE_APP_HINT = 'Source tool filter, exact match: claude_code / codex_cli / antigravity / kimi_cli, or imported archives (chatgpt_archive / claude_archive / deepseek_archive / gemini_archive / markdown_archive)'
const ARCHIVED_HINT = 'Include archived or imported sessions (default: true)'

export function buildRecallToolSpecs(handlers) {
  return Object.freeze([
    {
      name: 'yunna_list_recent_topics',
      description: 'List recent cross-tool AI topics (Claude Code, Codex, Antigravity, Kimi, and imported archives), grouped by root topic from newest to oldest.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          project_id: { type: 'string', description: 'Filter by canonical project id' },
          source_app: { type: 'string', description: SOURCE_APP_HINT },
          days: { type: 'integer', minimum: 1, maximum: 3650, description: 'Lookback window in days (default: 7)' },
          include_archived: { type: 'boolean', description: ARCHIVED_HINT },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum topics to return (default: 20)' },
        },
      },
      run: handlers.listRecentTopics,
    },
    {
      name: 'yunna_search_history',
      description: 'Search local AI session history (including archived and imported sessions) by space-separated keywords; returns topic_id, session_id, source, project, timestamp, and redacted snippet.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search terms (all space-separated terms must match)' },
          project_id: { type: 'string', description: 'Filter by canonical project id' },
          source_app: { type: 'string', description: SOURCE_APP_HINT },
          include_archived: { type: 'boolean', description: ARCHIVED_HINT },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum sessions to return (default: 10)' },
        },
        required: ['query'],
      },
      run: handlers.searchHistory,
    },
    {
      name: 'yunna_get_topic_timeline',
      description: 'Inspect a topic timeline across tools and devices: pass any topic_id or session_id to view linked sessions and pause-segmented activity blocks.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'topic_id or any session_id within the topic' },
          gap_min: { type: 'integer', minimum: 1, maximum: 1440, description: 'Idle gap in minutes before starting a new segment (default: 15)' },
        },
        required: ['id'],
      },
      run: handlers.getTopicTimeline,
    },
    {
      name: 'yunna_get_session_transcript',
      description: 'Read a condensed, secret-redacted transcript of a session (user/assistant messages, summaries, and merged tool calls, excluding usage-only noise).',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string' },
          max_chars: { type: 'integer', minimum: TRANSCRIPT_MIN_CHARS, maximum: TRANSCRIPT_MAX_CHARS, description: 'Maximum characters to return (default: 12000)' },
          tail: { type: 'boolean', description: 'Keep the newest tail segment when true (default), or the beginning when false' },
        },
        required: ['session_id'],
      },
      run: handlers.getSessionTranscript,
    },
    {
      name: 'yunna_get_fleet_status',
      description: 'Read physical devices, active tasks, release estimates, potential reclaim space and Colab/Flow balances. After using a cloud pool always request its postflight check.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          refresh: { type: 'boolean', description: 'Bypass the 30 second snapshot and verify both cloud balances.' },
          postflight: { type: 'string', enum: ['colab', 'flow'], description: 'Force a fresh after-use check of the named pool, even with a warm cache.' },
        },
      },
      run: handlers.getFleetStatus,
    },
    {
      name: 'yunna_recommend_compute',
      description: 'Suggest a target, wait and backup for a workload. Never submits work. Confirm cloud capacity before use and request postflight via yunna_get_fleet_status afterward.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          workload: { type: 'string', enum: Object.keys(COMPUTE_WORKLOADS) },
          min_ram_gb: { type: 'number', minimum: 0 },
          min_vram_gb: { type: 'number', minimum: 0 },
          min_disk_gb: { type: 'number', minimum: 0 },
        },
        required: ['workload'],
      },
      run: handlers.recommendCompute,
    },
  ])
}
