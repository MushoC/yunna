// Read-only Recall MCP tool schemas (contract definitions separated from SQLite query implementation).

import { HANDOFF_LIMITS } from './api-contract.mjs'
import { SUBSCRIPTION_QUOTA_IDS } from './subscription-quota.mjs'

export const TRANSCRIPT_MAX_CHARS = 100_000
export const TRANSCRIPT_MIN_CHARS = 50

// Default needs in GiB. Explicit MCP minima override the workload defaults.
export const COMPUTE_WORKLOADS = Object.freeze({
  cpu_build: { ram: 4, vram: 0 },
  code_review: { ram: 2, vram: 0 },
  video_encode: { ram: 6, vram: 4 },
  blender_3d: { ram: 10, vram: 8 },
  cuda_12g: { ram: 8, vram: 12 },
  cloud_gpu_24g_plus: { ram: 16, vram: 24 },
  veo_video: { ram: 0, vram: 0 },
})

// Execution schemas have their own registry. Only the standalone bridge serves them.
export const BRIDGE_NAMES = Object.freeze({
  colab: 'bridge_colab_run', flow: 'bridge_flow_generate', relay: 'bridge_delegate_via_antigravity',
})
export const FLOW_OPERATIONS = Object.freeze(['scenes', 'characters', 'tools'])
export const COLAB_GPUS = Object.freeze(['CPU', 'T4', 'L4', 'G4', 'A100', 'H100'])
const script = { type: 'string', description: 'Absolute path to a local Python script to send to the bound Colab account.' }
const gpu = { type: 'string', enum: COLAB_GPUS }
const prompt = { type: 'string', minLength: 1, maxLength: 12000 }
const max_credits = { type: 'integer', minimum: 1, description: 'Maximum total Flow credits allowed for this request.' }
const execution = { readOnlyHint: false, idempotentHint: false, openWorldHint: true }
export const BRIDGE_TOOLS = Object.freeze([
  {
    name: BRIDGE_NAMES.colab, annotations: execution,
    description: 'Run one Python file on a fresh Colab VM using the fixed binding. Consumes CCU. Verify shutdown and balance after exit.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['script'], properties: { script, gpu } },
  },
  {
    name: BRIDGE_NAMES.flow, annotations: execution,
    description: 'Generate one Flow video with the bound gflow profile and a required credit cap. Check credits after exit.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['prompt', 'max_credits'], properties: { prompt, max_credits } },
  },
  {
    name: BRIDGE_NAMES.relay, annotations: execution,
    description: 'Delegate a bounded Flow workflow (operation, prompt, max_credits) or Colab run (script, optional gpu) to local Antigravity. Verify the artifact separately when the turn ends.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['provider'],
      properties: { provider: { type: 'string', enum: ['flow', 'colab'] }, operation: { type: 'string', enum: FLOW_OPERATIONS }, prompt, max_credits, script, gpu },
      if: { properties: { provider: { const: 'flow' } } },
      then: { required: ['operation', 'prompt', 'max_credits'] },
      else: { required: ['script'] },
    },
  },
])

const SOURCE_APP_HINT = 'Source tool filter, exact match: claude_code / codex_cli / antigravity / kimi_cli / pi_cli / grok_cli / grok_build, or imported archives (chatgpt_archive / claude_archive / deepseek_archive / gemini_archive / markdown_archive)'
const ARCHIVED_HINT = 'Include archived or imported sessions (default: true)'

export function buildRecallToolSpecs(handlers) {
  return Object.freeze([
    {
      name: 'yunna_list_recent_topics',
      description: 'List recent cross-tool AI topics (Claude Code, Codex, Antigravity, Kimi, Pi, and imported archives), grouped by root topic from newest to oldest.',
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
      name: 'yunna_build_handoff',
      description: 'Build a redacted Markdown prompt to continue one session on another tool or device, with recent progress, failures and workspace hints.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object', additionalProperties: false, required: ['session_id'],
        properties: {
          session_id: { type: 'string', minLength: 1 },
          limit: { type: 'integer', minimum: 1, maximum: HANDOFF_LIMITS.maxRecent, default: HANDOFF_LIMITS.recent },
          max_chars: { type: 'integer', minimum: HANDOFF_LIMITS.min, maximum: HANDOFF_LIMITS.max, default: HANDOFF_LIMITS.max },
        },
      },
      run: handlers.getHandoff,
    },
    {
      name: 'yunna_get_subscription_quota',
      description: 'Read cached subscription windows on this host and estimated weekly API-equivalent usage across synced hosts. Check stale, expired and snapshot_age_ms before relying on a reading. Never refreshes a CLI.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: { provider: { type: 'string', enum: SUBSCRIPTION_QUOTA_IDS } },
      },
      run: handlers.getSubscriptionQuota,
    },
    {
      name: 'yunna_get_fleet_status',
      description: 'See every machine and cloud node that is open now: load, free memory, running jobs and when they end, SSH alias, mirrored folders, cloud quota. To choose where to run a job call yunna_recommend_compute instead. After using a cloud pool always request its postflight check.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          refresh: { type: 'boolean', description: 'Bypass the 30 second snapshot and verify enabled cloud balances.' },
          postflight: { type: 'string', enum: ['colab', 'flow'], description: 'Force a fresh after-use check of the named pool, even with a warm cache.' },
        },
      },
      run: handlers.getFleetStatus,
    },
    {
      name: 'yunna_recommend_compute',
      description: 'Call this before a heavy job (build, render, encoding, CUDA, review). Ranks this machine, your other machines, cloud GPUs and cloud sandboxes by a cost in seconds and explains the choice. That cost (effective_eta_s) is not a duration: it includes a penalty for occupying the machine the owner works on, and it assumes a job of job.size_s. Follow dispatch_plan: it holds the commands to run the job there yourself, the checks around it, the progress report and a backup. route_mode, bridge and host_cli repeat parts of it for older callers. Never submits work.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          workload: { type: 'string', enum: Object.keys(COMPUTE_WORKLOADS) },
          project_id: { type:'string', minLength:1, maxLength:160, description:'Name of the project folder. In a worktree give the name of its own folder, such as demo-wt-fix, so that the plan takes your code and not the main checkout. Needed for other machines and cloud sandboxes.' },
          expected_run_s: { type: 'number', minimum: 1, description: 'Seconds the job would take on this machine (CUDA: on a reference 12 GB discrete GPU), if you can tell. A long job is worth waiting for a strong machine. Otherwise the mean of finished jobs of this kind counts, or a fixed estimate.' },
          min_ram_gb: { type: 'number', minimum: 0 },
          min_vram_gb: { type: 'number', minimum: 0 },
          min_disk_gb: { type: 'number', minimum: 0 },
          flow_operation: { type: 'string', enum: FLOW_OPERATIONS, description: 'For veo_video only. Select an Antigravity workflow instead of regular video generation.' },
        },
        required: ['workload'],
      },
      run: handlers.recommendCompute,
    },
  ])
}
