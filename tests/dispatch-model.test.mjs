import assert from 'node:assert/strict'
import test from 'node:test'
import { COMPUTE_WORKLOADS } from '../server/contracts/recall-tools.mjs'
import { recommendCompute } from '../server/projections/fleet.mjs'
import { book, build, cost, fleet, mini, mirrorsOf, NOW, pick, render3d, rendering, session, tower } from './fleet-fixtures.mjs'

test('every candidate carries a bill that adds up, and the cheapest one is the target', () => {
  for (const devices of [[book(), mini(), tower()], [book({ ram_free_gb: 30 }), mini(), rendering(80)], [mini({ online: false }), tower({ locked: false })]]) {
    for (const workload of Object.keys(COMPUTE_WORKLOADS)) {
      const advice = recommendCompute(fleet(devices), { workload, project_id: 'Orbit' })
      const costs = advice.candidates.map(c => {
        const parts = [c.est_wait_s, c.risk_s, c.est_sync_s, c.est_exec_s, c.headroom_penalty_s]
        assert.ok(parts.every(s => Number.isInteger(s) && s >= 0), workload + ' ' + c.id)
        assert.equal(parts.reduce((a, b) => a + b, 0), c.effective_eta_s)
        assert.ok(c.score_reason && !c.score_reason.includes('undefined') && !c.score_reason.includes('NaN'), c.score_reason)
        return c.effective_eta_s
      })
      assert.deepEqual(costs, costs.toSorted((a, b) => a - b))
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
  assert.match(soon.candidates[0].score_reason, /^等空出 80 秒 .*不占用 MacBook$/)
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
  const at = free => cost(fleet([book({ ram_free_gb: free }), mini()]), build, 'book')
  const reserve = 64 * 0.35 + COMPUTE_WORKLOADS.cpu_build.ram
  const curve = []
  for (let free = 64; free >= reserve; free -= 0.4) curve.push(at(free).headroom_penalty_s)
  assert.equal(curve[0], at(43).headroom_penalty_s) // above 60 % free only the build itself counts
  for (let i = 1; i < curve.length; i++) assert.ok(curve[i] >= curve[i - 1] && curve[i] - curve[i - 1] < 20, `${i}: ${curve[i - 1]} → ${curve[i]}`)
  assert.equal(at(reserve).headroom_penalty_s - curve[0], 300)
  assert.equal(pick(fleet([book(), mini()]), build), 'book')
  assert.equal(pick(fleet([book({ ram_free_gb: 32 }), mini()]), build), 'mini')
  const full = recommendCompute(fleet([book({ ram_free_gb: 25 }), mini({ online: false })]), build)
  assert.equal(full.excluded.find(n => n.id === 'book').reason, 'memory_reserve')
  assert.equal(full.route_mode, 'direct_cli')
  // The same load on a machine nobody sits at costs nothing extra
  assert.equal(cost(fleet([book(), mini({ ram_free_gb: 22 })]), build, 'mini').headroom_penalty_s, 0)
})

test('busy cores slow a build down, so a loaded machine passes work on although memory is free', () => {
  const agents = Array.from({ length: 4 }, (_, i) => ({ pid: i + 1, name: 'node', workload: 'other', ram_gb: 1, vram_gb: null, cpu_pct: 380, elapsed_s: 60 }))
  assert.equal(pick(fleet([book({ processes: agents }), mini()]), build), 'mini')
  assert.equal(cost(fleet([book({ processes: agents }), mini()]), build, 'book').est_exec_s, 450) // never less than a fifth of the machine
})

test('when the best machine is gone the plan names it, moves on and keeps a second way out', () => {
  for (const [over, reason] of [[{ online: false }, 'offline'], [{ locked: false, gpu: { total_gb: 12, free_gb: 3, utilization_pct: 90 } }, 'owner_gaming_or_active']]) {
    const advice = recommendCompute(fleet([book(), mini(), tower(over)]), render3d)
    assert.equal(advice.mode, 'relay')
    assert.equal(advice.target_id, 'mini')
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
  assert.equal(pick(fleet([book(), mini(), rendering(300)]), render3d), 'mini')
  assert.equal(pick(fleet([book({}, [ran('book', 1800)]), mini(), rendering(300)]), render3d), 'render')
})

test('a mirrored folder counts only for the projects it really contains, and its conflicts are named', async () => {
  const [mirror] = await mirrorsOf([session()])
  assert.deepEqual(mirror, { ssh: 'mini', from: '~/Projects', to: '/srv/Projects', only: ['Orbit', 'Tide'], skip: ['.DS_Store', 'node_modules'], conflicts: [] })
  const target = mini({ mirrors: [mirror] })
  const sync = (n, project_id) => cost(fleet([book(), n], { projects: [] }), { workload: 'cpu_build', project_id }, 'mini').sync
  assert.equal(sync(target, 'Orbit'), 'mirrored')
  assert.equal(sync(target, 'Orbit-wt-fix'), 'mirrored')
  assert.equal(sync(target, 'Elsewhere'), 'unknown')
  const [torn] = await mirrorsOf([session({ conflicts: [{ root: 'Orbit/assets' }] })])
  assert.equal(sync(mini({ mirrors: [torn] }), 'Orbit'), 'conflict')
  assert.equal(sync(mini({ mirrors: [torn] }), 'Tide'), 'mirrored')
  const [open] = await mirrorsOf([session({ ignore: { paths: ['Tide/'] } })])
  assert.equal(sync(mini({ mirrors: [open] }), 'Orbit'), 'mirrored')
  assert.equal(sync(mini({ mirrors: [open] }), 'Tide'), 'unknown')
  assert.deepEqual(await mirrorsOf([session({ paused: true }), session({ beta: { protocol: 'ssh', host: 'mini', path: '/srv', connected: false } })]), [])
})
