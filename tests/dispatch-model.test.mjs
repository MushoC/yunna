import assert from 'node:assert/strict'
import test from 'node:test'
import { COMPUTE_WORKLOADS } from '../server/contracts/recall-tools.mjs'
import { mirrorOf, recommendCompute } from '../server/projections/fleet.mjs'
import { book, build, cost, fleet, mini, mirrorsOf, NOW, pick, render3d, rendering, session, tower } from './fleet-fixtures.mjs'

test('every candidate carries a bill that adds up, and the cheapest one is the target', () => {
  for (const devices of [[book(), mini(), tower()], [book({ ram_free_gb: 30 }), mini(), rendering(80)], [mini({ online: false }), tower({ locked: false })]]) {
    for (const workload of Object.keys(COMPUTE_WORKLOADS)) {
      const advice = recommendCompute(fleet(devices), { workload, project_id: 'Orbit' })
      const costs = advice.candidates.map(c => {
        const parts = [c.est_wait_s, c.risk_s, c.est_sync_s, c.est_exec_s, c.headroom_penalty_s, c.quota_penalty_s, c.subscription_dividend_s]
        assert.ok(parts.every(s => Number.isInteger(s) && s >= 0), workload + ' ' + c.id)
        assert.equal(c.est_wait_s + c.risk_s + c.est_sync_s + c.est_exec_s, c.wall_time_s)
        assert.equal(c.headroom_penalty_s + c.quota_penalty_s - c.subscription_dividend_s, c.opportunity_cost_s)
        assert.equal(c.wall_time_s + c.opportunity_cost_s, c.effective_eta_s)
        assert.ok(c.effective_eta_s > 0, workload + ' ' + c.id)
        assert.ok(c.score_reason && !c.score_reason.includes('undefined') && !c.score_reason.includes('NaN'), c.score_reason)
        return c.effective_eta_s
      })
      assert.deepEqual(costs, costs.toSorted((a, b) => a - b))
      if (advice.candidates.length > 0) assert.equal(advice.candidates[0].pareto_optimal, true)
      assert.equal(advice.target_id, advice.candidates[0]?.id ?? null)
      assert.equal(advice.fallback_id, advice.candidates[1]?.id ?? null)
    }
  }
})

test('a strong machine that is about to be free beats idle ones, until waiting costs more than it saves', () => {
  const at = eta => recommendCompute(fleet([book(), mini(), rendering(eta)]), { ...render3d, project_id: 'Orbit' })
  const soon = at(80)
  assert.equal(soon.target_id, 'render')
  assert.equal(soon.mode, 'wait')
  assert.equal(soon.wait_s, 80)
  assert.deepEqual([soon.candidates[0].est_wait_s, soon.candidates[0].risk_s, soon.candidates[0].est_sync_s, soon.candidates[0].est_exec_s], [80, 12, 30, 120])
  assert.match(soon.candidates[0].score_reason, /^等空出 80 秒 .*不占用 Laptop$/)
  // The same machine is dropped once and stays dropped. There is no flapping in between
  const targets = Array.from({ length: 90 }, (_, i) => at(10 + i * 10).target_id)
  const turn = targets.findIndex(id => id !== 'render')
  assert.ok(turn >= 8 && turn < 30, String(turn))
  assert.ok(targets.slice(turn).every(id => id !== 'render'))
  // Far releases are not a plan
  assert.equal(at(1900).excluded.find(n => n.id === 'render').reason, 'gpu_busy')
  assert.equal(at(1900).failover.lost_id, 'render')
})

test('the owner’s machine gets dearer smoothly as memory runs out and hands work over before it hits the reserve', () => {
  const at = free => cost(fleet([book({ ram_free_gb: free }), mini()]), build, 'laptop')
  const reserve = 64 * 0.35 + COMPUTE_WORKLOADS.cpu_build.ram
  const curve = []
  for (let free = 64; free >= reserve; free -= 0.4) curve.push(at(free).headroom_penalty_s)
  assert.equal(curve[0], at(43).headroom_penalty_s) // above 60 % free only the build itself counts
  for (let i = 1; i < curve.length; i++) assert.ok(curve[i] >= curve[i - 1] && curve[i] - curve[i - 1] < 20, `${i}: ${curve[i - 1]} → ${curve[i]}`)
  assert.equal(at(reserve).headroom_penalty_s - curve[0], 300)
  assert.equal(pick(fleet([book(), mini()]), build), 'laptop')
  assert.equal(pick(fleet([book({ ram_free_gb: 32 }), mini()]), build), 'studio')
  const full = recommendCompute(fleet([book({ ram_free_gb: 25 }), mini({ online: false })]), build)
  assert.equal(full.excluded.find(n => n.id === 'laptop').reason, 'memory_reserve')
  assert.equal(full.route_mode, 'direct_cli')
  // The same load on a machine nobody sits at costs nothing extra
  assert.equal(cost(fleet([book(), mini({ ram_free_gb: 22 })]), build, 'studio').headroom_penalty_s, 0)
})

test('busy cores slow a build down, so a loaded machine passes work on although memory is free', () => {
  const agents = Array.from({ length: 4 }, (_, i) => ({ pid: i + 1, name: 'node', workload: 'other', ram_gb: 1, vram_gb: null, cpu_pct: 380, elapsed_s: 60 }))
  assert.equal(pick(fleet([book({ processes: agents }), mini()]), build), 'studio')
  assert.equal(cost(fleet([book({ processes: agents }), mini()]), build, 'laptop').est_exec_s, 450) // never less than a fifth of the machine
})

test('a machine that has to wait is priced as it will be then, and a short wait can beat starting at once', () => {
  const work = (workload, pid, ram_gb, cpu_pct, elapsed_s) => ({ pid, name: workload, workload, ram_gb, vram_gb: null, cpu_pct, elapsed_s })
  const ends = (host, workload, pid, progress) => [{ host, kind: 'fleet.progress', workload, pid, ts_ms: NOW, progress }]
  // The render that holds cores of the studio box is over before the build starts, so the build gets all of them
  const full = mini({ ram_free_gb: 15, memory_free_pct: 31, processes: [work('blender_3d', 5, 20, 1200, 270)] }, ends('studio', 'blender_3d', 5, 0.9))
  const later = cost(fleet([book({ ram_free_gb: 27 }), full]), build, 'studio')
  assert.deepEqual([later.wait_s, later.source, later.est_exec_s], [30, 'progress', 101])
  assert.equal(pick(fleet([book({ ram_free_gb: 27 }), full]), build), 'studio')
  // Memory is free already, but a compiler holds most cores for three more seconds
  const compiling = book({ ram_free_gb: 31, processes: [work('cpu_build', 9, 10, 1270, 297)] }, ends('laptop', 'cpu_build', 9, 0.99))
  const soon = recommendCompute(fleet([compiling, mini({ online: false })]), build)
  assert.equal(soon.target_id, 'laptop')
  assert.deepEqual([soon.candidates[0].wait_s, soon.candidates[0].est_exec_s], [3, 90])
  // So less free memory never makes a machine cheaper
  const at = free => cost(fleet([book({ ram_free_gb: free, models: [{ name: 'm', state: 'idle_unload', size_gb: 20, unload_in_s: 20 }] }), mini()]), build, 'laptop').effective_eta_s
  for (let free = 40; free > 8; free -= 0.4) assert.ok(at(free - 0.4) >= at(free), String(free))
  // Two releases are needed. The render is due first, but its end is the less certain one: 400 s and up to 160 more
  const both = unload_in_s => cost(fleet([book(), mini({
    ram_free_gb: 6, processes: [work('blender_3d', 5, 12, 100, 200)], models: [{ name: 'm', state: 'idle_unload', size_gb: 12, unload_in_s }],
  }, [{ host: 'studio', kind: 'fleet.completed', workload: 'blender_3d', ts_ms: NOW - 1000, duration_s: 600 }])]), build, 'studio')
  assert.deepEqual([both(450).wait_s, both(450).source, both(450).risk_s], [450, 'history', 110])
  for (let eta = 50; eta < 1700; eta += 50) assert.ok(both(eta + 50).effective_eta_s >= both(eta).effective_eta_s, String(eta))
})

test('the machine to spare is the primary workstation, also when another one asks', () => {
  const asked = fleet([book({ local: false, ssh: 'sample-laptop' }), mini({ local: true, ssh: null }), tower({ online: false })])
  assert.equal(pick(asked, render3d), 'studio')
  assert.equal(cost(asked, render3d, 'studio').headroom_penalty_s, 0)
  assert.ok(cost(asked, render3d, 'laptop').headroom_penalty_s > 0)
  // Without a MacBook it is the machine that asks
  assert.ok(cost(fleet([mini({ local: true }), tower()]), render3d, 'studio').headroom_penalty_s > 0)
})

test('when the best machine is gone the plan names it, moves on and keeps a second way out', () => {
  for (const [over, reason] of [[{ online: false }, 'offline'], [{ locked: false, gpu: { total_gb: 12, free_gb: 3, utilization_pct: 90 } }, 'owner_gaming_or_active']]) {
    const advice = recommendCompute(fleet([book(), mini(), tower(over)]), render3d)
    assert.equal(advice.mode, 'relay')
    assert.equal(advice.target_id, 'studio')
    assert.deepEqual(advice.failover, { lost_id: 'render', lost_reason: reason, backup_id: advice.fallback_id, extra_s: advice.candidates[1].effective_eta_s - advice.candidates[0].effective_eta_s })
    assert.ok(advice.fallback_id && advice.fallback_id !== 'render')
  }
  const alone = recommendCompute(fleet([book({ ram_free_gb: 20 }), mini({ online: false }), tower({ online: false })]), render3d)
  assert.equal(alone.target_id, 'colab')
  assert.equal(alone.fallback_id, null)
  assert.match(alone.candidates[0].score_reason, /目前只有它可用$/)
  const calm = recommendCompute(fleet([book(), mini(), tower()]), render3d)
  assert.equal(calm.target_id, 'render')
  assert.equal(calm.failover.lost_id, null)
  // A machine that could not do the job anyway is no loss
  const video = recommendCompute(fleet([book(), tower({ online: false })], { pools: [] }), { workload: 'veo_video' })
  assert.deepEqual([video.target_id, video.mode, video.failover.lost_id], [null, 'unavailable', null])
})

test('a report belongs to the job it is about: the pid decides, a finished job hands nothing on, CUDA needs no pid', () => {
  const pc = (workload, pid, tasks) => tower({
    gpu: { name: 'Sample GPU 12GB', total_gb: 12, free_gb: 4, utilization_pct: 96 },
    processes: [{ pid, name: 'app.exe', workload, ram_gb: 4, vram_gb: 7, cpu_pct: 30, elapsed_s: 480, on_gpu: true }],
  }, tasks.map(([kind, over]) => ({ host: 'render', kind, workload: 'blender_3d', ts_ms: NOW - 1000, ...over }))).releases.map(r => [r.eta_s, r.source])
  const mine = ['fleet.progress', { pid: 77, progress: 0.5 }]
  assert.deepEqual(pc('blender_3d', 77, [mine]), [[478, 'progress']])
  assert.deepEqual(pc('blender_3d', 77, [['fleet.completed', { ts_ms: NOW, duration_s: 60 }], mine]), [[478, 'progress']])
  assert.deepEqual(pc('blender_3d', 77, [['fleet.progress', { ts_ms: NOW, progress: 0.99 }], mine]), [[478, 'progress']])
  // Another job without a pid is over. Its last progress says nothing about the one that still runs
  assert.deepEqual(pc('blender_3d', 77, [['fleet.failed', { ts_ms: NOW }], ['fleet.progress', { progress: 0.99 }]]), [])
  assert.deepEqual(pc('ml', 88, [['fleet.progress', { workload: 'cuda_12g', progress: 0.5 }]]), [[478, 'progress']])
})

test('a caller that knows how long its job takes gets an answer for that job', () => {
  // The PC is free in ten minutes. A short render goes elsewhere, a long one is done sooner by waiting
  const at = expected_run_s => recommendCompute(fleet([book(), mini(), rendering(600)]), { ...render3d, project_id: 'Orbit', expected_run_s })
  assert.equal(at(60).target_id, 'studio')
  const long = at(7200)
  assert.deepEqual([long.target_id, long.mode, long.wait_s], ['render', 'wait', 600])
  const here = long.candidates.find(c => c.id === 'laptop')
  assert.deepEqual([here.est_exec_s, here.exec_source, long.job.runs], [7200, 'estimate', 0])
  assert.throws(() => at(0), /invalid expected_run_s/)
  // Colab offers an L4 for it, with 0.8 of the speed of the reference 12 GB discrete GPU
  assert.equal(cost(fleet([book()]), { workload: 'cuda_12g', expected_run_s: 900 }, 'colab').est_exec_s, 1125)
})

test('finished runs teach the size of a job, not the speed of the machine they happened to run on', () => {
  const ran = (host, duration_s) => ({ host, kind: 'fleet.completed', workload: 'blender_3d', ts_ms: NOW - 1000, duration_s })
  const usual = recommendCompute(fleet([book(), mini(), tower()]), render3d)
  // Two long renders on the fast machine. The other machines are scaled by the same factor, so it stays the first choice
  const longer = recommendCompute(fleet([book(), mini(), tower({}, [ran('render', 500), ran('render', 700)])]), render3d)
  assert.deepEqual(longer.job, { size_s: 600, runs: 2 })
  assert.equal(longer.target_id, usual.target_id)
  for (const c of longer.candidates) {
    assert.equal(c.exec_source, 'history')
    assert.ok(Math.abs(c.est_exec_s / usual.candidates.find(u => u.id === c.id).est_exec_s - 5) < 0.05, c.id)
  }
  // A long job makes the wait for the fast machine worth more
  assert.equal(pick(fleet([book(), mini(), rendering(300)]), render3d), 'studio')
  assert.equal(pick(fleet([book({}, [ran('laptop', 1800)]), mini(), rendering(300)]), render3d), 'render')
})

test('a mirrored folder counts only for the projects it really contains, and its conflicts are named', async () => {
  const [mirror] = await mirrorsOf([session()])
  assert.deepEqual(mirror, { ssh: 'studio-box', from: '~/Projects', to: '/srv/Projects', rules: session().ignore.paths, conflicts: [] })
  const target = mini({ mirrors: [mirror] })
  const sync = (n, project_id, over = { projects: [] }) => cost(fleet([book(), n], over), { workload: 'cpu_build', project_id }, 'studio').sync
  assert.equal(sync(target, 'Orbit'), 'mirrored')
  assert.equal(sync(target, 'Elsewhere'), 'unknown')
  // The folder of a worktree is not mirrored. It is copied, because the mirrored git data is shared by both machines
  assert.equal(sync(target, 'Orbit-wt-fix', {}), 'unknown')
  assert.equal(sync(mini(), 'Orbit-wt-fix', {}), 'git')
  // Files that nobody could check may be missing on the remote
  for (const asset_state of ['unknown', 'timeout', undefined]) {
    assert.equal(sync(mini(), 'Orbit', { projects: [{ project_id: 'Orbit', has_remote: true, asset_state }] }), 'unknown')
  }
  const [torn] = await mirrorsOf([session({ conflicts: [{ root: 'Orbit/assets' }] })])
  assert.equal(sync(mini({ mirrors: [torn] }), 'Orbit'), 'conflict')
  assert.equal(sync(mini({ mirrors: [torn] }), 'Tide'), 'mirrored')
  const [open] = await mirrorsOf([session({ ignore: { paths: ['Tide/'] } })])
  assert.equal(sync(mini({ mirrors: [open] }), 'Orbit'), 'mirrored')
  assert.equal(sync(mini({ mirrors: [open] }), 'Tide'), 'unknown')
  // Mutagen names ten conflicts at most. Beyond that no project of the session is known to be the same
  const [many] = await mirrorsOf([session({ conflicts: [{ root: 'Tide/a' }], excludedConflicts: 4 })])
  assert.deepEqual(mirrorOf({ mirrors: [many] }, 'Orbit').conflicts, ['*'])
  // The last rule that matches decides, and rules inside a project name what is never copied
  const seen = async (paths, over = {}) => mirrorOf({ mirrors: await mirrorsOf([session({ ignore: { paths, ...over } })]) }, 'Orbit')
  assert.deepEqual((await seen(['/*', '!/Orbit/', '/Orbit/assets/', '/Tide/x/', '*.npz', '**/*.db', 'node_modules/'], { vcs: true })).omits, ['assets/', '*.npz', '**/*.db', 'node_modules/', '.git/'])
  for (const [paths, there] of [[['/Orb*'], false], [['/*', '!/Orb*/'], true], [['!/Orbit/', '/*'], false], [['*', '!Orbit'], true], [['Tide', 'Orbit.old'], true]]) {
    assert.equal(Boolean(await seen(paths)), there, paths.join(' '))
  }
  assert.deepEqual(await mirrorsOf([session({ paused: true }), session({ beta: { protocol: 'ssh', host: 'studio-box', path: '/srv', connected: false } })]), [])
})

test('perishable subscription surplus flips priority to expiring cloud quota and guarantees strict Pareto optimality', () => {
  const review = { workload: 'code_review', project_id: 'Orbit' }
  const withWindow = (used_percent, leftMin, totalMin = 300) => fleet([book({ ram_free_gb: 25 }), mini({ online: false }), tower()], {
    services: [{
      id: 'claude_cloud', label: 'claude', host: 'claude', kind: 'sandbox', online: true, limited: false, host_sessions: 0,
      rolling: { windows: [{ minutes: totalMin, used_percent, reset_ms: NOW + leftMin * 60_000 }] },
      capabilities: { cloud: true, ultrareview: true },
    }],
  })
  // 1. Failure-condition guard: when window reset_ms is unobserved, never issue blind surplus dividends
  const blind = recommendCompute(fleet([book({ ram_free_gb: 25 }), mini({ online: false }), tower()]), review)
  assert.equal(blind.candidates.find(c => c.id === 'claude_cloud').subscription_dividend_s, 0)
  assert.equal(blind.target_id, 'render')

  // 2. Expiring 5h window surplus (only 20% used with 60 min left -> rho = 3.88 >> 1): burns Claude Cloud before reset!
  const expiring = recommendCompute(withWindow(20, 60), review)
  const cloudCand = expiring.candidates.find(c => c.id === 'claude_cloud')
  assert.equal(expiring.target_id, 'claude_cloud')
  assert.equal(cloudCand.pareto_optimal, true)
  assert.ok(cloudCand.subscription_dividend_s >= 140, String(cloudCand.subscription_dividend_s))
  assert.match(cloudCand.score_reason, /订阅余量红利/)

  // 3. Monotonicity: closer expiration or lower used_percent strictly increases or maintains surplus dividend
  const divAt = (used, leftMin) => recommendCompute(withWindow(used, leftMin), review).candidates.find(c => c.id === 'claude_cloud').subscription_dividend_s
  assert.ok(divAt(20, 30) >= divAt(20, 90) && divAt(20, 90) >= divAt(20, 240))
  assert.ok(divAt(10, 60) >= divAt(40, 60) && divAt(40, 60) >= divAt(70, 60))

  // 4. Scarcity guard: 88% used early in the 5h window (240 min left) suppresses dividend to 0 and adds quota guard penalty
  const scarce = recommendCompute(withWindow(88, 240), review).candidates.find(c => c.id === 'claude_cloud')
  assert.equal(scarce.subscription_dividend_s, 0)
  assert.ok(scarce.quota_penalty_s > 80, String(scarce.quota_penalty_s))
  assert.equal(recommendCompute(withWindow(88, 240), review).target_id, 'render')

  // 5. Expiring / abundant Colab monthly CCU beats secondary Studio Box on 3D bake when discrete GPU box is offline
  const richColab = fleet([book(), mini(), tower({ online: false })], {
    pools: [{
      id: 'colab', online: true, cold_start_s: 90, balance_ccu: 280, safe_watermark: 50,
      billing_cycle_reset_day: 29, active_sessions: 0, burn_rate_ccu_per_hour: 0, binding: { status: 'ready' },
    }],
  })
  const bake = recommendCompute(richColab, render3d)
  assert.equal(bake.target_id, 'colab')
  assert.equal(bake.candidates[0].pareto_optimal, true)

  // 6. Randomized verification across 2,000 stochastic fleet & subscription states: winner is ALWAYS strictly Pareto-optimal
  let s = 42
  const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 0x100000000)
  const workloads = Object.keys(COMPUTE_WORKLOADS)
  for (let trial = 0; trial < 2000; trial++) {
    const wl = workloads[trial % workloads.length]
    const snap = fleet(
      [
        book({ ram_free_gb: Math.round(18 + rand() * 44), online: rand() > 0.1 }),
        mini({ ram_free_gb: Math.round(10 + rand() * 36), online: rand() > 0.2 }),
        rand() > 0.4 ? rendering(Math.round(20 + rand() * 900)) : tower({ online: rand() > 0.25 }),
      ],
      {
        services: [{
          id: 'claude_cloud', label: 'claude', host: 'claude', kind: 'sandbox', online: rand() > 0.15, limited: false, host_sessions: 0,
          rolling: rand() > 0.2 ? { windows: [{ minutes: 300, used_percent: Math.round(rand() * 96), reset_ms: NOW + Math.round(5 + rand() * 290) * 60_000 }] } : null,
          capabilities: { cloud: true, ultrareview: true },
        }],
        pools: [
          {
            id: 'colab', online: rand() > 0.15, cold_start_s: 90, balance_ccu: Math.round(55 + rand() * 350), safe_watermark: 50,
            billing_cycle_reset_day: 1 + Math.floor(rand() * 28), active_sessions: 0, burn_rate_ccu_per_hour: 0, binding: { status: 'ready' },
          },
          { id: 'flow', online: true, cold_start_s: null, balance_credits: Math.round(320 + rand() * 1500), safe_watermark: 300, billing_cycle_reset_day: 15, binding: { status: 'ready' } },
        ],
      },
    )
    const out = recommendCompute(snap, { workload: wl, project_id: 'Orbit' })
    if (out.candidates.length > 0) {
      const winner = out.candidates[0]
      assert.equal(winner.id, out.target_id)
      assert.equal(winner.pareto_optimal, true, `trial ${trial} (${wl}): winner ${winner.id} was Pareto-dominated!`)
    }
  }
})
