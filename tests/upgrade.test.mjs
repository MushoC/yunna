import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { API_PATHS, assertRouteResponse } from '../server/contracts/api-contract.mjs'
import { startYunnaStack } from '../server/index.mjs'
import { createUpgrade, normalizeReleaseMeta, verifyRelease } from '../server/upgrade.mjs'

const version = '0.10.0'
const file = 'yunna-' + version + '.tgz'
const bytes = Buffer.from([31,139,8,0,254,255,0])
const hash = createHash('sha256').update(bytes).digest('hex')
const sidecar = Buffer.from(`${hash}  ${file}\n`)
const meta = { tagName: 'v' + version, assets: [{ name: file, digest: 'sha256:' + hash }, { name: file + '.sha256' }] }
const fixture = { metadata: async () => meta, asset: async (_, name) => name === file ? bytes : sidecar }
async function isolated(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'yunna-upgrade-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('Release discovery only accepts a matching stable artifact pair and the exact checksum record', async () => {
  assert.equal(verifyRelease(bytes, sidecar, file), hash)
  for (const check of ['', hash.slice(0,63), hash + '  other.tgz', sidecar + hash, 'wrong ' + hash]) {
    assert.equal(verifyRelease(bytes, Buffer.from(check), file), null)
  }
  assert.equal(verifyRelease(bytes, sidecar, file, 'sha256:' + '0'.repeat(64)), null)
  for (const change of [{ isDraft: true }, { isPrerelease: true }, { tagName: 'v1.0.0;echo' },
    { tagName: 'v0.10.1' }, { assets: meta.assets.slice(0,1) }, { assets: meta.assets.slice(1) }]) {
    const svc = createUpgrade({ metadata: async () => ({ ...meta, ...change }) })
    assert.equal((await svc.check()).available, false)
    assert.equal((await svc.upgrade()).code, 'release_unavailable')
  }
  const older = createUpgrade({ ...fixture, current: '0.11.0', asset: assert.fail })
  assert.equal((await older.upgrade({ fleet: true })).code, 'current')
})

test('tampering, stale release and asset errors cannot reach either installer or leak errors', async () => {
  const calls = []
  const fakes = { ...fixture, install: () => calls.push('local'), peers: () => calls.push('peers'), push: () => calls.push('push') }
  const broken = createUpgrade({ ...fakes, asset: async (_, name) => name === file ? Buffer.concat([bytes, bytes]) : sidecar })
  assert.equal((await broken.upgrade({ version: '0.3.0' })).code, 'release_changed')
  assert.deepEqual(await broken.upgrade({ version, fleet: true }), { ok: false, code: 'checksum_mismatch' })
  const failure = createUpgrade({ ...fakes, asset: async () => { throw new Error('never-emit-this') } })
  assert.deepEqual(await failure.upgrade({ version }), { ok: false, code: 'upgrade_failed' })
  assert.deepEqual(calls, [])
})

test('local check is lazy, install is single flight, and fleet results are redacted', async () => {
  let lookups = 0, installed = 0, pushed = 0
  const svc = createUpgrade({ ...fixture, current: '0.9.0', metadata: async () => { lookups++; return meta },
    install: async (b, h, v) => { assert.deepEqual([b,h,v],[bytes,hash,version]); installed++ },
    peers: async () => [{ id: 'example@example.org' }],
    push: async (_, b, h, v) => { assert.deepEqual([b,h,v],[bytes,hash,version]); pushed++; return 'installed' } })
  assert.equal((await svc.check()).available, true)
  assert.ok(!JSON.stringify(await svc.check(true)).includes('@'))
  assert.deepEqual([lookups,installed,pushed],[1,0,0])
  const active = svc.upgrade({ version, fleet: true })
  assert.equal((await svc.upgrade()).code, 'upgrade_in_progress')
  const result = await active
  assert.equal(result.ok, true)
  assert.ok(!JSON.stringify(result).includes('@'))
  assert.deepEqual([lookups,installed,pushed],[2,1,1])
  assert.equal((await svc.check()).available, false)
})

test('upgrade HTTP contract rejects remote hub tokens, forwarded or foreign origins and fleet input', async t => {
  const root = await isolated(t)
  let installs = 0
  const service = createUpgrade({ ...fixture, install: async () => { installs++ } })
  const stack = await startYunnaStack({ yunnaHome: root, homeDir: root, hostId: 'preview', port: 0, hubMode: true, watch: false,
    probes: { networkPricing: false, allowSystemHostProbe: false, upgradeService: service } })
  try {
    const url = stack.endpoint.url + API_PATHS.upgrade
    const headers = { 'content-type': 'application/json' }
    const post = (body, extra = {}) => fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) })
    assertRouteResponse('upgrade.status', await (await fetch(url)).json())
    for (const method of ['GET','POST']) {
      const request = { method, url: API_PATHS.upgrade, socket: { remoteAddress: '192.0.2.1' },
        headers: { ...headers, host: 'localhost', authorization: 'Bearer ' + stack.syncToken },
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ version })) } }
      const status = await new Promise(resolve => stack.yunnaServer.server.emit('request', request, {
        writeHead: resolve, end() {},
      }))
      assert.equal(status, 401)
    }
    for (const extra of [{ origin: 'http://localhost:1' }, { forwarded: 'for=192.0.2.1' }, { 'x-forwarded-for': '192.0.2.1' }]) {
      assert.equal((await post({ version }, extra)).status, 401)
    }
    assert.equal((await post({ version }, { origin: 'https://example.org' })).status, 403)
    assert.equal((await post({ version, fleet: true })).status, 400)
    assert.equal((await post({ version, url: 'x' })).status, 400)
    assert.equal(installs, 0)
    const valid = await (await post({ version }, { origin: new URL(url).origin })).json()
    assertRouteResponse('upgrade.install', valid)
    assert.equal(valid.code, 'restart')
    assert.equal(installs, 1)
  } finally { await stack.close() }
})

test('CLI check and push round-trip binary bytes via isolated gh, npm and SSH stand-ins', { skip: process.platform === 'win32' }, async t => {
  const root = await isolated(t)
  const log = path.join(root, 'installs')
  await symlink(process.execPath, path.join(root, 'node'))
  const shim = (name, code) => writeFile(path.join(root,name), '#!/usr/bin/env node\n' + code, { mode: 0o700 })
  await mkdir(path.join(root,'.local','bin'),{recursive:true})
  await shim('.local/bin/gh', `const args = process.argv.slice(2)
    if (args[1] === 'view') console.log(JSON.stringify(${JSON.stringify(meta)}))
    else if (args.includes('${file}')) process.stdout.write(Buffer.from(${JSON.stringify([...bytes])}))
    else console.log('${hash}  ${file}')`)
  await shim('npm', `const fs = require('node:fs')
    if (process.argv[2] === 'root') console.log(process.env.HOME)
    else {
      if (!process.argv.includes('--ignore-scripts')) process.exit(2)
      fs.appendFileSync(process.env.TEST_LOG, fs.readFileSync(process.argv.at(-1)).toString('hex')+'\\n')
    }`)
  await shim('ssh', `const cmd = process.argv.at(-1)
    if (cmd === 'node --version') console.log(process.version)
    else {
      const script = cmd.split('"')[1]
      require('node:child_process').spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'inherit' })
        .on('exit', code => process.exit(code))
    }`)
  await shim('tailscale', `console.log(JSON.stringify({ BackendState: 'Running', Peer: {
    x: { HostName: 'sleeping', OS: 'macOS', Online: false }
  }}))`)
  await writeFile(path.join(root, 'fleet.json'), JSON.stringify({ hosts: [
    { id: 'desktop', os: 'windows', ssh: 'desktop' }, { id: 'self', os: 'macos', local: true },
    { id: 'sleeping', os: 'macos', ssh: 'sleeping' }, { id: 'unsafe', os: 'macos', ssh: '-oProxyCommand=x' },
  ] }))
  const run = async args => JSON.parse((await promisify(execFile)(process.execPath, ['bin/yunna.mjs', 'upgrade', '--fleet', ...args],
    { env: { PATH: root, HOME: root, YUNNA_HOME: root, TEST_LOG: log, TMPDIR: root } })).stdout)
  assert.deepEqual((await run(['--check'])).online, ['desktop'])
  await assert.rejects(readFile(log), { code: 'ENOENT' })
  assert.deepEqual((await run([])).peers, [{ id:'desktop', code:'installed' }])
  assert.equal(await readFile(log,'utf8'), (bytes.toString('hex') + '\n').repeat(2))
})

test('normalizes GitHub public REST release payload and supports fresh check bypass', async () => {
  const restPayload = {
    tag_name: 'v' + version,
    draft: false,
    prerelease: false,
    assets: [
      { name: file, digest: 'sha256:' + hash },
      { name: file + '.sha256', digest: null },
    ],
  }
  const normalized = normalizeReleaseMeta(restPayload)
  assert.equal(normalized?.tagName, 'v' + version)
  assert.equal(normalized?.isDraft, false)

  let calls = 0
  const svc = createUpgrade({
    current: '0.4.0',
    metadata: async () => {
      calls += 1
      return calls === 1 ? { ...restPayload, tag_name: 'v0.4.0', assets: [{ name: 'yunna-0.4.0.tgz' }, { name: 'yunna-0.4.0.tgz.sha256' }] } : restPayload
    },
  })
  assert.equal((await svc.check()).available, false)
  assert.equal((await svc.check()).available, false)
  assert.equal(calls, 1)
  const fresh = await svc.check(false, { fresh: true })
  assert.equal(fresh.available, true)
  assert.equal(fresh.latest, version)
  assert.equal(calls, 2)
})
