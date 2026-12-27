import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { startYunnaStack } from '../server/index.mjs'
import { dispatchPlan } from '../server/projections/dispatch-plan.mjs'
import { readFleetActivity, recommendCompute } from '../server/projections/fleet.mjs'
import { callRecallTool } from '../server/recall-mcp.mjs'
import { book, build, fleet, mini, mirrorsOf, NOW, render3d, rendering, session, tower } from './fleet-fixtures.mjs'

const planFor = (snapshot, args) => dispatchPlan(snapshot, recommendCompute(snapshot, args), args)
const stages = plan => plan.steps.map(s => s.stage)

test('dispatch plan: a job at home keeps its cores and memory in check, a job elsewhere gets the exact folder on that machine', async () => {
  const here = planFor(fleet([book(), mini({ online: false })]), build)
  assert.equal(here.route_kind, 'local')
  assert.deepEqual(stages(here), ['check', 'run'])
  assert.equal(here.steps[1].run, 'nice -n 10 <COMMAND>')
  assert.deepEqual(here.limits, { max_ram_gb: 31, jobs: 10 })

  const [mirror] = await mirrorsOf([session({ conflicts: [{ root: 'Orbit/assets' }] })])
  const there = planFor(fleet([book({ ram_free_gb: 27 }), mini({ mirrors: [mirror] })]), build)
  assert.equal(there.route_kind, 'tailscale_ssh')
  assert.deepEqual(there.host, { os: 'macos', ssh: 'mini', workdir: '/srv/Projects/Orbit', workdir_from: 'mirror', differs_from_local: ['assets'] })
  assert.deepEqual(stages(there), ['check', 'run']) // nothing to copy
  assert.match(there.steps[0].run, /^ssh mini '.*cd \/srv\/Projects\/Orbit && git status -sb && git worktree list'$/)
  assert.equal(there.backup.target_id, 'book')

  const cloned = planFor(fleet([book({ ram_free_gb: 27 }), mini({ inventory: [{ kind: 'worktree', path: '~/work/fix', repo: '~/code/Orbit', bytes: 1 }] })]), build)
  assert.equal(cloned.host.workdir, '~/code/Orbit')
  assert.deepEqual(stages(cloned), ['check', 'sync', 'run'])
  assert.equal(cloned.steps[1].writes_remote, true)
  assert.match(cloned.steps[2].run, /cd ~\/code\/<JOB_NAME> && nice -n 5 <COMMAND>'$/)

  const windows = planFor(fleet([book(), mini(), rendering(80)]), { ...render3d, project_id: 'Orbit' })
  assert.deepEqual(stages(windows), ['wait', 'check', 'sync', 'run'])
  assert.equal(windows.steps[0].seconds, 80)
  assert.match(windows.steps[3].run, /^ssh render-win 'powershell -NoProfile -Command "cd ~\/Projects\/<JOB_NAME>; <COMMAND>"'$/)
})

test('dispatch plan: cloud routes carry their checks before and after, and a billed review waits for the owner', () => {
  const pool = planFor(fleet([book({ ram_free_gb: 20 })]), render3d)
  assert.equal(pool.route_kind, 'cloud_bridge')
  assert.equal(pool.ready, true)
  assert.deepEqual(stages(pool), ['preflight', 'run', 'postflight'])
  assert.equal(pool.steps[1].run, `yunna-agy-bridge bridge_colab_run '{"gpu":"L4","script":"<ABSOLUTE_SCRIPT.py>"}'`)
  assert.deepEqual(pool.steps[2].call, { tool: 'yunna_get_fleet_status', arguments: { postflight: 'colab' } })
  const video = planFor(fleet([book()]), { workload: 'veo_video' })
  assert.deepEqual(video.steps[1].call, { tool: 'bridge_flow_generate', arguments: { prompt: '<PROMPT>', max_credits: '<MAX_CREDITS>' } })

  const review = planFor(fleet([book({ ram_free_gb: 20 })]), { workload: 'code_review', project_id: 'Orbit' })
  assert.equal(review.route_kind, 'cloud_cli')
  assert.equal(review.steps[1].run, "claude --cloud '<TASK>'")
  assert.ok(review.steps.every(s => !s.run?.includes('ultrareview')))
  assert.deepEqual(review.paid_option, { run: 'claude ultrareview --json', needs_owner_ok: true, why: 'billed per review on top of the plan' })
  assert.equal(review.backup.steps[1].run, "codex exec --cloud --env <ENV_ID> '<TASK>'")
  assert.equal(planFor(fleet([book({ ram_free_gb: 20 })], { services: [], pools: [] }), render3d), null)
})

test('dispatch plan: names that a shell could run never reach a command, and login details stay in the local file', () => {
  const odd = mini({ ssh: null, inventory: [{ kind: 'worktree', path: '~/x', repo: '~/$(id)/Orbit', bytes: 1 }] })
  const plan = planFor(fleet([book({ ram_free_gb: 27 }), odd]), build)
  assert.equal(plan.host.workdir, '<WORKDIR>')
  assert.equal(plan.host.ssh, 'see hosts[id=mini].ssh in fleet.json')
  for (const project_id of ['$(touch x)', 'a`id`', "a';id;'", 'a"; id; "']) {
    const text = JSON.stringify(planFor(fleet([book({ ram_free_gb: 27 }), mini()]), { workload: 'cpu_build', project_id }))
    assert.ok(!/touch x|`id`|;id;|; id;/.test(text), text)
  }
  const spaced = planFor(fleet([book({ ram_free_gb: 27 }), mini()]), { workload: 'cpu_build', project_id: 'Night Sky' })
  assert.match(spaced.steps[0].run, /cd ~\/"Projects\/Night Sky" && git status/)
})

test('the report lines of a plan run as printed and make the machine’s release known to the next agent', { skip: process.platform === 'win32' }, async t => {
  const yunnaHome = await mkdtemp(path.join(os.tmpdir(), 'yunna-dispatch-'))
  const stack = await startYunnaStack({ hostId: 'book', yunnaHome, homeDir: yunnaHome, port: 0, watch: false, probes: { networkPricing: false, allowSystemHostProbe: false } })
  t.after(async () => { await stack.close(); await rm(yunnaHome, { recursive: true, force: true }) })
  const busy = tasks => tower({
    gpu: { name: 'RTX 4070', total_gb: 12, free_gb: 4, utilization_pct: 96 },
    processes: [{ pid: 7, name: 'blender.exe', workload: 'blender_3d', ram_gb: 4, vram_gb: 7, cpu_pct: 30, elapsed_s: 100, on_gpu: true }],
  }, tasks)
  const probeFleet = async () => fleet([book(), mini(), tower()])
  const first = await callRecallTool('yunna_recommend_compute', { ...render3d, project_id: 'Orbit' }, { probeFleet, env: { YUNNA_PORT: String(new URL(stack.endpoint.url).port) } })
  const { report } = first.structuredContent.dispatch_plan
  const sh = line => promisify(execFile)('sh', ['-c', line])
  // The pid is unknown here, so its placeholder stays and the job is matched by its kind
  assert.equal(JSON.parse((await sh(report.progress.replace('<0..1>', '0.5'))).stdout).ingested_events, 1)
  assert.equal(JSON.parse((await sh(report.completed.replace('<SECONDS>', '240'))).stdout).ingested_events, 1)
  const activity = readFleetActivity(stack.hostDb.db, Date.now())
  assert.deepEqual(activity.tasks.map(task => [task.host, task.kind, task.workload]).sort(), [['render', 'fleet.completed', 'blender_3d'], ['render', 'fleet.progress', 'blender_3d']])
  const shifted = activity.tasks.filter(task => task.kind === 'fleet.progress').map(task => ({ ...task, ts_ms: NOW }))
  assert.deepEqual(busy(shifted).releases.map(r => [r.eta_s, r.source]), [[100, 'progress']])
  assert.equal(Math.round(tower({}, activity.tasks).history.blender_3d.mean_s), 240)
})
