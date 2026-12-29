import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { runCommand } from '../server/collectors/fleet-probe.mjs'
import { parseMacStorage, parseRemoteArchives, parseWarmVolume, probeStorage } from '../server/collectors/storage-probe.mjs'
import { API_PATHS, assertRouteResponse, matchApiRoute, storageSelection } from '../server/contracts/api-contract.mjs'
import { openHostDb } from '../server/core-db/host-db.mjs'
import { createStorageAudit } from '../server/fleet.mjs'
import { startYunnaStack } from '../server/index.mjs'
import { archivePolicy } from '../server/lib/archive.mjs'
import { projectStorage, readStorageActivity, storagePrompt } from '../server/projections/storage-audit.mjs'

const now = Date.UTC(2026, 0, 30)
const day = 86_400_000
const gb = 1024 ** 3
const host = { id: 'book', local: true, os: 'macos' }
const target = { host: 'vault', path: '/Volumes/<volume>/Warm Archive', require_mount: false }
const warm = { ...target, status: 'ready', mounted: true, require_mount: true, total_bytes: 100 * gb, free_bytes: 30 * gb }
const policy = archivePolicy({ archive_allowlist: ['Lumen'], archive_blocklist: ['private'] })
const archives = [{ project_id: 'Lumen', root: '~/Projects/Lumen', bytes: 3 * gb, file_count: 3, skipped: 2,
  files: [{ path: 'model.png', bytes: 2 * gb, modified_ms: now - 9 * day }] }]
const mirror = { from: '~/Projects', to: '/sample/Projects', ssh: 'vault', rules: ['/*', '!/Orbit/'], conflicts: [] }
const project = (name, overrides = {}) => ({
  project_id: name, path: '~/Projects/' + name, zone: 'hot', bytes: 12 * gb,
  builds: [{ path: '~/Projects/' + name + '/node_modules', bytes: 4 * gb }], last_commit_ms: now - 33 * day,
  git_dirty: false, git_unpushed: false, ...overrides,
})
const probe = (over = {}) => ({
  home: '/sample', complete: true, warnings: [], snapshots: 2, mirrors: [mirror],
  volume: { total_bytes: 500 * gb, free_bytes: 100 * gb, used_bytes: 400 * gb },
  items: [
    { kind: 'dev', path: '~/Library/Caches', bytes: 10 * gb },
    { kind: 'dev', path: '~/Library/Caches/Homebrew', bytes: gb },
    { kind: 'dev', path: '~/.codex/generated_images', bytes: 7 * gb },
    { kind: 'personal', path: '~/Movies', bytes: 6 * gb },
  ],
  projects: [project('Orbit'), project('Delta')], warm, archives,
  inventory: [{ kind: 'worktree', path: '~/Projects/Old-wt-build', repo: '~/Projects/Old', bytes: 3 * gb },
    { kind: 'video', path: '/tmp/ffmpeg-test', repo: null, bytes: gb }],
  ...over,
})
const snapshot = (data = probe(), sessions = [], source = host) => projectStorage({ host: source, now, data, sessions, policy, remote: 'drive' })
const prompt = (audit, ids) => storagePrompt(audit, ids, { archives, policy, remote: 'drive' })
const sandbox = async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'yunna-storage-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('macOS measures APFS container usage, limits personal data to parent totals and marks denied or incomplete rows', () => {
  const rows = [
    'home\t/sample', 'volume\t/dev/diskA  100000000 112  30000000 1% /System/Volumes/Data', 'snapshots\t3',
    'size\t300000\t/Applications', 'size\t102400\t.cache', 'size\t102399\t.npm',
    'size\t200000\tDownloads', 'size\t150000\tDownloads/payroll-secret.pdf',
    'build\t300\t/sample/LocalProjects/Orbit\tpackages/web/.next',
    'project\t700\t/sample/LocalProjects/Orbit', 'git\t/sample/LocalProjects/Orbit\t1234\t1\t0', 'done',
  ].join('\n')
  const data = parseMacStorage(rows)
  assert.equal(data.complete, true)
  assert.equal(data.snapshots, 3)
  assert.equal(data.volume.used_bytes, 70000000 * 1024)
  assert.deepEqual(data.items.map(i => i.path), ['/Applications', '~/.cache', '~/Downloads'])
  assert.doesNotMatch(JSON.stringify(data), /payroll-secret/)
  assert.deepEqual(data.projects[0], {
    path: '~/LocalProjects/Orbit', zone: 'local', project_id: 'Orbit', git_dirty: true, git_unpushed: false, last_commit_ms: 1234000,
    bytes: 700 * 1024, builds: [{ path: '~/LocalProjects/Orbit/packages/web/.next', bytes: 300 * 1024 }],
  })
  for (const line of ['partial', 'du: Documents: Operation not permitted', 'Permission denied', 'size\t?\tMovies']) {
    const partial = parseMacStorage(rows + '\n' + line)
    assert.equal(partial.complete, false)
    assert.equal(partial.projects.length, 1)
  }
  const privateRow = rows + '\nproject\t100\t/sample/Documents/passport\ngit\t/sample/Documents/passport\t123\t0\t0'
  assert.doesNotMatch(JSON.stringify(parseMacStorage(privateRow)), /passport/)
  assert.equal(parseMacStorage(rows.replace('done', '')).complete, false)
  assert.equal(parseMacStorage(rows.replace('snapshots\t3', '')).snapshots, null)
  assert.equal(parseMacStorage(rows.replace('snapshots\t3', 'snapshots\t0')).snapshots, 0)
})

test('additional volumes stay in the project list and out of the home volume bar, even with APFS shared blocks', () => {
  const data = parseMacStorage(['home\t/sample', 'device\t1', 'volume\t/dev/disk 1000 100 900 10% /', 'snapshots\t0',
    'size\t600\tMovies\t2', 'size\t70\tDownloads\t1', 'project\t600\t/other/Lab',
    'git\t/other/Lab\t1234\t0\t0\t2', 'done'].join('\n'))
  const audit = snapshot(probe(data))
  assert.equal(audit.projects[0].other_volume, true)
  assert.deepEqual(audit.categories, [{ kind: 'personal', bytes: 70 * 1024 }, { kind: 'other', bytes: 30 * 1024 }])
  assert.equal(audit.largest.length, 1)
  const shared = snapshot(probe({ ...data, items: [{ kind: 'apps', path: '/Applications', bytes: 400 * 1024 }] }))
  assert.equal(shared.complete, false)
  assert.ok(shared.warnings.includes('shared_space'))
  assert.ok(!shared.categories.some(c => c.kind === 'other'))
})

test('warm mount rejects an internal empty fallback, a different mount, invalid stats, and missing directories', () => {
  const mounted = 'volume\t/dev/diskX 1000 500 500 50% /Volumes/<volume>\ndevices\t4\t1\t2\t3\ninternal\tfalse\ndone'
  const external = parseWarmVolume(target, mounted)
  assert.equal(external.require_mount, true)
  assert.equal(external.status, 'ready')
  assert.equal(external.free_bytes, 500 * 1024)
  for (const raw of [mounted.replace('diskX', 'diskA').replace('4\t1', '3\t1'), mounted.replace('false', 'true'),
    mounted.replace('/Volumes/<volume>', '/'), mounted.replace('<volume>', '<other>'), mounted.replace('devices', 'unknown')]) {
    assert.equal(parseWarmVolume(target, raw).status, 'not_mounted')
  }
  assert.equal(parseWarmVolume(target, 'missing').status, 'missing')
  assert.equal(parseWarmVolume(target, '').status, 'unavailable')
  const internal = { host: 'vault', path: '/data/store' }
  const same = mounted.replace('/Volumes/<volume>', '/data').replace('4\t1', '2\t1')
  assert.equal(parseWarmVolume(internal, same).status, 'ready')
  assert.equal(parseWarmVolume({ ...internal, require_mount: true }, same).status, 'not_mounted')
})

test('project activity joins SQLite, Git and Mutagen rules, including the 14 day and 30 minute boundaries', t => {
  const db = openHostDb({ dbPath: ':memory:', hostId: host.id })
  t.after(() => db.close())
  const events = [
    ['Orbit', 14 * day], ['Delta', 14 * day - 1], ['Busy', 30 * 60_000], ['Idle', 30 * 60_000 + 1],
  ].map(([project_id, age]) => ({
    session_id: 's-' + project_id, project_id, origin_host: host.id, source_kind: 'cli', source_app: 'pi_cli',
    kind: 'turn.user', ts_ms: now - age, summary_text: 'demo',
  }))
  db.appendEventsBatch([...events, { session_id: 'cwd-only', origin_host: host.id, source_kind: 'cli', source_app: 'pi_cli',
    kind: 'turn.user', ts_ms: now - 200, attrs: { cwd: '~/LocalProjects/LocalOnly' } }])
  db.db.exec('PRAGMA query_only=ON')
  const projects = [...events.map(e => project(e.project_id)), project('Dirty', { git_dirty: true }),
    project('Local', { git_unpushed: true }), project('Unknown', { git_dirty: null }),
    project('New', { last_commit_ms: now - 2 * day }), project('Missing', { last_commit_ms: null }),
    project('LocalOnly', { path: '~/LocalProjects/LocalOnly', zone: 'local', builds: [] })]
  const audit = snapshot(probe({ projects }), readStorageActivity(db.db))
  const get = name => audit.projects.find(p => p.project_id === name)
  assert.equal(get('Orbit').idle_days, 14)
  assert.equal(get('Delta').idle_days, 13)
  assert.equal(get('New').idle_days, 2)
  assert.equal(get('Missing').idle_days, null)
  assert.equal(get('Orbit').in_mutagen, true)
  assert.equal(get('Delta').in_mutagen, false)
  assert.equal(get('Idle').active_session, false)
  assert.equal(get('LocalOnly').active_session, true)
  for (const [name, cause] of [['Dirty','git_dirty'], ['Local','git_unpushed'], ['Busy','active_session'], ['Unknown','git_unknown']]) {
    assert.equal(get(name).blocked, true)
    assert.ok(get(name).reasons.includes(cause))
    assert.equal(prompt(audit, [get(name).id]).error, 'project_blocked')
  }
  const deps = audit.cleanup.filter(i => i.kind === 'build')
  assert.ok(deps.some(i => i.path.includes('/Orbit/')))
  assert.ok(deps.every(i => i.risk === 'rebuildable_deps' && !/Delta|Busy|Idle|New|Missing/.test(i.path)))
  assert.ok(!audit.cleanup.some(i => i.path.includes('generated_images') || i.path.endsWith('/Caches')))
  assert.equal(audit.categories.find(c => c.kind === 'dev').bytes, 17 * gb)
  assert.equal(audit.categories.reduce((sum, c) => sum + c.bytes, 0), audit.volume.used_bytes)
  assert.equal(get('Orbit').build_ratio, 1 / 3)
  assert.equal(snapshot(probe({ mirrors: null })).projects[0].in_mutagen, null)
  const conflict = snapshot(probe({ mirrors: [{ ...mirror, conflicts: ['Orbit/file'] }] }), [], { id: 'vault', ssh: 'vault' })
  assert.ok(conflict.projects.find(p => p.project_id === 'Orbit').reasons.includes('mutagen_conflict'))
  assertRouteResponse('fleet.storageAudit', audit)
})

test('the 15% reserve is enforced for combined transfers, including forged, overlapping and duplicate selections', () => {
  const audit = snapshot()
  const ids = audit.projects.map(p => p.id)
  assert.ok(audit.projects.every(p => !p.blocked))
  assert.equal(storageSelection(audit, ids).issue, 'insufficient_space')
  assert.equal(prompt(audit, ids).error, 'insufficient_space')
  for (const bad of [[], null, [ids[0], ids[0]], ['~/Projects/Orbit'], ['c9999'], [{}]]) {
    assert.equal(prompt(audit, bad).error, 'invalid_selection')
  }
  const same = snapshot(probe({ warm: { ...warm, host: host.id, path: '/sample/Projects' } }))
  assert.ok(same.projects.every(p => p.reasons.includes('same_path')))
  const enough = snapshot(probe({ warm: { ...warm, free_bytes: 31 * gb } }))
  assert.equal(prompt(enough, ids).transfer_bytes, 16 * gb)
  const deps = enough.cleanup.find(c => c.path.startsWith(enough.projects[0].path + '/'))
  assert.equal(prompt(enough, [deps.id, ids[0]]).error, 'overlap')
  for (const target of [null, { ...warm, status: 'not_mounted' }, { ...warm, free_bytes: 22 * gb }]) {
    assert.ok(snapshot(probe({ warm: target })).projects.every(p => p.blocked))
  }
})

test('three-bucket prompt passes only reviewed JSON rows, reuses positive Drive policy and keeps cold originals', () => {
  const fakeKey = ['sk', 'demo00000000000000000000000'].join('-')
  const data = probe()
  data.inventory[0].path += ' "quoted" $(false) dev@example.org ' + fakeKey
  const audit = snapshot(data)
  const cleanup = audit.cleanup.find(row => row.kind === 'worktree')
  const result = prompt(audit, [cleanup.id, audit.projects[0].id, audit.cold[0].id])
  assertRouteResponse('fleet.storagePrompt', result)
  assert.equal(result.reclaim_bytes, 15 * gb)
  assert.equal(result.transfer_bytes, 8 * gb)
  assert.equal(result.archive_bytes, 2 * gb)
  for (const term of ['rsync', 'shasum', 'Mutagen', '15%', 'node_modules', '.venv', '.next', 'target', '逐项明确确认',
    '仅在用户明确点头后', 'gws', 'rclone copyto --immutable', '/Project-Archive/Lumen/model.png', '保留原件']) {
    assert.ok(result.prompt.includes(term), term)
  }
  assert.doesNotMatch(result.prompt, /@example|ffmpeg-test|demo0000/)
  const parsed = result.prompt.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
  assert.ok(parsed.some(row => row.path?.includes('"quoted" $(false) [REDACTED_EMAIL] [REDACTED_SECRET]')))
  assert.equal(snapshot(probe({ archives: [{ ...archives[0], root: '~/Projects/Denied' }] })).cold.length, 0)
  assert.equal(prompt(audit, [audit.cold[0].id]).reclaim_bytes, 0)
})

test('remote manifests drop private records, links and credentials, and refuse incomplete listings', () => {
  const root = '~/Projects/Lumen'
  const lines = ['root\t' + root, ...['docs/a.md', 'résumé.key', '../bad', 'private/video', 'payroll.pdf', '.env', '.git/config']
    .map(p => '1\t100\t90.5\t./' + p), '2\t10\t100\t./linked', 'done'].join('\n')
  const [entry] = parseRemoteArchives(lines, [root], policy)
  assert.deepEqual(entry.files, [{ path: 'docs/a.md', bytes: 100, modified_ms: 90500 }])
  assert.equal(entry.skipped, 7)
  assert.throws(() => parseRemoteArchives(lines + '\npartial', [root], policy), /incomplete/)
  assert.throws(() => parseRemoteArchives(lines, [], policy), /invalid_root/)
})

test('HTTP caches per device, coalesces concurrent scans and rejects stale IDs or a changed archive policy', async t => {
  const dir = await sandbox(t)
  const config = path.join(dir, 'providers.json')
  await writeFile(path.join(dir, 'config.json'), JSON.stringify({ enabled_providers: { drive: true } }))
  await writeFile(config, JSON.stringify({ archive_allowlist: ['Lumen'], warm_archive: target }))
  await writeFile(path.join(dir, 'fleet.json'), JSON.stringify({ hosts: [host,
    { id: 'vault', os: 'macos', ssh: 'vault' }, { id: 'tower', os: 'windows' }] }))
  let scans = 0, ms = now
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  const app = await startYunnaStack({
    homeDir: dir, yunnaHome: dir, hostId: 'book', port: 0, watch: false,
    probes: {
      networkPricing: false, allowSystemHostProbe: false, now: () => ms,
      probeTailscale: async () => ({ peers: [{ host_name: 'other', os: 'linux' }] }),
      probeFleet: async () => ({ observed_ms: now, devices: [], pools: [], inventory_complete: true, reclaim_bytes: 0 }),
      probeStorage: async ({ host }) => {
        scans++
        started.resolve()
        await gate.promise
        return probe({ snapshots: host.local ? 2 : 0 })
      },
    },
  })
  try {
    const { url } = app.endpoint
    const endpoint = url + API_PATHS.storageAudit
    const get = async (name, scan = false) => {
      const res = await fetch(endpoint + '?host=' + name + (scan ? '&refresh=1' : ''))
      assert.equal(res.status, 200)
      return assertRouteResponse('fleet.storageAudit', await res.json())
    }
    const post = (audit, selected) => fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ host: audit.host, observed_ms: audit.observed_ms, selected, path: '/ignore-client-data' }),
    })
    assert.equal(matchApiRoute('GET', API_PATHS.storageAudit).route.id, 'fleet.storageAudit')
    assert.equal(matchApiRoute('POST', API_PATHS.storageAudit).route.id, 'fleet.storagePrompt')
    assert.equal(matchApiRoute('DELETE', API_PATHS.storageAudit), null)
    const changes = () => app.hostDb.db.prepare('SELECT total_changes() n').get().n
    const before = changes()
    assert.equal((await get('book')).status, 'not_scanned')
    assert.equal((await get('tower', true)).status, 'unsupported_os')
    assert.equal((await get('other', true)).status, 'unsupported_os')
    assert.equal((await get('unknown', true)).status, 'unreachable')
    assert.equal(scans, 0)
    const first = get('book', true)
    await started.promise
    const next = get('book', true)
    const fleet = await fetch(url + API_PATHS.fleet, { signal: AbortSignal.timeout(2000) })
    assert.equal(fleet.status, 200)
    gate.resolve()
    const [audit, twin] = await Promise.all([first, next])
    assert.deepEqual(audit, twin)
    assert.equal(scans, 1)
    assert.equal(audit.cold.length, 1)
    assert.doesNotMatch(JSON.stringify(audit), /model.png/)
    const ids = [audit.cleanup[0].id, audit.cold[0].id]
    const packet = await post(audit, ids)
    assert.equal(packet.status, 200)
    const output = assertRouteResponse('fleet.storagePrompt', await packet.json())
    assert.match(output.prompt, /model\.png/)
    assert.doesNotMatch(output.prompt, /ignore-client-data/)
    assert.equal((await post(audit, ['../../path'])).status, 400)
    for (const shape of [{ complete: null }, { projects: [{ id: 'w' }] }, { cleanup: [null] }, { status: 'bogus' },
      { volume: { total_bytes: 2, free_bytes: 3, used_bytes: 0 } }, { warm_archive: { ...warm, mounted: false } }]) {
      assert.throws(() => assertRouteResponse('fleet.storageAudit', { ...audit, ...shape }), /CONTRACT_VIOLATION/)
    }
    assert.throws(() => assertRouteResponse('fleet.storagePrompt', { ...output, prompt: '' }), /CONTRACT_VIOLATION/)
    ms += day
    assert.equal((await get('vault', true)).snapshots, 0)
    assert.deepEqual(await get('book'), audit)
    assert.equal(scans, 2)
    const fresh = await get('book', true)
    assert.equal(scans, 3)
    assert.equal((await post(audit, ids)).status, 409)
    assert.equal(changes(), before)
    const orbit = fresh.projects.find(p => p.project_id === 'Orbit')
    const deps = fresh.cleanup.find(i => i.path.startsWith(orbit.path + '/'))
    assert.equal((await post(fresh, [orbit.id])).status, 200)
    app.hostDb.appendEventsBatch([{ session_id: 'late', project_id: 'Orbit', origin_host: 'book', source_kind: 'cli',
      source_app: 'pi_cli', kind: 'turn.user', ts_ms: ms - 5000, summary_text: 'resume' }])
    assert.equal((await post(fresh, [orbit.id])).status, 409)
    assert.equal((await post(fresh, [deps.id])).status, 409)
    assert.equal((await post(fresh, [fresh.cold[0].id])).status, 200)
    await writeFile(config, JSON.stringify({ archive_allowlist: [] }))
    assert.equal((await post(fresh, [fresh.cold[0].id])).status, 409)
  } finally {
    gate.resolve()
    await app.close()
  }
})

test('the default local host and an overridden Fleet ID resolve to the same snapshot and review', async t => {
  const dir = await sandbox(t)
  await writeFile(path.join(dir, 'fleet.json'), JSON.stringify({ hosts: [host] }))
  const storage = createStorageAudit({
    homeDir: dir, yunnaHome: dir, hostId: 'local-id', platform: 'darwin', now: () => now,
    probeTailscale: async () => ({ peers: [] }), probe: async () => probe(),
  })
  const audit = await storage.audit('local-id', true)
  assert.equal(audit.host, host.id)
  assert.deepEqual(await storage.audit(host.id), audit)
  assert.deepEqual(await storage.audit('local-id'), audit)
  const response = await storage.prompt({ host: audit.host, observed_ms: audit.observed_ms, selected: [audit.cleanup[0].id] })
  assertRouteResponse('fleet.storagePrompt', response)
})

test('hung audit aborts at its own deadline without blocking other devices or starting further probes', async t => {
  const dir = await sandbox(t)
  let aborted = false
  const storage = createStorageAudit({
    homeDir: dir, yunnaHome: dir, hostId: host.id, platform: 'darwin', timeout: 100,
    probeTailscale: async () => ({ peers: [] }),
    probe: (_, signal) => new Promise(resolve => {
      signal.addEventListener('abort', () => { aborted = true; resolve(probe()) })
    }),
  })
  const data = await storage.audit('book', true)
  assert.equal(data.status, 'timeout')
  assert.equal(data.complete, false)
  assert.equal(aborted, true)
  assert.deepEqual(await storage.audit('book'), data)
  assert.equal((await storage.audit('vault')).status, 'not_scanned')
})

test('deep scans detect peer-hosted Mutagen conflicts from both ends without starting a daemon', async t => {
  const dir = await sandbox(t)
  const peer = { id: 'vault', ssh: 'sample', os: 'macos' }
  await writeFile(path.join(dir, 'fleet.json'), JSON.stringify({ hosts: [host, peer, { id: 'tower', os: 'windows', ssh: 'tower' }] }))
  let reads = 0
  const pair = {
    alpha: { protocol: 'local', path: '/peer/Projects', connected: true, scanProblems: [{ path: 'private-file' }] },
    beta: { protocol: 'ssh', user: 'operator', host: 'book', path: '/sample/Projects', connected: true },
    ignore: { paths: ['/*', '!/Orbit/'] },
    conflicts: [{ root: 'Orbit/private-file' }],
  }
  async function run(file, args, signal, env) {
    if (file === 'mutagen') {
      assert.equal(env.MUTAGEN_DISABLE_AUTOSTART, '1')
      throw Object.assign(new Error('CLI unavailable'), { code: 'ENOENT' })
    }
    const remote = file === 'ssh'
    const command = remote ? args.at(-1) : args[1]
    if (remote) assert.equal(args.at(-2), peer.ssh)
    if (command.includes('mutagen sync list')) {
      reads++
      assert.equal(remote, true)
      assert.match(command, /-S .*daemon\.sock.*\|\| exit/)
      assert.match(command, /MUTAGEN_DISABLE_AUTOSTART=1/)
      assert.doesNotMatch(command, /daemon start|sync (?:pause|resume|flush|reset|terminate)/)
      // An overlapping, healthy mirror must not conceal a conflict in the other orientation.
      return JSON.stringify([{ ...pair, conflicts: [] }, { ...pair, alpha: pair.beta, beta: pair.alpha }])
    }
    const home = remote ? '/peer' : '/sample'
    if (command.includes('tmutil')) return `home\t${home}\nsnapshots\t0\nvolume\t/dev/diskA 1000000 1000 2000 90% /\ndone`
    if (command.includes('git_read')) return ['Orbit', 'Delta'].map(name =>
      `project\t1000\t${home}/Projects/${name}\ngit\t${home}/Projects/${name}\t123\t0\t0`).join('\n') + '\ndone'
    if (command.includes('worktrees()')) return `home\t${home}\n`
    return 'done'
  }
  const storage = createStorageAudit({
    yunnaHome: dir, homeDir: '/sample', platform: 'darwin', hostId: host.id,
    probeTailscale: async () => ({ peers: [{ host_name: 'unconfigured', os: 'macos', online: true }] }),
    probe: (options, signal) => probeStorage(options, signal, run),
  })
  assert.equal((await storage.audit(host.id)).status, 'not_scanned')
  assert.equal(reads, 0)
  for (const id of [host.id, peer.id]) {
    const data = await storage.audit(id, true)
    const orbit = data.projects.find(p => p.project_id === 'Orbit')
    assert.equal(orbit.in_mutagen, true)
    assert.equal(orbit.blocked, true)
    assert.ok(orbit.reasons.includes('mutagen_conflict'))
    assert.equal(data.projects.find(p => p.project_id === 'Delta').in_mutagen, false)
    assert.ok(data.warnings.includes('mutagen_partial'))
    assert.ok(!data.warnings.includes('mutagen_unknown'))
    assert.doesNotMatch(JSON.stringify(data), /private-file|operator/)
    assert.deepEqual(await storage.audit(id), data)
  }
  assert.equal(reads, 2)
  await writeFile(path.join(dir, 'fleet.json'), JSON.stringify({ hosts: [host] }))
  const unknown = await storage.audit(host.id, true)
  assert.ok(unknown.warnings.includes('mutagen_unknown'))
  assert.equal(unknown.projects[0].in_mutagen, null)
  assert.equal(reads, 2)
})

test('fixed SSH probes quote paths, collect partial results, and never run a cleanup command or start Mutagen', async () => {
  const remote = { id: 'vault', ssh: 'sample', os: 'macos', project_roots: ["~/Example's Projects"] }
  const calls = []
  async function run(file, args, signal, env) {
    if (file === 'mutagen') {
      assert.equal(env.MUTAGEN_DISABLE_AUTOSTART, '1')
      assert.deepEqual(args.slice(0, 2), ['sync', 'list'])
      return '[]'
    }
    assert.equal(file, 'ssh')
    assert.ok(!signal.aborted)
    assert.equal(args.at(-2), 'sample')
    const script = args.at(-1)
    calls.push(script)
    if (script.includes('tmutil')) return 'home\t/sample\nsnapshots\t1\nvolume\t/dev/diskA 1000000 1000 2000 90% /\ndone'
    if (script.includes('git_read')) return 'project\t999\t/sample/Projects/Orbit\ngit\t/sample/Projects/Orbit\t123\t0\t1\ndone'
    if (script.includes('worktrees()')) return 'home\t/sample\nbrowser\t8192\t/tmp/profile\t\n'
    if (script.includes('diskutil')) return 'missing'
    if (script.includes('Downloads')) throw Object.assign(new Error('timeout'), { killed: true, stdout: 'size\t2048\tDesktop\nsize\t4' })
    return 'size\t102400\t.cache\ndone'
  }
  const result = await probeStorage({ host: remote, hosts: [remote], homeDir: '/sample',
    setup: { selected: new Set(), local: { warm_archive: target } } }, AbortSignal.timeout(1000), run)
  assert.equal(result.complete, false)
  assert.ok(result.warnings.includes('timeout'))
  assert.equal(result.warm.status, 'missing')
  assert.equal(result.inventory[0].kind, 'browser')
  assert.equal(result.projects[0].git_unpushed, true)
  assert.ok(result.items.some(i => i.path === '~/Desktop' && i.bytes === 2048 * 1024))
  assert.ok(calls.some(s => s.includes("Example'\\''s Projects")))
  assert.doesNotMatch(calls.join('\n'), /\brm\b|git (?:fetch|pull|reset)|rsync|sync (?:pause|resume)|rclone|deletelocalsnapshots/)
})

test('Darwin reads a real index, tmutil output and nested build sizes without changing the checkout', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await sandbox(t)
  const repo = path.join(dir, 'Projects', 'Example Project')
  const signal = AbortSignal.timeout(15_000)
  const git = (...args) => runCommand('git', ['--no-optional-locks', '-C', repo, '-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=Demo', '-c', 'user.email=demo@example.org', ...args], signal)
  await mkdir(path.join(repo, 'packages', 'web', 'node_modules'), { recursive: true })
  await writeFile(path.join(repo, 'packages', 'web', 'node_modules', 'index.js'), 'demo')
  await writeFile(path.join(repo, '.gitignore'), 'node_modules/\n')
  await git('init', '-b', 'main')
  await git('add', '--', '.gitignore')
  await git('commit', '--no-gpg-sign', '-m', 'synthetic fixture')
  await git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  const index = () => stat(path.join(repo, '.git', 'index')).then(s => [s.ino, s.mtimeMs, s.size])
  const before = await index()
  const run = (file, args, abort, env, timeout) => {
    if (file === 'mutagen') return Promise.resolve('[]')
    // Isolate from the user's applications, temp folders, and real snapshots.
    const script = "tmutil() { printf 'Snapshots for disk /:\\ncom.apple.TimeMachine.1.local\\ncom.apple.os.update-2\\n'; }\n" +
      args[1].replace(' /tmp; do', ' "$HOME"; do')
    return runCommand(file, [args[0], script, ...args.slice(2).filter(v => v !== '/Applications')], abort, { ...env, TMPDIR: dir }, timeout)
  }
  const inspect = () => probeStorage({ host, hosts: [host], homeDir: dir, setup: { selected: new Set(), local: {} } }, signal, run)
  const result = await inspect()
  assert.equal(result.snapshots, 2)
  assert.ok(result.volume.total_bytes > result.volume.free_bytes)
  assert.equal(result.projects[0].git_dirty, false)
  assert.equal(result.projects[0].git_unpushed, false)
  assert.equal(result.projects[0].builds[0].path, '~/Projects/Example Project/packages/web/node_modules')
  assert.ok(result.projects[0].builds[0].bytes > 0)
  assert.deepEqual(await index(), before)
  await writeFile(path.join(repo, 'change.md'), 'untracked')
  await git('commit', '--allow-empty', '--no-gpg-sign', '-m', 'local only')
  const changed = await inspect()
  assert.equal(changed.projects[0].git_dirty, true)
  assert.equal(changed.projects[0].git_unpushed, true)
  // HEAD can be present in a different remote branch and still be ahead of its own upstream.
  await git('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
  await git('branch', '--set-upstream-to=origin/main', 'main')
  await git('update-ref', 'refs/remotes/origin/other', 'HEAD')
  assert.equal((await inspect()).projects[0].git_unpushed, true)
})
