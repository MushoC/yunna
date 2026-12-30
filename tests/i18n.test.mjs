import assert from 'node:assert/strict'
import test from 'node:test'
import { openHostDb } from '../server/core-db/host-db.mjs'
import { queryCacheAnalytics } from '../server/cache-analytics.mjs'
import { createPricingService } from '../server/pricing/pricing-service.mjs'
import { archivePolicy, archivePrompt } from '../server/lib/archive.mjs'
import { cleanupPrompt, recommendCompute } from '../server/projections/fleet.mjs'
import { buildSessionHandoff } from '../server/projections/session-handoff.mjs'
import { storagePrompt } from '../server/projections/storage-audit.mjs'
import { formatRelativeTime, formatStepKind, formatToolLabel, formatWorkload } from '../src/lib/format.ts'
import { dateLocale, htmlLang, parseLocale } from '../src/lib/locale.ts'
import { buildLanes, buildTasks, dayClock, layoutFlow, roughly, taskWords } from '../src/lib/project-flow.ts'
import { projectIndex } from '../src/lib/topic-filters.ts'

test('locale helpers default to zh and accept en explicitly', () => {
  assert.equal(parseLocale(null), 'zh')
  assert.equal(parseLocale(undefined), 'zh')
  assert.equal(parseLocale('fr'), 'zh')
  assert.equal(parseLocale('en'), 'en')
  assert.equal(htmlLang('zh'), 'zh-CN')
  assert.equal(htmlLang('en'), 'en')
  assert.equal(dateLocale('zh'), 'zh-CN')
  assert.equal(dateLocale('en'), 'en-US')
})

test('format helpers localize labels, relative time, workloads and step kinds without changing zh defaults', () => {
  assert.equal(formatToolLabel('archive_import'), '归档导入')
  assert.equal(formatToolLabel('archive_import', 'en'), 'Archive')
  assert.equal(formatToolLabel(null, 'en'), 'Unknown')
  assert.equal(formatWorkload('blender_3d'), '3D 烘焙')
  assert.equal(formatWorkload('blender_3d', 'en'), '3D Bake')
  assert.equal(formatWorkload('cloud_gpu_24g_plus', 'en'), 'Cloud GPU 24G+')
  assert.equal(formatStepKind('turn.user'), '用户提问')
  assert.equal(formatStepKind('turn.user', 'en'), 'Prompt')
  assert.equal(formatStepKind('tool.call', 'en'), 'Tool Call')
  const now = Date.now()
  assert.equal(formatRelativeTime(now - 5_000, 'en'), 'Just now')
  assert.equal(formatRelativeTime(now - 5 * 60_000, 'en'), '5m ago')
  assert.equal(formatRelativeTime(now - 3 * 3_600_000, 'en'), '3h ago')
  assert.equal(formatRelativeTime(now - 2 * 86_400_000, 'en'), '2d ago')
})

test('project-flow pure helpers emit compact English labels when lang=en', () => {
  const now = new Date(2026, 11, 27, 15, 0).getTime()
  const ago = m => now - m * 60_000
  assert.equal(roughly(45, 'en'), '45s')
  assert.equal(roughly(180, 'en'), '3m')
  assert.equal(roughly(7200, 'en'), '2h')
  assert.match(dayClock(now, now, undefined, 'en'), /^Today \d{2}:\d{2}$/)
  assert.match(dayClock(now - 24 * 3_600_000, now, undefined, 'en'), /^Yest \d{2}:\d{2}$/)

  const index = projectIndex([{ project_id: 'Orbit', hosts: ['book'], active_count: 1 }], ['book'])
  const devices = [{ id: 'book', label: 'book', local: true, online: true, state: 'idle', gpu: null, jobs: [] }]
  const tasks = buildTasks([{
    topic_id: 'T1',
    slices: [{
      session_id: 's1', parent_session_id: null, project_id: 'Orbit', title: 'Fix layout',
      source_app: 'claude_code', origin_host: 'book', state: 'active',
      first_event_ms: ago(15), last_event_ms: ago(1), manually_linked: false,
      api_cost_usd: 0.42, sub_cost_usd: 0, tokens_in: 100,
    }],
  }], devices, [], null, { sinceMs: now - 24 * 3_600_000, now, gapMs: 30 * 60_000, shows: () => true, lang: 'en' })
  assert.equal(taskWords(tasks[0], false, 'en'), 'Claude · Running')
  const layout = layoutFlow(buildLanes(tasks, devices, index), {
    width: 800, now, geek: false, stacked: false, maxRows: 6, lang: 'en',
  })
  assert.equal(layout.now, 'Now')
  const emptyLayout = layoutFlow([], { width: 800, now, geek: false, stacked: false, maxRows: 6, lang: 'en' })
  assert.equal(emptyLayout.now, 'No tasks in window')
})

test('backend prompts and insights support lang=en without affecting zh defaults', t => {
  const db = openHostDb({ dbPath: ':memory:', hostId: 'book' })
  t.after(() => db.close())
  const now = 1_800_000_000_000
  db.appendEventsBatch([
    {
      ts_ms: now - 10_000, session_id: 'sess-1', source_app: 'claude_code', source_kind: 'cli',
      origin_host: 'book', kind: 'turn.user', project_id: 'Orbit', summary_text: 'Add English UI',
    },
    {
      ts_ms: now - 5_000, session_id: 'sess-1', source_app: 'claude_code', source_kind: 'cli',
      origin_host: 'book', kind: 'llm.call', project_id: 'Orbit', model: 'claude-sonnet-4-5',
      tokens_in: 1000, tokens_cache_rd: 9000, tokens_cache_wr: 500, tokens_out: 200,
      billing_source: 'api', cost_usd: 0.05,
    },
  ])

  const handoffZh = buildSessionHandoff(db.db, 'sess-1')
  const handoffEn = buildSessionHandoff(db.db, 'sess-1', { lang: 'en' })
  assert.match(handoffZh.prompt, /^## 会话接力/)
  assert.match(handoffEn.prompt, /^## Session Handoff/)
  assert.doesNotMatch(handoffEn.prompt, /## 会话接力/)

  const cleanupEn = cleanupPrompt([{
    id: 'book',
    inventory: [{ kind: 'worktree', path: '~/Projects/Orbit-wt-old', repo: 'Orbit', risk: 'rebuildable_deps', impact: 'x', bytes: 1024 ** 2 }],
  }], now, 'en')
  assert.match(cleanupEn, /Perform a read-only audit/)

  const policy = archivePolicy({ archive_allowlist: ['Orbit'], archive_blocklist: [] }, [])
  const archEn = archivePrompt([{
    project_id: 'Orbit', root: '~/Projects/Orbit', skipped: 0, file_count: 1,
    files: [{ path: 'render.mp4', bytes: 4096, modified_ms: now }],
  }], policy, 'drive', 'en')
  assert.match(archEn, /Run a local cold archive/)

  const audit = {
    host: 'book', observed_ms: now, status: 'ready', complete: true, warnings: [],
    warm_archive: { host: 'core', path: '/Volumes/Warm', status: 'ready', mounted: true, require_mount: true, free_bytes: 500e9, total_bytes: 1000e9 },
    cleanup: [{ id: 'c0', kind: 'cache', path: '~/.npm/_cacache', risk: 'safe_cache', impact: 'npm', bytes: 1000 }],
    projects: [], cold: [],
  }
  const stPromptEn = storagePrompt(audit, ['c0'], { archives: [], policy: null, remote: 'drive' }, undefined, 'en')
  assert.match(stPromptEn.prompt, /^# Storage Action Checklist/)

  const recEn = recommendCompute({
    observed_ms: now,
    devices: [
      { id: 'book', label: 'MacBook', os: 'macos', role: 'macbook', local: true, online: true, state: 'idle', ram_total_gb: 32, ram_free_gb: 20, memory_free_pct: 62, gpu: null, models: [], processes: [], releases: [], mirrors: [], jobs: [] },
      { id: 'mini', label: 'Mac mini', os: 'macos', role: 'mac_mini', local: false, online: true, state: 'idle', ram_total_gb: 64, ram_free_gb: 50, memory_free_pct: 78, gpu: null, models: [], processes: [], releases: [], mirrors: [], jobs: [] },
    ],
    pools: [], services: [], projects: [],
  }, { workload: 'cpu_build', lang: 'en' })
  assert.ok(recEn.candidates.length >= 2)
  assert.match(recEn.candidates[0].score_reason, /faster than|tied with/)

  const pricing = createPricingService()
  const analyticsZh = queryCacheAnalytics(db, pricing, { sinceMs: now - 86_400_000, untilMs: now + 1000 })
  const analyticsEn = queryCacheAnalytics(db, pricing, { sinceMs: now - 86_400_000, untilMs: now + 1000, lang: 'en' })
  assert.ok(analyticsZh.insights.some(ins => ins.title.startsWith('缓存省费主力 · ')))
  assert.ok(analyticsEn.insights.some(ins => ins.title.startsWith('Top saver · ')))
})
