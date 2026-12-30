import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
  assert.equal(here.steps[1].run, "nice -n 10 sh <<'JOB'\n{\n<COMMAND>\n} </dev/null\nJOB")
  assert.deepEqual(here.limits, { max_ram_gb: 31, jobs: 10 })

  const [mirror] = await mirrorsOf([session({ conflicts: [{ root: 'Orbit/assets' }], ignore: { paths: ['/*', '!/Orbit/', '/Orbit/models/'] } })])
  const there = planFor(fleet([book({ ram_free_gb: 27 }), mini({ mirrors: [mirror] })]), build)
  assert.equal(there.route_kind, 'tailscale_ssh')
  assert.deepEqual(there.host, { os: 'macos', ssh: 'studio-box', workdir: '/srv/Projects/Orbit', workdir_from: 'mirror', differs_from_local: ['assets'], not_mirrored: ['models/'] })
  assert.deepEqual(stages(there), ['check', 'run', 'fetch']) // nothing to copy there, and only what is not mirrored to copy back
  assert.match(there.steps[2].only_if, /not_mirrored/)
  assert.match(there.steps[0].stop_if, /another branch or commit than you/)
  assert.equal(there.backup.target_id, 'laptop')
  const [both] = await mirrorsOf([session({ ignore: { paths: ['/*', '!/Orbit/', '!/Orbit-wt-fix/'] } })])
  const own = planFor(fleet([book({ ram_free_gb: 27 }), mini({ mirrors: [both] })]), { ...build, project_id: 'Orbit-wt-fix' })
  assert.equal(own.host.workdir, '/srv/Projects/Orbit-wt-fix')

  const cloned = planFor(fleet([book({ ram_free_gb: 27 }), mini({ inventory: [{ kind: 'worktree', path: '~/work/fix', repo: '~/code/Orbit', bytes: 1 }] })]), build)
  assert.equal(cloned.host.workdir, '~/code/Orbit')
  assert.deepEqual(stages(cloned), ['preflight', 'check', 'sync', 'run', 'fetch'])
  assert.deepEqual(cloned.steps.filter(s => s.writes_remote).map(s => s.stage), ['sync', 'run'])

  const waiting = planFor(fleet([book(), mini(), rendering(80)]), { ...render3d, project_id: 'Orbit' })
  assert.deepEqual(stages(waiting), ['wait', 'preflight', 'check', 'sync', 'run', 'fetch'])
  assert.equal(waiting.steps[0].seconds, 80)
  assert.equal(waiting.limits, undefined) // the memory that is free now says nothing about then
  // PowerShell reads all lines at once and hands on the exit code of a program
  const windows = "ssh render-win 'powershell -NoProfile -Command \"iex ([IO.StreamReader]::new([Console]::OpenStandardInput()).ReadToEnd())\"' <<'JOB'\n$ErrorActionPreference = 'Stop'\n"
  assert.equal(waiting.steps[4].run, windows + 'cd ~/Projects/Orbit/../<JOB_NAME>\n<COMMAND>\nexit $LASTEXITCODE\nJOB')
  assert.equal(waiting.steps[5].run, 'scp -r render-win:Projects/Orbit/../<JOB_NAME>/<RESULTS> .')
  const loose = planFor(fleet([book(), mini(), tower()]), render3d)
  assert.deepEqual(stages(loose), ['check', 'sync', 'run', 'fetch'])
  assert.equal(loose.steps[1].run, windows + 'mkdir <JOB_DIR>\nJOB\nscp -r <FILES> render-win:<JOB_DIR>/')
})

test('the steps of a plan run as printed: the other machine works on the right code, and no part of a command is lost', { skip: process.platform !== 'darwin' }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'yunna-steps-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const at = (...parts) => path.join(root, ...parts)
  for (const dir of ['bin', 'here/Projects', 'there/Projects']) await mkdir(at(dir), { recursive: true })
  // Stands in for the other machine: the same system with another home folder
  await writeFile(at('bin/ssh'), '#!/bin/sh\nshift\ncd "$THERE" && HOME="$THERE" exec sh -c "$*"\n', { mode: 0o755 })
  await writeFile(at('bin/scp'), '#!/bin/sh\ncp -R "$THERE/${2#*:}" "$3"\n', { mode: 0o755 })
  const env = {
    ...process.env, HOME: at('here'), THERE: at('there'), PATH: at('bin') + ':' + process.env.PATH, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'dev', GIT_AUTHOR_EMAIL: 'dev@example.com', GIT_COMMITTER_NAME: 'dev', GIT_COMMITTER_EMAIL: 'dev@example.com',
  }
  const sh = async (line, dir = 'here/Projects/Orbit') => (await promisify(execFile)('zsh', ['-fc', line], { cwd: at(dir), env })).stdout.trim()
  await sh(`git init -q --bare -b main origin && git clone -q origin here/Projects/Orbit 2>/dev/null && cd here/Projects/Orbit && echo old > code && git add code && git commit -qm old && git push -q origin main
    git clone -q ../../../origin ../../../there/Projects/Orbit && echo new > code && git commit -qam new && git worktree add -q ../Orbit-wt-fix && echo mine > ../Orbit-wt-fix/code`, '.')
  // Quotes, a pipe, several lines and a program that reads its input, as ffmpeg does
  const command = `cat > /dev/null\nprintf '%s\\n' "it's $(cat code)" | tee result\necho "nice $(ps -o nice= -p $$ | tr -d ' ')"`
  const fill = (line, words = {}) => Object.entries({ '<COMMAND>': command, '<JOB_NAME>': 'job', '<BRANCH>': 'main', '<JOB_DIR>': 'copy', '<RESULTS>': 'result', ...words }).reduce((text, [word, value]) => text.replaceAll(word, () => value), line)
  const run = async (plan, dir) => {
    const out = {}
    for (const step of plan.steps) out[step.stage] = await sh(fill(step.run), dir)
    return out
  }
  const machines = over => fleet([book({ ram_free_gb: 27 }), mini(over)])
  const nice = Number(await sh('ps -o nice= -p $$', '.'))

  const git = planFor(machines(), build)
  assert.match((await run(git)).preflight, /ahead 1/) // the agent sees that its commit is missing on the remote
  assert.match(await readFile(at('here/Projects/Orbit/result'), 'utf8'), /old/) // brought back from the other machine
  await rm(at('here/Projects/Orbit/result'))
  await sh('git push -q origin main && git -C ../../../there/Projects/Orbit worktree remove --force ../job')
  const pushed = await run(git)
  assert.equal(pushed.preflight, '## main...origin/main')
  assert.equal(pushed.run, `it's new\nnice ${nice + 5}`)
  const there = git.steps.find(s => s.stage === 'run').run
  await assert.rejects(sh(fill(there, { '<COMMAND>': 'echo before\nexit 7' })), err => err.code === 7)
  await assert.rejects(sh(fill(there, { '<JOB_NAME>': 'nowhere' })), err => err.stdout === '')

  // A worktree with changes that nobody pushed, while only the main checkout is mirrored
  const [mirror] = await mirrorsOf([session({ beta: { protocol: 'ssh', host: 'studio-box', path: at('there/Projects'), connected: true } })])
  const copied = planFor(machines({ mirrors: [mirror] }), { ...build, project_id: 'Orbit-wt-fix' })
  assert.deepEqual(stages(copied), ['sync', 'run', 'fetch'])
  assert.match(copied.report.progress, /"yunna.project_id","value":\{"stringValue":"Orbit-wt-fix"/) // so the board shows it in the row of the worktree
  assert.equal((await run(copied, 'here/Projects/Orbit-wt-fix')).run, `it's mine\nnice ${nice + 5}`)
  assert.match(await readFile(at('here/Projects/Orbit-wt-fix/result'), 'utf8'), /mine/)

  // A mirrored folder does not have to be a repository, and a job at home gets the same treatment
  await mkdir(at('there/Projects/Tide'))
  const plain = planFor(machines({ mirrors: [mirror] }), { workload: 'cpu_build', project_id: 'Tide' })
  assert.deepEqual(stages(plain), ['check', 'run', 'fetch'])
  await sh(plain.steps[0].run)
  assert.equal((await run(planFor(fleet([book()]), build))).run, `it's new\nnice ${nice + 10}`)
})

test('dispatch plan: cloud routes carry their checks before and after, and a billed review waits for the owner', () => {
  const pool = planFor(fleet([book({ ram_free_gb: 20 })]), render3d)
  assert.equal(pool.route_kind, 'cloud_bridge')
  assert.equal(pool.ready, true)
  assert.deepEqual(stages(pool), ['preflight', 'run', 'postflight'])
  assert.match(pool.steps[0].check, /zero active sessions and zero burn rate/)
  assert.equal(pool.steps[1].run, `yunna-agy-bridge bridge_colab_run '{"gpu":"L4","script":"<ABSOLUTE_SCRIPT.py>"}'`)
  assert.deepEqual(pool.steps[2].call, { tool: 'yunna_get_fleet_status', arguments: { postflight: 'colab' } })
  const video = planFor(fleet([book()]), { workload: 'veo_video' })
  assert.match(video.steps[0].check, /above its watermark$/)
  assert.deepEqual(video.steps[1].call, { tool: 'bridge_flow_generate', arguments: { prompt: '<PROMPT>', max_credits: '<MAX_CREDITS>' } })
  assert.equal(video.steps[1].run, `yunna-agy-bridge bridge_flow_generate '{"prompt":"<PROMPT>","max_credits":<MAX_CREDITS>}'`) // a number
  // The board shows jobs on a cloud too, if they are reported. They have no pid here
  assert.match(pool.report.progress, /"host","value":\{"stringValue":"colab"/)
  assert.ok(!pool.report.progress.includes('<PID>'))

  const review = planFor(fleet([book({ ram_free_gb: 20 })]), { workload: 'code_review', project_id: 'Orbit' })
  assert.equal(review.route_kind, 'cloud_cli')
  assert.equal(review.steps[1].run, "claude --cloud '<TASK>'")
  assert.match(review.steps[1].stop_if, /interactive terminal/)
  assert.ok(review.steps.every(s => !s.run?.includes('ultrareview')))
  assert.deepEqual(review.paid_option, { run: 'claude ultrareview --json', needs_owner_ok: true, why: 'billed per review on top of the plan' })
  assert.equal(review.backup.steps[1].run, "codex exec --cloud '<TASK>'")
  assert.equal(review.backup.steps[1].stop_if, undefined)
  assert.equal(planFor(fleet([book({ ram_free_gb: 20 })], { services: [], pools: [] }), render3d), null)
})

test('dispatch plan: names that a shell could run never reach a command, and login details stay in the local file', () => {
  const odd = mini({ ssh: null, inventory: [{ kind: 'worktree', path: '~/x', repo: '~/$(id)/Orbit', bytes: 1 }] })
  const plan = planFor(fleet([book({ ram_free_gb: 27 }), odd]), build)
  assert.equal(plan.host.workdir, '<WORKDIR>')
  assert.equal(plan.host.ssh, 'see hosts[id=studio].ssh in ~/.yunna/fleet.json')
  for (const project_id of ['$(touch x)', 'a`id`', "a';id;'", 'a"; id; "']) {
    const text = JSON.stringify(planFor(fleet([book({ ram_free_gb: 27 }), mini()]), { workload: 'cpu_build', project_id }))
    assert.ok(!/touch x|`id`|;id;|; id;/.test(text), text)
  }
  const spaced = planFor(fleet([book({ ram_free_gb: 27 }), mini()]), { workload: 'cpu_build', project_id: 'Night Sky' })
  assert.deepEqual([spaced.host.workdir, stages(spaced)], ['<JOB_DIR>', ['sync', 'run', 'fetch']]) // no remote, so it is copied
  const cloned = mini({ inventory: [{ kind: 'worktree', path: '~/x', repo: '~/code/Night Sky', bytes: 1 }] })
  const known = { projects: [{ project_id: 'Night Sky', has_remote: true, asset_state: 'clear' }] }
  const night = planFor(fleet([book({ ram_free_gb: 27 }), cloned], known), { workload: 'cpu_build', project_id: 'Night Sky' })
  assert.match(night.steps[1].run, /\ncd ~\/"code\/Night Sky" \|\| exit\n/)
  assert.equal(night.steps[4].run, "scp -r 'studio-box:code/Night Sky/../<JOB_NAME>/<RESULTS>' .")
})

test('the report lines of a plan run as printed and make the machine’s release known to the next agent', { skip: process.platform === 'win32' }, async t => {
  const yunnaHome = await mkdtemp(path.join(os.tmpdir(), 'yunna-dispatch-'))
  const stack = await startYunnaStack({ hostId: 'laptop', yunnaHome, homeDir: yunnaHome, port: 0, watch: false, probes: { networkPricing: false, allowSystemHostProbe: false } })
  t.after(async () => { await stack.close(); await rm(yunnaHome, { recursive: true, force: true }) })
  const busy = tasks => tower({
    gpu: { name: 'Sample GPU 12GB', total_gb: 12, free_gb: 4, utilization_pct: 96 },
    processes: [{ pid: 7, name: 'blender.exe', workload: 'blender_3d', ram_gb: 4, vram_gb: 7, cpu_pct: 30, elapsed_s: 100, on_gpu: true }],
  }, tasks)
  const probeFleet = async () => fleet([book(), mini(), tower()])
  const first = await callRecallTool('yunna_recommend_compute', { ...render3d, project_id: 'Orbit' }, { probeFleet, env: { YUNNA_PORT: String(new URL(stack.endpoint.url).port) } })
  const { report } = first.structuredContent.dispatch_plan
  const sh = line => promisify(execFile)('sh', ['-c', line])
  // The first line does not know the pid, so its placeholder stays and the job is matched by its kind
  assert.equal(JSON.parse((await sh(report.progress.replace('<0..1>', '0.5'))).stdout).ingested_events, 1)
  assert.equal(JSON.parse((await sh(report.completed.replace('<SECONDS>', '240').replace('<PID>', '7'))).stdout).ingested_events, 1)
  const activity = readFleetActivity(stack.hostDb.db, Date.now())
  assert.deepEqual(activity.tasks.map(task => [task.host, task.kind, task.workload, task.pid]).sort(), [['render', 'fleet.completed', 'blender_3d', 7], ['render', 'fleet.progress', 'blender_3d', null]])
  const shifted = activity.tasks.filter(task => task.kind === 'fleet.progress').map(task => ({ ...task, ts_ms: NOW }))
  assert.deepEqual(busy(shifted).releases.map(r => [r.eta_s, r.source]), [[100, 'progress']])
  assert.equal(Math.round(tower({}, activity.tasks).history.blender_3d.mean_s), 240)
})
