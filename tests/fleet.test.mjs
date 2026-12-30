import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parseColab, parseColabSessions, parseColabUsage, parseFlow, readCloudQuota } from '../server/collectors/cloud-quota.mjs'
import { boundedProbe, commandTimeoutMs, FLOW_PROBE_TIMEOUT_MS, parseMacMetrics, parseWindowsMetrics, probeDevice, PROBE_TIMEOUT_MS } from '../server/collectors/fleet-probe.mjs'

import { API_PATHS, assertRouteResponse } from '../server/contracts/api-contract.mjs'
import { createFleet, fleetForBoard, fleetTopology } from '../server/fleet.mjs'
import { projectDevice, readFleetActivity, recommendCompute, cleanupPrompt } from '../server/projections/fleet.mjs'
import { callRecallTool, RECALL_TOOLS } from '../server/recall-mcp.mjs'
import { startYunnaStack } from '../server/index.mjs'
import { session } from './fleet-fixtures.mjs'

const NOW = Date.UTC(2026, 5, 15, 12)
const ISO = new Date(NOW).toISOString()
const fakeSecret = ['sk', 'proj', 'abcde12345678901234567890'].join('-')
const usage = 'Current balance: 965.40 compute units\nUsage rate: 0.00/hr\nActive assignments: 0'
const noSessions = '[colab] No active sessions found on server.'
const flowBalance = 'Profile: test\nGoogle account: test@example.org\nCredits: 9,420\nSKU: plan'
const cli = async (file, args) => file === 'gflow' ? flowBalance : args[0] === 'usage' ? usage : noSessions
const sampleMac = `::ram
68719476736
Pages free: 1
System-wide memory free percentage: 87%
vm.swapusage: total = 4096.00M  used = 1024.00M  free = 3072.00M  (encrypted)
::model
MacBook Pro
::disks
/dev/volume 2097152 1048576 1048576 50% /
/dev/extra 10485760 1048576 9437184 10% /Volumes/Extra SSD
::processes
 102 42.3 2097152 01:03:07 /Applications/Editor Helper
::ollama
NAME ID SIZE PROCESSOR CONTEXT RUNNER UNTIL
embed abc 689 MB 100% GPU 8192 llamacpp Forever
render xyz 27 GB 100% GPU 8192 llamacpp 30 minutes from now`

const winData = {
  total_kb: 32 * 1024 ** 2, free_kb: 15 * 1024 ** 2, locked: true,
  disks: ['C:', 'D:', 'E:'].map(DeviceID => ({ DeviceID, FreeSpace: 195 * 1024 ** 3, Size: 512 * 1024 ** 3 })),
  gpu: ['RTX, 12288, 4300, 83'],
  processes: [{ pid: 1024, name: 'blender.exe', cpu: 26, bytes: 3 * 1024 ** 3, elapsed: 180 }],
  apps: [String.raw`1024, C:\Tools\blender.exe, 5427`, '2048, Desktop.exe, [N/A]'],
}

async function tempHome(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'yunna-fleet-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('macOS pressure, swap, df, elapsed process and Ollama residency use independent signals', () => {
  const mac = parseMacMetrics(sampleMac)
  assert.equal(mac.ram_total_gb, 64)
  assert.equal(mac.memory_free_pct, 87)
  assert.equal(mac.swap_used_gb, 1)
  assert.equal(mac.role, 'macbook')
  assert.equal(mac.disks[1].mount, '/Volumes/Extra SSD')
  assert.equal(mac.disks[1].free_gb, 9)
  assert.equal(mac.processes[0].name, 'Editor Helper')
  assert.equal(mac.processes[0].elapsed_s, 3787)
  assert.equal(mac.models[0].state, 'resident')
  assert.equal(mac.models[0].unload_in_s, null)
  assert.equal(mac.models[1].unload_in_s, 1800)
  assert.equal(parseMacMetrics(sampleMac.replace('87%', 'unknown')).memory_free_pct, null)
})

test('a Blender window that is only open is no job, a render is one although it hardly uses the CPU', () => {
  const mac = (cpu, gpu) => parseMacMetrics(sampleMac.replace('::ollama', ` 77 ${cpu} 3145728 2-02:00:00 /Applications/Blender\n${gpu}::ollama`)).processes.find(p => p.pid === 77).workload
  assert.deepEqual([mac(.3, '::gpu\n9 12.5\n77 0.1\n'), mac(0, '::gpu\n9 12.5\n')], ['other', 'other'])
  assert.deepEqual([mac(2.7, '::gpu\n77 34.9\n'), mac(640, '::gpu\n77 0\n'), mac(.3, '')], ['blender_3d', 'blender_3d', 'blender_3d'], 'also on the CPU, and where nothing is known')
  const pc = (cpu, load) => parseWindowsMetrics(JSON.stringify({ ...winData, gpu: ['RTX, 12288, 4300, ' + load], processes: [{ ...winData.processes[0], cpu }] })).processes[0].workload
  assert.deepEqual([pc(1, 3), pc(1, 97), pc(300, 3), pc(1, '[N/A]')], ['other', 'blender_3d', 'blender_3d', 'blender_3d'])
})

test('agents get the jobs that run, the finished ones stay on the board', async () => {
  const jobs = ['running', 'done'].map(state => ({ workload: 'cpu_build', state }))
  const { structuredContent } = await callRecallTool('yunna_get_fleet_status', {}, { probeFleet: async () => ({ devices: [{ id: 'book', jobs }], pools: [{ id: 'colab', jobs }], services: [{ id: 'aws' }] }) })
  assert.deepEqual([structuredContent.devices, structuredContent.pools].map(nodes => nodes[0].jobs.map(job => job.state)), [['running'], ['running']])
  assert.deepEqual(structuredContent.services, [{ id: 'aws' }])
})

test('Windows uses native SSH port 22 and encoded PowerShell, merges GPU processes by pid, preserves WDDM unknowns', async () => {
  const calls = []
  const tailSsh = ['operator@render', 'tail00a1b2', 'ts', 'net'].join('.')
  const result = await boundedProbe(signal => probeDevice({ os: 'windows', ssh: tailSsh }, signal, async (bin, args) => {
    assert.equal(bin, 'ssh')
    assert.equal(args[args.indexOf('-p') + 1], '22')
    assert.ok(args.includes('BatchMode=yes'))
    const command = args.at(-1)
    assert.match(command, /^powershell -NoProfile -EncodedCommand /)
    assert.ok(command.length < 8191)
    const script = Buffer.from(command.split(' ').at(-1), 'base64').toString('utf16le')
    assert.match(script, /\$ProgressPreference='SilentlyContinue'/)
    calls.push(script)
    if (script.includes('Get-Process')) return JSON.stringify(winData)
    assert.match(script, /Get-YunnaSize worktree/)
    assert.doesNotMatch(script, /function measure\(/i)
    return JSON.stringify({ home: 'C:/account', items: [{ kind: 'video', path: 'C:/account/test', bytes: 2048 }] })
  }))
  assert.ok(calls.some(s => s.includes('LockApp') && s.includes('nvidia-smi')))
  assert.equal(result.locked, true)
  assert.equal(result.ram_free_gb, 15)
  assert.deepEqual(result.disks.map(d => d.mount), ['C:', 'D:', 'E:'])
  assert.equal(result.gpu.total_gb, 12)
  assert.equal(result.gpu.utilization_pct, 83)
  const load = gpu => parseWindowsMetrics(JSON.stringify({ ...winData, gpu: [gpu] })).gpu.utilization_pct
  assert.deepEqual([load('RTX, 12288, 9400, 29, 210, 3105'), load('RTX, 12288, 4300, 96, 2700, 3105'), load('RTX, 12288, 4300, [N/A], 210, 3105')], [2, 83, null])
  assert.equal(result.processes.length, 2)
  assert.equal(result.processes[0].vram_gb, 5427 / 1024)
  assert.equal(result.processes[1].vram_gb, null)
  assert.equal(result.inventory[0].path, '~/test')
})

test('SSH inventory excludes primary worktree, quotes roots as data and avoids nested double-counting', async () => {
  const server = { os: 'macos', ssh: 'builder', repos: ["~/alpha's project"], cache_dirs: [{ kind: 'bake', path: '~/sample' }] }
  const record = `home\t/profile
bake\t12\t/profile/work/a/tmp\t
worktree\t24\t/profile/work/a\t/profile/main
browser\t2\t/tmp/chrome-headless-${fakeSecret}\t
video\t1\t/profile/work/a.blend\t`
  const result = await boundedProbe(signal => probeDevice(server, signal, async (bin, args) => {
    const script = args.at(-1)
    if (script.includes('memory_pressure')) return sampleMac
    assert.match(script, /worktree list --porcelain -z/)
    assert.match(script, /first=0; continue/)
    assert.doesNotMatch(script, /worktree remove|git clean|rm -/)
    return record
  }))
  assert.equal(result.inventory.length, 2)
  assert.deepEqual(result.inventory[0], { kind: 'worktree', path: '~/work/a', repo: '~/main', bytes: 24576 })
  assert.ok(!JSON.stringify(result).includes(fakeSecret))
})

test('agent worktree roots include nested slots, skip main checkouts and follow individual opt-ins', async t => {
  const home = await tempHome(t)
  const paths = ['.codex/worktrees/slot/study','.claude/worktrees/fix','.claude/worktrees/main/.git']
  for (const dir of paths) {
    await mkdir(path.join(home, dir), { recursive: true })
    await writeFile(path.join(home, dir, 'image.bin'), 'test'.repeat(4096))
  }
  const get = async agentRoots => boundedProbe(signal => probeDevice({ local:true,os:'macos',repos:[],agentRoots }, signal, async (bin, args) => {
    if (args[1].includes('memory_pressure')) return sampleMac
    if (process.platform === 'win32') return 'home\t/profile\nworktree\t12\t/profile/.codex/worktrees/slot/study\t\nworktree\t18\t/profile/.claude/worktrees/fix\t'
    const result = await promisify(execFile)(bin,args,{env:{...process.env,HOME:home,TMPDIR:home},signal})
    return result.stdout
  }))
  for (const roots of [['codex','claude'],['codex'],[]]) {
    const inv = (await get(roots)).inventory.filter(row=>row.kind==='worktree')
    assert.deepEqual(inv.map(row=>row.path).sort(),paths.slice(0,roots.length).map(p=>'~/'+p).sort())
  }
})

test('cloud CLI parsing omits accounts, accepts active assignments and never infers zero from broken output', () => {
  assert.deepEqual(parseFlow(flowBalance), { balance_credits: 9420 })
  assert.deepEqual(parseColab(usage, noSessions), { balance_ccu: 965.4, burn_rate_ccu_per_hour: 0, active_sessions: 0 })
  assert.equal(parseColab(usage, '[x] endpoint | Hardware: L4 | Shape: default | Variant: GPU').active_sessions, 1)
  assert.equal(parseColab(usage.replace('assignments: 0', 'assignments: 2'), noSessions).active_sessions, 2)
  assert.deepEqual(
    parseColabSessions('[colab] No active sessions found on server.\n[?] synth-ep-1 | Hardware: T4 | Shape: High-RAM | Variant: GPU'),
    { active_sessions: 1, active_hardware: ['T4'], suspicious_empty: false },
  )
  assert.deepEqual(
    parseColabSessions('[?] synth-ep-2 | Hardware: V5E1 | Shape: Default | Variant: TPU\nActive assignments: 2'),
    { active_sessions: 2, active_hardware: ['V5E1'], suspicious_empty: false },
  )
  assert.deepEqual(
    parseColabSessions('[?] private-host@example.org | Hardware: MYSTERY_GPU_999 | Shape: Default | Variant: GPU'),
    { active_sessions: 1, active_hardware: [], suspicious_empty: false },
  )
  assert.equal(
    parseColabSessions({ stdout: noSessions, stderr: 'Error: credentials expired, login required' }).suspicious_empty,
    true,
  )
  assert.throws(() => parseColab(usage, 'no connection'))
  assert.throws(() => parseColabUsage(usage.replace('assignments: 0', 'assignments: ?')))
  assert.throws(() => parseColabUsage(usage.replace('assignments: 0', 'assignments: 0x')))
  assert.throws(() => parseColabSessions('Active sessions: 0x'))
  assert.throws(() => parseFlow('Sign in again'))
})

test('idle cloud ledger light-probes Colab sessions, skips safe Flow preflights, always checks postflight and observes Flow resets', async t => {
  const yunnaHome = await tempHome(t)
  const file = path.join(yunnaHome, 'cloud-quota-ledger.json')
  const probeCfg = path.join(yunnaHome, 'colab-probe-sessions.json')
  const calls = []
  const read = (options = {}) => readCloudQuota({ yunnaHome, now: NOW, run: async (bin, args) => {
    calls.push([bin, ...args].join(' '))
    return cli(bin, args)
  }, ...options })
  const first = await read()
  assert.equal(first.pools[0].source, 'cli')
  assert.equal(first.pools[0].skip_preflight, false)
  assert.equal(first.pools[1].balance_credits, 9420)
  assert.deepEqual(calls.splice(0), ['colab usage', `colab --config ${probeCfg} sessions`, 'gflow credits user'])
  const second = await read({ now: NOW + 60_000 })
  assert.equal(second.pools[0].source, 'ledger')
  assert.equal(second.pools[0].skip_preflight, false)
  assert.equal(second.pools[0].last_checked_at, ISO)
  assert.equal(second.pools[1].source, 'ledger')
  assert.equal(second.pools[1].skip_preflight, true)
  assert.equal(second.pools[1].postflight_required, true)
  assert.deepEqual(calls.splice(0), [`colab --config ${probeCfg} sessions`])
  assert.equal(first.pools[1].postflight_confirmed, false)
  assert.equal((await read({ postflight: 'flow' })).pools[1].postflight_confirmed, true)
  assert.deepEqual(calls.splice(0), [`colab --config ${probeCfg} sessions`, 'gflow credits user'])
  const post = await read({ postflight: 'colab', run: async (bin, args) =>
    args.at(-1) === 'usage' ? usage.replace('0.00/hr', '2.10/hr') : cli(bin, args) })
  assert.equal(post.pools[0].postflight_confirmed, false)
  await read()
  assert.deepEqual(calls.splice(0), ['colab usage', `colab --config ${probeCfg} sessions`])
  const data = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(data.colab.last_checked_at, ISO)
  assert.ok(!JSON.stringify(data).includes('example.org'))
  data.colab.active_sessions = 1
  data.flow.safe_watermark = 9420
  await writeFile(file, JSON.stringify(data))
  await read()
  assert.equal(calls.splice(0).length, 3)
  data.colab.active_sessions = 0
  data.flow.safe_watermark = 300
  data.flow.billing_cycle_reset_day = 15
  data.flow.last_checked_at = new Date(NOW - 13 * 3600_000).toISOString()
  await writeFile(file, JSON.stringify(data))
  await read()
  assert.deepEqual(calls.splice(0), [`colab --config ${probeCfg} sessions`, 'gflow credits user'])
  const failed = await read({ postflight: 'flow', run: async (bin, args) => {
    if (bin === 'gflow') throw new Error(fakeSecret)
    return cli(bin, args)
  } })
  assert.equal(failed.pools[1].online, false)
  assert.ok(!JSON.stringify(failed).includes(fakeSecret))
  await read()
  assert.deepEqual(calls, [`colab --config ${probeCfg} sessions`, 'gflow credits user'])
})

const progress = { host: 'render', pid: 1024, workload: 'blender_3d', ts_ms: NOW, kind: 'fleet.progress', progress: 0.8 }
const task = { workload: 'blender_3d' }

function device(win, overrides = {}, tasks = []) {
  const values = win ? parseWindowsMetrics(JSON.stringify(winData)) : parseMacMetrics(sampleMac)
  return projectDevice({
    id: win ? 'render' : 'book', os: win ? 'windows' : 'macos', label: win ? 'Windows' : 'MacBook',
    local: !win, online: true, inventory: [], inventory_complete: true, ...values, models: [], ...overrides,
  }, { sessions: [], tasks }, NOW)
}

function snapshot(devices) {
  return {
    observed_ms: NOW, devices, reclaim_bytes: devices.reduce((sum, d) => sum + d.reclaim_bytes, 0),
    pools: [
      { id: 'colab', online: true, skip_preflight: true, cold_start_s: 90, balance_ccu: 120, safe_watermark: 50, active_sessions: 0, burn_rate_ccu_per_hour: 0 },
      { id: 'flow', online: true, skip_preflight: true, cold_start_s: null, balance_credits: 987, safe_watermark: 300 },
    ],
  }
}

test('validated progress or same-host average lets a fitting 45s release beat 90s cold start, never a stale or insufficient release', () => {
  const upcoming = device(true, {}, [progress])
  const fleet = snapshot([upcoming, device(false)])
  const choice = recommendCompute(fleet, task)
  assert.equal(upcoming.eta_s, 45)
  assert.equal(choice.target_id, 'render')
  assert.equal(choice.mode, 'wait')
  assert.equal(choice.fallback_id, 'colab')
  assert.equal(choice.candidates[0].source, 'progress')
  assert.equal(recommendCompute(fleet, { ...task, min_vram_gb: 10 }).target_id, 'colab')
  assert.equal(recommendCompute(fleet, { ...task, min_disk_gb: 200 }).target_id, 'colab')
  const history = [210, 240].map(duration_s => ({ ...progress, pid: 8, kind: 'fleet.completed', duration_s }))
  const averaged = device(true, {}, history)
  assert.equal(averaged.eta_s, 45)
  assert.equal(averaged.releases[0].source, 'history')
  assert.equal(device(true, {}, [{ ...history[0], host: 'other' }]).eta_s, null)
  assert.equal(device(true, {}, [{ ...history[0], workload: 'video_encode' }]).eta_s, null)
  assert.equal(device(true, {}, [{ ...progress, ts_ms: NOW - 700000 }]).eta_s, null)
  assert.equal(device(true, {}, [{ ...progress, progress: 1 }]).eta_s, null)
  fleet.pools[0].cold_start_s = 30
  assert.equal(recommendCompute(fleet, task).target_id, 'colab')
})

test('configured host alias joins live sessions and progress without crossing machines', () => {
  const renamed = projectDevice({ ...device(true), id: 'tower' }, {
    tasks: [progress],
    sessions: [
      { origin_host: 'Render', source_app: 'codex_cli', project_id: 'Scene' },
      { origin_host: 'other', source_app: 'claude_cli', project_id: 'Other' },
    ],
  }, NOW, ['render'])
  assert.equal(renamed.eta_s, 45)
  assert.deepEqual(renamed.sessions.map(s => s.project_id), ['Scene'])
  const offline = device(true, { online: false })
  const book = device(false, { local: false })
  const mini = device(false, { id: 'mini', role: 'mac_mini' })
  const relay = recommendCompute(snapshot([offline, mini, book]), task)
  assert.equal(relay.target_id, 'mini')
  assert.equal(relay.fallback_id, 'colab')
  assert.equal(relay.candidates[1].balance_ccu, 120)
})

test('unknown ETA stays null, owner activity always yields, missing GPU and low balance are never treated as idle', () => {
  const unknown = device(true)
  assert.equal(unknown.eta_s, null)
  assert.equal(recommendCompute(snapshot([unknown]), task).target_id, 'colab')
  const gaming = device(true, { locked: false }, [progress])
  const routed = recommendCompute(snapshot([gaming]), task)
  assert.equal(gaming.state, 'owner_gaming_or_active')
  assert.equal(routed.target_id, 'colab')
  assert.equal(routed.mode, 'relay')
  assert.equal(routed.excluded[0].reason, 'owner_gaming_or_active')
  const unavailable = snapshot([device(true, { gpu: null })])
  unavailable.pools[0].balance_ccu = 50
  const none = recommendCompute(unavailable, task)
  assert.equal(none.mode, 'unavailable')
  assert.equal(none.wait_s, null)
  assert.equal(none.target_id, null)
  const idle = device(true, { gpu: { free_gb: 9.5, total_gb: 12, utilization_pct: 1 }, processes: [] })
  assert.equal(recommendCompute(snapshot([idle]), task).target_id, 'render')
})

test('reserve is applied after assignment; local idle unloading can qualify, an offline host routes to Colab or MacBook', () => {
  const book = device(false, { ram_total_gb: 40, ram_free_gb: 18 })
  const below = device(false, { id: 'mini', ram_total_gb: 40, ram_free_gb: 17.99 })
  const offline = device(true, { online: false })
  const fleet = snapshot([below, book, offline, device(false, { id: 'studio', online: false })])
  const cpu = recommendCompute(fleet, { workload: 'cpu_build' })
  assert.equal(cpu.target_id, 'book')
  assert.equal(cpu.mode, 'relay')
  assert.equal(cpu.excluded.find(n => n.id === 'mini').reason, 'memory_reserve')
  assert.equal(recommendCompute(fleet, task).target_id, 'colab')
  assert.equal(recommendCompute(fleet, { workload: 'veo_video' }).target_id, 'flow')
  assert.equal(recommendCompute(fleet, { workload: 'cuda_12g' }).target_id, 'colab')
  assert.equal(recommendCompute(fleet, { workload: 'cloud_gpu_24g_plus' }).target_id, 'colab')
  const timed = device(false, {
    ram_total_gb: 40, ram_free_gb: 14, models: [{ name: 'm', state: 'idle_unload', size_gb: 8, unload_in_s: 27 }],
  })
  assert.equal(recommendCompute(snapshot([timed]), { workload: 'cpu_build' }).wait_s, 27)
  assert.throws(() => recommendCompute(fleet, { ...task, min_vram_gb: -1 }), RangeError)
  assert.throws(() => recommendCompute(fleet, { workload: '__proto__' }), RangeError)
})

test('topology deduplicates configured, self and Tailscale hosts, ignores mobile clients, honors native SSH alias', () => {
  const hosts = fleetTopology({
    hosts: [{ id: 'workstation', host_name: 'Peer', label: 'Tower' }, { id: 'book', local: true }],
    tailscale: { self: { host_name: 'local' }, peers: [
      { host_name: 'peer', os: 'windows', dns_name: 'desktop.example.org', online: true },
      { host_name: 'tablet', os: 'iOS', online: true },
    ] },
    platform: 'darwin', hostId: 'local', aliases: new Map([['desktop.example.org', 'win']]),
  })
  assert.equal(hosts.length, 2)
  assert.equal(hosts.filter(h => h.local).length, 1)
  assert.equal(hosts.find(h => h.id === 'workstation').ssh, 'win')
})

test('lazy single-flight probes expire at 30s and one rejected or hanging host does not block healthy nodes', async t => {
  const yunnaHome = await tempHome(t)
  await writeFile(path.join(yunnaHome, 'fleet.json'), JSON.stringify({ hosts: [
    { id: 'render', os: 'windows', ssh: 'win' }, { id: 'slow', os: 'macos' },
  ] }))
  let stamp = NOW, count = 0, aborted = 0
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let started = Promise.withResolvers()
  const status = createFleet({
    yunnaHome, homeDir: yunnaHome, platform: 'darwin', hostId: 'book', now: () => stamp,
    probeTailscale: async () => ({ running: true, peers: [] }), run: cli,
    probeHost: async (host, signal) => {
      count++
      if (host.id === 'slow') {
        signal.addEventListener('abort', () => { aborted++ })
        started.resolve()
        return new Promise(() => {})
      }
      if (host.id === 'render') throw new Error(fakeSecret)
      return { ...parseMacMetrics(sampleMac), inventory: [], inventory_complete: true }
    },
  })
  assert.equal(count, 0)
  const p = Promise.all([status(), status()])
  await started.promise
  assert.equal(count, 3)
  t.mock.timers.tick(5999)
  assert.equal(aborted, 0)
  t.mock.timers.tick(1)
  const [a, b] = await p
  assert.equal(a, b)
  assert.equal(aborted, 1)
  assert.equal(a.devices.find(d => d.id === 'slow').reason, 'ssh_timeout')
  assert.equal(a.devices.find(d => d.id === 'book').online, true)
  assert.ok(!JSON.stringify(a).includes(fakeSecret))
  stamp += 29999
  assert.equal(await status(), a)
  assert.equal(count, 3)
  stamp++
  started = Promise.withResolvers()
  const expired = status()
  await started.promise
  t.mock.timers.tick(6000)
  assert.notEqual(await expired, a)
  assert.equal(count, 6)
  assert.equal(aborted, 2)
})

test('the Mac model is looked up once per process and a role from settings is not remembered', async t => {
  const yunnaHome = await tempHome(t)
  let lookups = 0
  let stamp = NOW
  const status = createFleet({
    yunnaHome, homeDir: yunnaHome, platform: 'darwin', hostId: 'book', now: () => stamp,
    probeTailscale: async () => ({ peers: [] }),
    run: async (bin, args) => {
      if (!args.some(arg => arg.includes('memory_pressure'))) return cli(bin, args)
      if (args.at(-1) !== 'model') return sampleMac.replace('MacBook Pro\n', '')
      lookups++
      return sampleMac
    },
  })
  const role = async seconds => { stamp = NOW + seconds * 1000; return (await status()).devices[0].role }
  await writeFile(path.join(yunnaHome, 'fleet.json'), JSON.stringify({ hosts: [{ id: 'book', local: true, role: 'mac_mini' }] }))
  assert.equal(await role(0), 'mac_mini')
  await rm(path.join(yunnaHome, 'fleet.json'))
  for (const s of [1, 31, 61, 91]) assert.equal(await role(s), 'macbook')
  assert.equal(lookups, 1)
})

test('a later sample probes Colab sessions on the fast TTL while folder sizes, Flow and projects wait ten minutes or a refresh', async t => {
  const yunnaHome = await tempHome(t)
  await writeFile(path.join(yunnaHome, 'config.json'), JSON.stringify({ enabled_providers: { colab: true } }))
  let stamp = NOW, complete = false, ran = [], colabBusy = false
  const status = createFleet({
    yunnaHome, homeDir: yunnaHome, platform: 'darwin', hostId: 'book', now: () => stamp,
    probeTailscale: async () => ({ peers: [] }), probeAccess: async () => { ran.push('clouds'); return { cli: { colab: true } } },
    run: async (bin, args) => {
      if (bin === 'colab') {
        const verb = args.at(-1)
        ran.push('colab:' + verb)
        if (verb === 'usage') return colabBusy ? 'Current balance: 960.00 compute units\nUsage rate: 2.10/hr\nActive assignments: 1' : usage
        return colabBusy ? '[?] synth-t4 | Hardware: T4 | Shape: High-RAM | Variant: GPU' : noSessions
      }
      const load = args.some(arg => arg.includes('memory_pressure'))
      ran.push(load ? 'load' : 'sizes')
      return load ? sampleMac : `home\t/srv\nworktree\t2048\t/srv/Orbit-wt-a\t/srv/Orbit\n${complete ? '' : 'partial\n'}`
    },
  })
  const after = async (seconds, options) => {
    stamp += seconds * 1000
    ran = []
    const snap = await status(options)
    assert.equal(snap.devices[0].inventory.length, 1)
    assert.equal(snap.access.cli.colab, true)
    return { ran: [...new Set(ran)].sort().join(' '), pool: snap.pools[0] }
  }
  const first = await after(0)
  assert.equal(first.ran, 'clouds colab:sessions colab:usage load sizes')
  assert.equal(first.pool.balance_ccu, 965.4)
  complete = true
  assert.equal((await after(31)).ran, 'colab:sessions load sizes', 'incomplete folders and fast Colab sessions probe again')
  assert.equal((await after(31)).ran, 'colab:sessions load')
  colabBusy = true
  const busySnap = await after(31)
  assert.equal(busySnap.ran, 'colab:sessions colab:usage load')
  assert.equal(busySnap.pool.active_sessions, 1)
  assert.deepEqual(busySnap.pool.active_hardware, ['T4'])
  colabBusy = false
  const freedSnap = await after(31)
  assert.equal(freedSnap.ran, 'colab:sessions colab:usage load')
  assert.equal(freedSnap.pool.active_sessions, 0)
  assert.deepEqual(freedSnap.pool.active_hardware, [])
  assert.equal((await after(1, { refresh: true })).ran, 'clouds colab:sessions colab:usage load sizes')
  assert.equal((await after(599)).ran, 'colab:sessions load')
  assert.equal((await after(31)).ran, 'clouds colab:sessions load sizes')
})

test('chips, cores and mirrored folders reach the advice, and a login name stays on this machine', async t => {
  const yunnaHome = await tempHome(t)
  await writeFile(path.join(yunnaHome, 'fleet.json'), JSON.stringify({ hosts: [
    { id: 'laptop', local: true, role: 'macbook' }, { id: 'studio', os: 'macos', ssh: 'studio-box', role: 'mac_mini' }, { id: 'render', os: 'windows', ssh: 'worker@render' },
  ] }))
  const mac = (cores, free) => sampleMac.replace('::disks', `::chip\nApple M4 Max\n${cores}\n::disks`).replace('87%', free + '%')
  const probeFleet = createFleet({
    yunnaHome, homeDir: yunnaHome, platform: 'darwin', hostId: 'laptop', now: () => NOW, probeTailscale: async () => ({ peers: [] }),
    run: async (bin, args) => {
      if (bin === 'mutagen') {
        return JSON.stringify([session({ alpha: { protocol: 'local', path: yunnaHome + '/Projects', connected: true }, conflicts: [{ root: 'Orbit/assets' }] })])
      }
      const encoded = args.at(-1).split(' ').at(-1)
      if (args.includes('worker@render')) return JSON.stringify(Buffer.from(encoded, 'base64').toString('utf16le').includes('Win32_OperatingSystem') ? { ...winData, cores: 12 } : { home: 'C:/w', items: [] })
      if (!args.some(arg => arg.includes('memory_pressure'))) return 'home\t/srv\n'
      return bin === 'ssh' ? mac('16\n18', 85) : mac('18\n20', 42)
    },
  })
  const { devices } = await probeFleet()
  assert.deepEqual(devices.map(d => [d.id, d.chip, d.cpu_cores, d.gpu_cores, d.ssh, d.mirrors.length]),
    [['laptop', 'Apple M4 Max', 18, 20, null, 0], ['studio', 'Apple M4 Max', 16, 18, 'studio-box', 1], ['render', null, 12, null, null, 0]])
  const { structuredContent: advice } = await callRecallTool('yunna_recommend_compute', { workload: 'cpu_build', project_id: 'Orbit' }, { probeFleet })
  assert.deepEqual([advice.target_id, advice.candidates[0].sync], ['studio', 'conflict'])
  assert.deepEqual(advice.dispatch_plan.host.differs_from_local, ['assets'])
  assert.ok(!JSON.stringify([devices, advice]).includes('worker@'))
})

test('a concurrent postflight always runs a fresh check and cannot reuse a pending preflight', async t => {
  const yunnaHome = await tempHome(t)
  await writeFile(path.join(yunnaHome, 'config.json'), JSON.stringify({ enabled_providers: { colab: true, flow: true } }))
  let flowChecks = 0
  const preflight = Promise.withResolvers()
  const status = createFleet({
    yunnaHome, homeDir: yunnaHome, platform: 'linux', probeTailscale: async () => ({ peers: [] }),
    run: async (bin, args) => {
      if (bin !== 'gflow') return cli(bin, args)
      preflight.resolve()
      return 'Credits: ' + (1000 - ++flowChecks)
    },
  })
  const first = status()
  await preflight.promise
  const [before, after] = await Promise.all([first, status({ postflight: 'flow' })])
  assert.equal(before.pools[1].balance_credits, 999)
  assert.equal(after.pools[1].balance_credits, 998)
  assert.equal(after.pools[1].postflight_confirmed, true)
  assert.equal(flowChecks, 2)
})

test('per-host and global cleanup prompts include exact redacted inventory, confirmation and non-destructive boundaries', () => {
  const one = device(false, { inventory: [{ kind: 'worktree', repo: '~/repo', path: '~/topic', bytes: 2 ** 30 }] })
  const two = device(true, { inventory: [{ kind: 'bake', path: 'D:/test/' + fakeSecret, bytes: 2048 }] })
  const summary = fleetForBoard(snapshot([one, two]), task)
  assert.equal(summary.reclaim_bytes, 2 ** 30 + 2048)
  assert.equal(cleanupPrompt([], NOW), null)
  assert.ok(!JSON.stringify(summary).includes(fakeSecret))
  assert.ok(!summary.devices[0].cleanup_prompt.includes('D:/test/'))
  for (const term of ['book', 'render', '~/repo', '~/topic', 'D:/test/', '2048', '[REDACTED_SECRET]',
    'lsof', '活会话', 'merge-base', '--ignored', '未提交', '确认表', '等用户逐项明确确认', '严禁 --force', '严禁删分支', '.blend', '.glb']) {
    assert.ok(summary.cleanup_prompt.includes(term), term)
  }
})

test('read-only MCP tools share routing, pass explicit postflight, redact both outputs and work without a DB', async () => {
  const reqs = []
  const probeFleet = async request => {
    reqs.push(request)
    return snapshot([device(true, { label: fakeSecret }, [progress])])
  }
  const status = 'yunna_get_fleet_status'
  const select = 'yunna_recommend_compute'
  for (const name of [status, select]) assert.equal(RECALL_TOOLS.find(t => t.name === name).annotations.readOnlyHint, true)
  const response = await callRecallTool(status, { postflight: 'flow' }, { probeFleet })
  assert.deepEqual(reqs[0], { refresh: false, postflight: 'flow' })
  assert.ok(!JSON.stringify(response).includes(fakeSecret))
  assert.match(response.content[0].text, /REDACTED_SECRET/)
  const recommendation = await callRecallTool(select, task, { probeFleet })
  assert.equal(recommendation.structuredContent.wait_s, 45)
  assert.equal((await callRecallTool(select, {}, { probeFleet })).isError, true)
  assert.equal(reqs.length, 2)
})

test('HTTP and OTLP integration: real SQLite session and progress, validated GET only, no probing during board queries', async t => {
  const yunnaHome = await tempHome(t)
  let hits = 0
  const stack = await startYunnaStack({
    hostId: 'render', yunnaHome, homeDir: yunnaHome, port: 0, watch: false,
    probes: {
      networkPricing: false, allowSystemHostProbe: false, now: () => NOW,
      probeFleet: async ({ refresh }) => {
        hits++
        assert.equal(refresh, true)
        const activity = readFleetActivity(stack.hostDb.db, NOW)
        const win = projectDevice({ ...device(true), label: fakeSecret }, activity, NOW)
        return snapshot([win])
      },
    },
  })
  t.after(() => stack.close())
  const url = stack.endpoint.url
  await fetch(url + API_PATHS.boardSummary)
  assert.equal(hits, 0)
  const input = await fetch(url + API_PATHS.otlpTraces, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{
      name: 'fleet.progress', traceId: '1'.repeat(32), spanId: '2'.repeat(16), startTimeUnixNano: String(BigInt(NOW) * 1000000n),
      attributes: [
        { key: 'workload', value: { stringValue: 'blender_3d' } },
        { key: 'yunna.summary', value: { stringValue: fakeSecret } },
        { key: 'pid', value: { intValue: '1024' } },
        { key: 'progress', value: { doubleValue: 0.8 } },
        { key: 'yunna.project_id', value: { stringValue: 'scenes' } },
        { key: 'yunna.session_id', value: { stringValue: 'a' } },
      ],
    }] }] }] }),
  })
  assert.equal(input.status, 200)
  const board = await (await fetch(url + API_PATHS.boardSummary)).json()
  assert.equal(board.totals.active_sessions, 1)
  assert.equal(board.topics[0].first_event_ms, NOW)
  assert.equal(board.topics[0].slices[0].last_event_ms, NOW)
  assert.equal(hits, 0)
  const delta = stack.yunnaServer.syncEngine.pullDelta()
  assert.ok(!JSON.stringify(delta).includes(fakeSecret))
  assert.match(delta.events[0].summary_text, /REDACTED_SECRET/)
  assert.equal(stack.hostDb.db.prepare('SELECT summary_text FROM trace_events LIMIT 1').get().summary_text, fakeSecret)
  const result = await fetch(url + API_PATHS.fleet + '?refresh=true')
  const data = assertRouteResponse('fleet.status', await result.json())
  assert.equal(data.devices[0].sessions[0].project_id, 'scenes')
  assert.equal(data.devices[0].sessions[0].last_ms, board.topics[0].last_event_ms)
  assert.equal(data.recommendation.wait_s, 45)
  assert.ok(!JSON.stringify(data).includes(fakeSecret))
  assert.equal((await fetch(url + API_PATHS.fleet + '?workload=invalid')).status, 400)
  assert.notEqual((await fetch(url + API_PATHS.fleet, { method: 'POST' })).status, 200)
  assert.equal(hits, 1)
})

test('gflow probe timeout allows Playwright credits lookup without overriding explicit short test timeouts', async t => {
  assert.equal(commandTimeoutMs('gflow'), FLOW_PROBE_TIMEOUT_MS)
  assert.equal(commandTimeoutMs('ssh'), 2 * PROBE_TIMEOUT_MS)
  assert.equal(commandTimeoutMs('colab'), PROBE_TIMEOUT_MS)
  assert.ok(FLOW_PROBE_TIMEOUT_MS >= 15_000)

  const yunnaHome = await tempHome(t)
  const res = await readCloudQuota({
    yunnaHome, now: NOW, refresh: true, only: 'flow', timeout: 25,
    run: async (_file, _args, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }),
  })
  assert.equal(res.pools[0].online, false)
  assert.equal(res.pools[0].reason, 'probe_timeout')
})

test('invalid bindings never overwrite ledger balances and in-flight safe_watermark edits are preserved', async t => {
  const yunnaHome = await tempHome(t)
  const file = path.join(yunnaHome, 'cloud-quota-ledger.json')
  const seeded = {
    colab: {
      binding: { auth: 'invalid_mode' },
      safe_watermark: 50,
      balance_ccu: 482,
      active_sessions: 0,
      burn_rate_ccu_per_hour: 0,
      invalidated: false,
      last_checked_at: ISO,
      checked_binding: 'valid-key',
    },
  }
  await writeFile(file, JSON.stringify(seeded, null, 2))
  const invalidRes = await readCloudQuota({ yunnaHome, now: NOW, refresh: true, only: 'colab', run: cli })
  assert.equal(invalidRes.pools[0].online, false)
  assert.equal(invalidRes.pools[0].reason, 'invalid_binding')
  const afterInvalid = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(afterInvalid.colab.balance_ccu, 482)
  assert.equal(afterInvalid.colab.invalidated, false)
  assert.equal(afterInvalid.colab.checked_binding, 'valid-key')

  await writeFile(file, JSON.stringify({
    colab: { binding: { auth: 'oauth2' }, safe_watermark: 50, invalidated: true },
  }, null, 2))
  const wmRes = await readCloudQuota({
    yunnaHome, now: NOW, refresh: true, only: 'colab',
    run: async (_bin, args) => {
      if (args.at(-1) === 'usage') {
        const cur = JSON.parse(await readFile(file, 'utf8'))
        cur.colab.safe_watermark = 600
        await writeFile(file, JSON.stringify(cur, null, 2))
        return 'Current balance: 482.00 compute units\nUsage rate: 0.00/hr\nActive assignments: 0'
      }
      return noSessions
    },
  })
  assert.equal(wmRes.pools[0].online, true)
  assert.equal(wmRes.pools[0].balance_ccu, 482)
  assert.equal(wmRes.pools[0].safe_watermark, 600)
  assert.equal(wmRes.pools[0].skip_preflight, false)
  const afterWm = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(afterWm.colab.safe_watermark, 600)
  assert.equal(afterWm.colab.balance_ccu, 482)
})

test('concurrent independent processes writing different providers never drop each other updates', async t => {
  const exec = promisify(execFile)
  const yunnaHome = await tempHome(t)
  const file = path.join(yunnaHome, 'cloud-quota-ledger.json')
  const quotaUrl = new URL('../server/collectors/cloud-quota.mjs', import.meta.url).href
  const worker = `
    import { readCloudQuota } from ${JSON.stringify(quotaUrl)};
    const [home, only, val, nowStr] = process.argv.slice(1);
    const run = async (_bin, args) => only === 'flow'
      ? 'Credits: ' + val
      : args.at(-1) === 'usage'
        ? 'Current balance: ' + val + ' compute units\\nUsage rate: 0.00/hr\\nActive assignments: 0'
        : '[colab] No active sessions found on server.';
    const res = await readCloudQuota({ yunnaHome: home, now: Number(nowStr), refresh: true, only, run });
    if (res.cache_error || !res.pools[0].online) process.exit(2);
  `
  for (let round = 1; round <= 10; round++) {
    const colabVal = 500 + round
    const flowVal = 8000 + round
    const ts = String(NOW + round * 1000)
    await Promise.all([
      exec(process.execPath, ['--input-type=module', '-e', worker, yunnaHome, 'colab', String(colabVal), ts]),
      exec(process.execPath, ['--input-type=module', '-e', worker, yunnaHome, 'flow', String(flowVal), ts]),
    ])
    const saved = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(saved.colab?.balance_ccu, colabVal, `round ${round} dropped colab update`)
    assert.equal(saved.flow?.balance_credits, flowVal, `round ${round} dropped flow update`)
  }
})

test('Colab partial-success state machine preserves busy evidence across timeouts, stderr auth failures and stale concurrent writes', async t => {
  const yunnaHome = await tempHome(t)
  const file = path.join(yunnaHome, 'cloud-quota-ledger.json')
  const t4Line = '[?] synth-t4-01 | Hardware: T4 | Shape: High-RAM | Variant: GPU'
  // Seed idle ledger within 24h.
  await readCloudQuota({ yunnaHome, now: NOW, only: 'colab', run: cli })

  // 1) Light probe sees T4, follow-up usage times out: busy state & T4 hardware must be persisted and returned.
  const partialBusy = await readCloudQuota({
    yunnaHome, now: NOW + 60_000, only: 'colab', timeout: 30,
    run: async (_bin, args, signal) => {
      if (args.at(-1) === 'sessions') return t4Line
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
  })
  assert.equal(partialBusy.pools[0].online, false)
  assert.equal(partialBusy.pools[0].source, 'unverified')
  assert.equal(partialBusy.pools[0].reason, 'probe_timeout')
  assert.equal(partialBusy.pools[0].active_sessions, 1)
  assert.equal(partialBusy.pools[0].burn_rate_ccu_per_hour, null)
  assert.deepEqual(partialBusy.pools[0].active_hardware, ['T4'])
  const diskAfterPartial = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(diskAfterPartial.colab.active_sessions, 1)
  assert.deepEqual(diskAfterPartial.colab.active_hardware, ['T4'])
  assert.equal(diskAfterPartial.colab.invalidated, true)
  // Recommendation must exclude as cloud_busy even when online=false.
  const busyAdvice = recommendCompute({ observed_ms: NOW + 60_000, devices: [], pools: partialBusy.pools, services: [] }, { workload: 'cuda_12g' })
  assert.deepEqual(busyAdvice.excluded, [{ id: 'colab', reason: 'cloud_busy' }])

  // 2) Full probe with sessions failure + usage=0 must never synthesize idle.
  const sessFailed = await readCloudQuota({
    yunnaHome, now: NOW + 120_000, only: 'colab',
    run: async (_bin, args) => {
      if (args.at(-1) === 'usage') return usage
      throw new Error('sessions_broken')
    },
  })
  assert.equal(sessFailed.pools[0].online, false)
  assert.equal(sessFailed.pools[0].source, 'unverified')
  assert.equal(sessFailed.pools[0].active_sessions, null)
  // Double-null online pool must never be recommended.
  const nullAdvice = recommendCompute({
    observed_ms: NOW + 120_000, devices: [],
    pools: [{ id: 'colab', online: true, balance_ccu: 500, safe_watermark: 50, active_sessions: null, burn_rate_ccu_per_hour: null }],
    services: [],
  }, { workload: 'cuda_12g' })
  assert.deepEqual(nullAdvice.excluded, [{ id: 'colab', reason: 'quota_unverified' }])

  // 3) Full probe returning clean zero clears active_hardware on disk and in response.
  const cleared = await readCloudQuota({ yunnaHome, now: NOW + 180_000, only: 'colab', run: cli })
  assert.equal(cleared.pools[0].online, true)
  assert.equal(cleared.pools[0].source, 'cli')
  assert.equal(cleared.pools[0].active_sessions, 0)
  assert.deepEqual(cleared.pools[0].active_hardware, [])
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).colab.active_hardware, [])

  // 4) Suspicious empty sessions (stderr auth error) + usage failure must stay unverified, never ready.
  const authFail = await readCloudQuota({
    yunnaHome, now: NOW + 240_000, only: 'colab',
    run: async (_bin, args) => {
      if (args.at(-1) === 'sessions') return { stdout: noSessions, stderr: 'Error: authentication expired' }
      throw new Error('auth_failed')
    },
  })
  assert.equal(authFail.pools[0].online, false)
  assert.equal(authFail.pools[0].source, 'unverified')

  // 5) Concurrent stale idle probe must not overwrite newer busy commit or return idle on strict refresh.
  await readCloudQuota({ yunnaHome, now: NOW + 300_000, only: 'colab', refresh: true, run: cli })
  const gate = Promise.withResolvers()
  const probeA = readCloudQuota({
    yunnaHome, now: NOW + 300_000, only: 'colab', refresh: true,
    run: async (_bin, args) => {
      await gate.promise
      return cli('colab', args)
    },
  })
  const probeB = await readCloudQuota({
    yunnaHome, now: NOW + 300_000, only: 'colab', refresh: true,
    run: async (_bin, args) => args.at(-1) === 'sessions' ? t4Line : 'Current balance: 960.00 compute units\nUsage rate: 2.10/hr\nActive assignments: 1',
  })
  assert.equal(probeB.pools[0].active_sessions, 1)
  gate.resolve()
  const resA = await probeA
  assert.equal(resA.cache_error, 'stale_observation')
  assert.equal(resA.pools[0].online, false)
  assert.equal(resA.pools[0].active_sessions, 1)
  assert.equal(resA.pools[0].postflight_confirmed, false)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).colab.active_sessions, 1)
})

test('postflight_confirmed never leaks to shared cache or subsequent ordinary fleet reads', async t => {
  const yunnaHome = await tempHome(t)
  await writeFile(path.join(yunnaHome, 'config.json'), JSON.stringify({ enabled_providers: { colab: true, flow: true } }))
  let stamp = NOW
  const status = createFleet({
    yunnaHome, homeDir: yunnaHome, platform: 'linux', now: () => stamp,
    probeTailscale: async () => ({ peers: [] }), run: cli,
  })
  const post = await status({ postflight: 'flow' })
  assert.equal(post.pools[1].postflight_confirmed, true)
  const cachedRead = await status()
  assert.equal(cachedRead.pools[1].postflight_confirmed, false)
  stamp += 31_000
  const nextRead = await status()
  assert.equal(nextRead.pools[1].postflight_confirmed, false)
})
