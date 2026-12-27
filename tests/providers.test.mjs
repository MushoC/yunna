import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { providerSetup } from '../server/collectors/providers.mjs'
import { API_PATHS, assertRouteResponse } from '../server/contracts/api-contract.mjs'
import { createFleet } from '../server/fleet.mjs'
import { startYunnaStack } from '../server/index.mjs'

const secret = ['sk','proj','unitFixtureNotARealCredential'].join('-')
const email = 'example@example.org'
const clean = value => {
  for (const item of [secret, email, 'never-emit-this']) assert.ok(!JSON.stringify(value).includes(item))
}
const json = (dir, name, value) => writeFile(path.join(dir, name), JSON.stringify(value))
const isolated = async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'yunna-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}
const offline = { running: false, peers: [] }
const settings = home => ({ homeDir: home, yunnaHome: home, env: { PATH: path.join(home, 'bin') } })
const opts = home => ({ ...settings(home), platform: 'linux', probeTailscale: async () => offline })

test('setup uses local key names and PATH only, ignores credential values, and requires opt-in', async t => {
  const home = await isolated(t)
  for (const d of ['bin','.claude','.codex/generated_images','.codex/worktrees']) await mkdir(path.join(home,d),{recursive:true})
  await json(home, '.claude.json', {
    mcpServers: { pixellab: { env: { KEY: 'never-emit-this' } }, blender: {command: secret} },
    token: email, memo: '{"mcpServers":{"not_an_extension":{}}}', nested: ['x','mcpServers','secret'],
  })
  await json(home, '.claude/settings.json',{enabledPlugins:{'nano-banana@preview':true},env:{TOKEN:secret}})
  await json(home, 'providers.json', { nodes:[{id:'reviews',layer:'cloud',label:'Preview',command:['not-run',secret]}] })
  const bin = path.join(home,'bin',process.platform==='win32'?'codex.cmd':'codex')
  await writeFile(bin,'#!/bin/sh\nexit 14\n',{mode:0o755})
  const { catalog, selected } = await providerSetup(settings(home))
  assert.equal(selected.size,0)
  assert.deepEqual(catalog.filter(d=>d.detected).map(d=>d.id).sort(),
    ['codex_cloud','codex_images','codex_worktrees','extension_blender','nano_banana','pixellab','reviews'])
  assert.ok(!catalog.some(d=>d.id.includes('not_an_extension')))
  clean(catalog)
  let called = 0
  const stack = await startYunnaStack({homeDir:home,yunnaHome:home,port:0,watch:false,hostId:'local',
    probes:{networkPricing:false, allowSystemHostProbe:false,probeFleet:async()=>{called++},probeTailscale:async()=>{called++;return offline}}})
  t.after(()=>stack.close())
  const url = stack.endpoint.url + API_PATHS.config
  const config = await fetch(url).then(r=>r.json())
  assertRouteResponse('config.get',config)
  assert.ok(config.providers.some(d=>d.id==='pixellab' && !d.enabled))
  assert.equal(called,0)
  clean(config)
  const put = await fetch(url,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({
    enabled_collectors:{claude:false,codex:true,antigravity:false}, enabled_providers:{pixellab:true,codex_cloud:true,cloudflare:true,forge:true},
    custom_nodes:[{id:'forge',label:'Forge',layer:'studio',command:['bad',secret]}],
  })})
  assert.equal(put.status,200)
  const after = await fetch(url).then(r=>r.json())
  assert.deepEqual(after.providers.filter(p=>p.enabled).map(d=>d.id).sort(),['cloudflare','codex_cloud','forge'])
  assert.ok(!(await readFile(path.join(home,'config.json'),'utf8')).includes('command'))
  clean(after)
})

test('only opted-in providers are probed, changes to local flags invalidate the fleet snapshot immediately',async t=>{
  const home = await isolated(t)
  const calls = []
  const status = createFleet({...opts(home), probeAccess:async ({pools})=>{calls.push(pools);return {cli:{gflow:true}}},
    run:async file=>{calls.push(file);return 'Credits: 9420'}})
  assert.deepEqual((await status()).pools,[])
  assert.deepEqual(calls,[])
  await json(home, 'config.json', {enabled_providers:{flow:true}})
  assert.deepEqual((await status()).pools.map(p=>p.id),['flow'])
  assert.deepEqual(calls,[['flow'],'gflow'])
  await json(home, 'config.json', {enabled_providers:{flow:false}})
  assert.deepEqual((await status({postflight:'flow'})).pools,[])
  assert.equal(calls.length,2)
})
