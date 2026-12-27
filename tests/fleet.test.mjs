import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parseColab, parseFlow, readCloudQuota } from '../server/collectors/cloud-quota.mjs'
import { boundedProbe, parseMacMetrics, parseWindowsMetrics, probeDevice } from '../server/collectors/fleet-probe.mjs'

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

test('Windows uses native SSH port 22 and encoded PowerShell, merges GPU processes by pid, preserves WDDM unknowns', async () => {
  const calls = []
  const result = await boundedProbe(signal => probeDevice({ os: 'windows', ssh: 'render' }, signal, async (bin, args) => {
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
    return JSON.stringify({ home: 'C:/account', items: [{ kind: 'video', path: 'C:/account/test', bytes: 2048 }] })
  }))
  assert.ok(calls.some(s => s.includes('LockApp') && s.includes('nvidia-smi')))
  assert.equal(result.locked, true)
  assert.equal(result.ram_free_gb, 15)
  assert.deepEqual(result.disks.map(d => d.mount), ['C:', 'D:', 'E:'])
  assert.equal(result.gpu.total_gb, 12)
  assert.equal(result.gpu.utilization_pct, 83)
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

test('cloud CLI parsing omits accounts, accepts active assignments and never infers zero from broken output', () => {
  assert.deepEqual(parseFlow(flowBalance), { balance_credits: 9420 })
  assert.deepEqual(parseColab(usage, noSessions), { balance_ccu: 965.4, burn_rate_ccu_per_hour: 0, active_sessions: 0 })
  assert.equal(parseColab(usage, '[x] endpoint | Hardware: L4 | Shape: default | Variant: GPU').active_sessions, 1)
  assert.equal(parseColab(usage.replace('assignments: 0', 'assignments: 2'), noSessions).active_sessions, 2)
  assert.throws(() => parseColab(usage, 'no connection'))
  assert.throws(() => parseFlow('Sign in again'))
})

test('idle cloud ledger skips only safe preflights, always checks postflight, invalidates failures and observes Flow resets', async t => {
  const yunnaHome = await tempHome(t)
  const file = path.join(yunnaHome, 'cloud-quota-ledger.json')
  const calls = []
  const read = (options = {}) => readCloudQuota({ yunnaHome, now: NOW, run: async (bin, args) => {
    calls.push([bin, ...args].join(' '))
    return cli(bin, args)
  }, ...options })
  const first = await read()
  assert.equal(first.pools[0].source, 'cli')
  assert.equal(first.pools[1].balance_credits, 9420)
  assert.deepEqual(calls.splice(0), ['colab usage', 'colab sessions', 'gflow credits user'])
  assert.ok((await read()).pools.every(p => p.source === 'ledger' && p.skip_preflight && p.postflight_required))
  assert.deepEqual(calls, [])
  await read({ postflight: 'flow' })
  assert.deepEqual(calls.splice(0), ['gflow credits user'])
  const post = await read({ postflight: 'colab', run: async (bin, args) =>
    args[0] === 'usage' ? usage.replace('0.00/hr', '2.10/hr') : cli(bin, args) })
  assert.equal(post.pools[0].postflight_confirmed, false)
  await read()
  assert.deepEqual(calls.splice(0), ['colab usage', 'colab sessions'])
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
  assert.deepEqual(calls.splice(0), ['gflow credits user'])
  const failed = await read({ postflight: 'flow', run: async () => { throw new Error(fakeSecret) } })
  assert.equal(failed.pools[1].online, false)
  assert.ok(!JSON.stringify(failed).includes(fakeSecret))
  await read()
  assert.deepEqual(calls, ['gflow credits user'])
})
