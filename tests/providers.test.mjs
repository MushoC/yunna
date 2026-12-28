import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { driveQuota, parseDriveQuota } from '../server/collectors/cloud-nodes.mjs'
import { hostWindows } from '../server/collectors/normalizers-common.mjs'
import { parseOrigin, parseRoutes, publicDomain, projectFiles } from '../server/collectors/project-files.mjs'
import { archivePolicy, archivePrompt, familyName, safeArchivePath } from '../server/lib/archive.mjs'
import { readFleetActivity, recommendCompute } from '../server/projections/fleet.mjs'
import { callRecallTool } from '../server/recall-mcp.mjs'
import { providerSetup } from '../server/collectors/providers.mjs'
import { API_PATHS, assertRouteResponse } from '../server/contracts/api-contract.mjs'
import { createFleet, fleetForBoard } from '../server/fleet.mjs'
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
  const cfBin = path.join(home,'bin',process.platform==='win32'?'cf.cmd':'cf')
  await writeFile(bin,'#!/bin/sh\nexit 14\n',{mode:0o755})
  await writeFile(cfBin,'#!/bin/sh\nexit 0\n',{mode:0o755})
  const { catalog, selected } = await providerSetup(settings(home))
  assert.equal(selected.size,0)
  assert.deepEqual(catalog.filter(d=>d.detected).map(d=>d.id).sort(),
    ['cloudflare','codex_cloud','codex_images','codex_worktrees','extension_blender','nano_banana','pixellab','reviews'])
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
  await json(home,'config.json',{archive_blocklist:['client'], archive_allowlist:['Orbit']})
  const put = await fetch(url,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({
    enabled_collectors:{claude:false,codex:true,antigravity:false}, enabled_providers:{pixellab:true,codex_cloud:true,cloudflare:true,forge:true},
    custom_nodes:[{id:'forge',label:'Forge',layer:'studio',command:['bad',secret]}],
  })})
  assert.equal(put.status,200)
  const after = await fetch(url).then(r=>r.json())
  assert.deepEqual(after.providers.filter(p=>p.enabled).map(d=>d.id).sort(),['cloudflare','codex_cloud','forge'])
  assert.ok(!(await readFile(path.join(home,'config.json'),'utf8')).includes('command'))
  assert.deepEqual((await providerSetup(settings(home))).policy,{archive_blocklist:['client'],archive_allowlist:['Orbit']})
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

const now = Date.UTC(2026,3,12,18)
const put = async (root, relative, text = 'example') => {
  const file = path.join(root,relative)
  await mkdir(path.dirname(file),{recursive:true})
  await writeFile(file,text)
  return file
}
const enable = async (home, ids) => json(home,'config.json',{enabled_providers:Object.fromEntries(ids.map(id=>[id,true]))})

test('passive Git origins and active Wrangler routes yield only public host and port identifiers', () => {
  for (const [host,port] of Object.entries({'github.com':'github','gitlab.example.org':'gitlab','gitee.com':'gitee','cnb.cool':'cnb','gitcode.com':'gitcode'})) {
    for (const url of [`git@${host}:org/repo.git`,`https://user:${secret}@${host}/a/b.git`,`ssh://git@${host}:2222/a/b`]) {
      const info = parseOrigin(`[remote "other"]\nurl = ignored\n[remote "origin"]\n url = ${url}\n[branch "main"]`)
      assert.deepEqual(info,{has_remote:true,port})
      clean(info)
    }
  }
  for (const url of ['./bare.git','file:///repo','/repo','https://localhost/abc','http://127.0.0.1/repo']) {
    assert.equal(parseOrigin('[remote "origin"]\nurl='+url).has_remote,false)
  }
  const toml = 'routes = [\n { pattern = "app.example.org/*", zone_name="ignored.org" }, "https://docs.example.org/a" ]\n#route="ignored.org"\n[[routes]]\npattern="one.example.org"'
  assert.deepEqual(parseRoutes(toml,'wrangler.toml'),['app.example.org','docs.example.org','one.example.org'])
  assert.deepEqual(parseRoutes('{"routes":[{"pattern":"example.org/*"}],// test\n"custom_domains":["x.example.org",],}', 'wrangler.jsonc'), ['example.org','x.example.org'])
  assert.deepEqual(parseRoutes('docs.example.org\n','CNAME'),['docs.example.org'])
  for (const value of [email,'localhost','127.0.0.1','not a domain',secret+'.example.org']) assert.equal(publicDomain(value),null)
})

test('archive policy resolves the main family, drops sensitive paths, nested repos, links, checkouts and denied owners before preview', async t=>{
  const home = await isolated(t)
  for(const value of ['Orbit-wt-shots','~/Projects/Orbit/.worktrees/x','~/.codex/worktrees/slot/Orbit','~/Projects/Orbit/.claude/worktrees/night']) {
    assert.equal(familyName(value),'Orbit')
  }
  const rejected = ['passport','viSa','H-1B','i_797','I94','SSN','Tax','W-2','1040','Bank','Resume','证件','签证','税','合同','工资',
    '财务/预算.xlsx','护照扫描.jpg','身份证正面.png','银行流水.pdf','invoice-001.pdf','payroll.xlsx',
    'state.db-wal','log.jsonl.gz','auth.json.bak','id_rsa','.dev.vars','.npmrc',
    '.env.local','tokeN.txt','service-credential','secret-file','auth.JSON','identity.pem','sign.key','id.p12','temp.db','s.SQLITE-wal','log.jsonl',
    '.git/worktrees/slot/file','old-wt-topic/file','.codex/worktrees/a/b','.claude/worktrees/w/a','.claude/settings.local.json','.private/notes.md','.worktrees/n/f','client/scene.glb']
  for(const name of rejected) {
    assert.equal(safeArchivePath(name,['client']),false,name)
    await put(home,'Projects/Orbit/'+name)
  }
  await put(home,'Projects/Orbit/nested/.git/config')
  await put(home,'Projects/Orbit/nested/archive.txt')
  const original = await put(home,'Projects/Orbit/scenes/light.glb')
  const hidden = await put(home,'Projects/Orbit/notes/draft.txt')
  const sensitive = await put(home,'Projects/Client/asset.doc')
  await symlink(sensitive,path.join(home,'Projects/Orbit/shortcut.pdf'))
  await link(sensitive,path.join(home,'Projects/Orbit/hardlink.pdf'))
  await put(home,'Projects/Orbit-wt-demo/new.mov')
  await put(home,'Projects/Other/other.mov')
  await put(home,'Projects/Linked/.git','gitdir: elsewhere')
  await put(home,'Projects/Linked/other.mov')
  await enable(home,['drive'])
  const policy = {archive_allowlist:['Orbit','Client','Orbit-wt-demo','Linked'],archive_blocklist:['client', hidden]}
  await json(home,'providers.json',{...policy,drive:{remote:'studio'}})
  const probe = createFleet({...opts(home), run:async()=>'{"total":1000,"used":200}'})
  const snapshot = await probe({board:true})
  const {size} = await stat(original)
  const groups = snapshot.archive_candidates
  assert.equal(groups.length,1)
  assert.equal(groups[0].files.length,1)
  assert.equal(groups[0].files[0].bytes,size)
  assert.equal(groups[0].files[0].path,'scenes/light.glb')
  const status = await callRecallTool('yunna_get_fleet_status',{}, { probeFleet:probe })
  assert.deepEqual(status.structuredContent.archive_candidates,[{project_id:'Orbit',file_count:1,bytes:size}])
  assert.ok(!JSON.stringify(status).includes('light.glb'))
  const text = snapshot.archive_prompt
  for(const value of ['gws drive about','rclone copyto','/Project-Archive/_colab-shared/','/Project-Archive/Orbit/scenes/light.glb','studio:','Owner']) assert.ok(text.includes(value),value)
  for(const name of [...rejected,'Client/','Other/','Orbit-wt-demo','shortcut.pdf','hardlink.pdf','nested/','Linked/']) assert.ok(!text.includes(name),name)
  assert.equal(archivePrompt(groups,archivePolicy({...policy,archive_blocklist:['orbit']}),'studio'),null)
  assert.equal(archivePolicy({...policy,archive_blocklist:'bad'}),null)
  assert.equal(archivePolicy({...policy,archive_blocklist:['private/**']}),null)
  assert.match(text,/已过滤 [1-9]\d* 项/)
  assert.equal(archivePrompt(groups,archivePolicy(policy),'--bad'),null)
  assert.equal(archivePrompt([{...groups[0],root:'~/Projects/Other'}],archivePolicy(policy),'studio'),null)
  await json(home,'providers.json',{})
  assert.deepEqual((await probe()).archive_candidates,[])
  assert.equal((await probe({board:true})).archive_prompt,undefined)
})

test('archive candidates keep true totals but only carry the largest files, and the prompt says what is unlisted',async t=>{
  const home = await isolated(t)
  await enable(home,['drive'])
  await json(home,'providers.json',{archive_allowlist:['Orbit']})
  for (let i = 1; i <= 203; i++) await put(home,`Projects/Orbit/f${i}.csv`,'x'.repeat(i))
  const res = await projectFiles({homeDir:home,setup:await providerSetup(settings(home)),signal:new AbortController().signal})
  const [group] = res.archives
  assert.equal(group.file_count,203)
  assert.equal(group.bytes,203 * 204 / 2)
  assert.equal(group.files.length,200)
  assert.equal(group.files[0].bytes,203)
  assert.match(archivePrompt(res.archives,archivePolicy({archive_allowlist:['Orbit'],archive_blocklist:[]},[home]),'studio'),/另有 3 个较小文件未列/)
})

test('archive candidates skip Rust Cargo target build caches while keeping source files',async t=>{
  const home = await isolated(t)
  await enable(home,['drive'])
  await json(home,'providers.json',{archive_allowlist:['Orbit']})
  await put(home,'Projects/Orbit/src-tauri/Cargo.toml','[package]\nname = "orbit"\n')
  await put(home,'Projects/Orbit/src-tauri/target/debug/liborbit.rlib','x'.repeat(5000))
  const res = await projectFiles({homeDir:home,setup:await providerSetup(settings(home)),signal:new AbortController().signal})
  assert.equal(res.archives[0].file_count,1)
  assert.equal(res.archives[0].files[0].path,'src-tauri/Cargo.toml')
})

test('incomplete archive scans are explicit and never issue partial manifests',async t=>{
  const home=await isolated(t)
  await enable(home,['drive'])
  await json(home,'providers.json',{archive_allowlist:['Orbit']})
  await put(home,'Projects/Orbit/scene.mov')
  await put(home,'Projects/Orbit/other.mov')
  const res=await projectFiles({homeDir:home,setup:await providerSetup(settings(home)),signal:new AbortController().signal,manifestLimit:1})
  assert.deepEqual(res.archives,[])
  assert.equal(res.error,'archive_incomplete')
})

test('Drive caches quota and 403s for 45 minutes, honors the local binding and degrades on timeout',async t=>{
  const home = await isolated(t)
  assert.deepEqual(parseDriveQuota('{"storageQuota":{"limit":"1000","usage":"490"}}'), {total_bytes:1000,used_bytes:490,free_bytes:510})
  assert.equal(parseDriveQuota('{"used":64}').total_bytes,null)
  const calls=[]
  const drive={remote:'atelier',client_id:secret}
  const run = async (file,args,signal,env) => {
    calls.push([file,...args])
    if(file==='rclone') {
      assert.equal(env.RCLONE_DRIVE_CLIENT_ID,secret)
      throw Object.assign(new Error('missing'),{code:'ENOENT'})
    }
    if(file==='gws') throw new Error('unsigned')
    return '{"used":100,"free":90,"total":190}'
  }
  const first = await driveQuota({yunnaHome:home,now,drive,run})
  assert.equal(first.free_bytes,90)
  assert.deepEqual(calls.map(c=>c[0]),['rclone','gws','gdrive'])
  assert.deepEqual(calls[0].slice(1,4),['about','atelier:','--json'])
  assert.equal((await driveQuota({yunnaHome:home,now:now+44*60000,drive,run})).cached,true)
  assert.equal(calls.length,3)
  const rateLimited = async()=>{calls.push(['403']);throw new Error('HTTP 403')}
  assert.equal((await driveQuota({yunnaHome:home,now:now+46*60000,drive,run:rateLimited})).online,false)
  assert.equal((await driveQuota({yunnaHome:home,now:now+47*60000,drive,run})).cached,true)
  assert.equal(calls.length,4)
  clean([first,calls,await readFile(path.join(home,'drive-quota.json'),'utf8')])
  let aborted=false
  const timeout=await driveQuota({yunnaHome:home,now,drive:{remote:'alternate'},timeout:15,
    run:async (_,args,signal)=>new Promise(()=>signal.addEventListener('abort',()=>{aborted=true}))})
  assert.equal(timeout.online,false)
  assert.equal(aborted,true)
})

const mac = {
  local:true,online:true,role:'macbook',os:'macos',id:'book',label:'MacBook',ram_total_gb:16,ram_free_gb:5,
  memory_free_pct:31, inventory:[], inventory_complete:true, disks:[], models:[],processes:[], releases:[],
}
const cli = async (file, args) => {
  if (file==='claude') {
    if (args[0]==='agents') return JSON.stringify([{kind:'cloud',status:'running',name:email},{status:'idle'}])
    return args[0]==='ultrareview' ? '--json' : '--teleport --cloud'
  }
  if (file==='codex') return 'exec --cloud --env <ENV_ID>'
  if (file==='tripo') return JSON.stringify({balance:720,frozen:15,email,access_token:secret})
  if (file==='gflow') return 'Credits: 520'
  if (file==='colab') return args.at(-1)==='usage'?'Current balance: 98\nUsage rate: 0\nActive assignments: 0':'No active sessions'
  if (file==='artcheck') return JSON.stringify({status:'ready',count:10,debug:secret,extra:'never-emit-this'})
  if (file==='multiline') return '{"online":true}\n{"balance":7}'
  throw new Error('unsupported')
}

test('the three layers preserve separate cloud and studio quotas, domain badges and redacted custom probes',async t=>{
  const home=await isolated(t)
  await enable(home,['claude_cloud','codex_cloud','tripo','github','cloudflare','aws','codex_images','flow','colab','ink','jobs'])
  await json(home,'providers.json',{
    nodes:[{id:'ink',layer:'studio',command:['artcheck','--json']},{id:'jobs',layer:'cloud',command:'multiline'}],
    egress_domains:{Orbit:{aws:['logs.example.org']}},
  })
  await put(home,'Projects/Orbit/.git/config','[remote "origin"]\n url=https://name:'+secret+'@github.com/a/example.git')
  await put(home,'Projects/Orbit/wrangler.json','{"routes":[{"pattern":"app.example.org/*"}]}')
  await put(home,'Projects/Orbit/CNAME','example.org')
  await put(home,'.codex/generated_images/thread/1.png')
  await put(home,'.codex/generated_images/2.jpg')
  await put(home,'.codex/generated_images/3.txt')
  const db = new DatabaseSync(path.join(home,'.codex','state_5.sqlite'))
  db.exec('CREATE TABLE threads (source TEXT, updated_at INTEGER, archived INTEGER, title TEXT)')
  const add=db.prepare('INSERT INTO threads VALUES (?,?,?,?)')
  for(const [age,hidden,source] of [[0,0,'cli'],[0,0,'cloud'],[0,1,'cli'],[1000,0,'cloud']]) add.run(source,now/1000-age,hidden,secret)
  db.close()
  const status=createFleet({...opts(home),now:()=>now,platform:'darwin',hostId:'book',probeHost:async()=>mac,run:cli,
    probeAccess:async()=>({cli:{colab:true,gflow:true}}),activity:async()=>({sessions:[{source_app:'claude_code',origin_host:'book',last_ms:now}],tasks:[]})})
  const snapshot=await status()
  const board=fleetForBoard(snapshot,{workload:'cpu_build'})
  assertRouteResponse('fleet.status',board)
  assert.deepEqual(board.layers,{personal:['book'],cloud:['colab','claude_cloud','codex_cloud','cloudflare','aws','github','jobs'],studio:['flow','codex_images','tripo','ink']})
  const nodes=Object.fromEntries(board.services.map(d=>[d.id,d]))
  assert.equal(nodes.claude_cloud.host_sessions,1)
  assert.deepEqual(nodes.claude_cloud.activity,{active_agents:1,cloud_agents:1})
  assert.deepEqual(nodes.codex_cloud.activity,{recent_threads:2,cloud_threads:1})
  assert.ok(nodes.codex_cloud.capabilities.environment && nodes.claude_cloud.capabilities.teleport && nodes.claude_cloud.capabilities.ultrareview)
  assert.ok(!(await readdir(path.join(home,'.codex'))).some(n=>n.endsWith('-wal')||n.endsWith('-shm')))
  assert.equal(nodes.codex_images.count,2)
  assert.equal(nodes.tripo.balance,720)
  assert.equal(nodes.tripo.frozen,15)
  assert.deepEqual(nodes.ink.metrics,{count:10})
  assert.equal(nodes.jobs.online,false)
  assert.deepEqual(nodes.github.projects,['Orbit'])
  assert.deepEqual(nodes.cloudflare.domains,['app.example.org'])
  assert.deepEqual(nodes.aws.domains,['logs.example.org'])
  assert.deepEqual(board.projects[0].domains,['app.example.org','example.org','logs.example.org'])
  assert.equal(board.projects[0].code_port,'github')
  assert.throws(()=>assertRouteResponse('fleet.status',{...board,services:[{...nodes.codex_cloud,balance:500}]}))
  const response = await callRecallTool('yunna_get_fleet_status',{}, {probeFleet:status})
  clean([board,response])
  assert.ok(!JSON.stringify(response).includes('github.com/'))
  await enable(home,['tripo'])
  const next=await status()
  assert.deepEqual(next.layers,{personal:['book'],cloud:[],studio:['tripo']})
  assert.deepEqual(next.projects,[])
})

test('host compute needs a remote project, memory pressure, verified assets and an available shared window', async t=>{
  const home=await isolated(t)
  await enable(home,['codex_cloud','claude_cloud'])
  await put(home,'Projects/Orbit/.git/config','[remote "origin"]\nurl = https://gitlab.example.org/org/orbit.git')
  await put(home,'Projects/Local/scene')
  const calls=[]
  const status = createFleet({...opts(home),now:()=>now,platform:'darwin',hostId:'book',probeHost:async()=>mac,
    run:async (file,args)=>{calls.push([file,...args]);return cli(file,args)}})
  const recommend = async (project_id, workload='cpu_build') => {
    const result = await callRecallTool('yunna_recommend_compute',{project_id,workload},{probeFleet:status})
    assert.ok(!result.isError)
    return result.structuredContent
  }
  const cloud = await recommend('Orbit')
  assert.ok(['codex_cloud','claude_cloud'].includes(cloud.target_id))
  assert.equal(cloud.route_mode,'direct_cli')
  assert.equal(cloud.bridge,null)
  assert.equal(cloud.wait_s,null)
  assert.ok(!JSON.stringify(cloud).includes('balance'))
  // A cloud review stays inside the plan. ultrareview is billed per run, so it is only offered
  const review = await recommend('Orbit-wt-code','code_review')
  assert.equal(review.host_cli,'claude --cloud')
  assert.deepEqual(review.candidates[0].paid_option,{run:'claude ultrareview --json',needs_owner_ok:true,why:'billed per review on top of the plan'})
  assert.ok(calls.every(argv=>argv.slice(1).every(s=>['exec','--help','agents','--all','--json','ultrareview'].includes(s))))
  const schemaOnly = await createFleet({...opts(home), run:async (file,args)=>
    args[0] === 'ultrareview' ? '--json-schema' : cli(file,args)})()
  assert.equal(schemaOnly.services.find(s=>s.id==='claude_cloud').capabilities.ultrareview,false)
  const denied=await recommend('Local')
  assert.equal(denied.target_id,null)
  assert.equal(denied.excluded.filter(e=>e.reason==='no_remote').length,2)
  assert.equal((await recommend('Missing')).target_id,null)
  const ready=await status({project_id:'Orbit'})
  ready.devices=[{...mac,ram_free_gb:12,memory_free_pct:75}]
  assert.equal(recommendCompute(ready,{workload:'cpu_build',project_id:'Local'}).target_id,'book')
  assert.equal(recommendCompute(ready,{workload:'cpu_build',project_id:'Orbit'}).target_id,'book')
  ready.devices=[mac]
  ready.services=ready.services.map(s=>({...s,limited:true}))
  assert.equal(recommendCompute(ready,{workload:'code_review',project_id:'Orbit'}).target_id,null)
  const external=await put(home,'Assets/video.mov')
  await truncate(external,110*1024**2)
  const linkPath=path.join(home,'Projects/Orbit/external')
  for (const target of [external,path.dirname(external)]) {
    await symlink(target,linkPath)
    assert.equal((await recommend('Orbit')).target_id,null)
    await rm(linkPath)
  }
  const binary=await put(home,'Projects/Orbit/frames/master.blend')
  await truncate(binary,110*1024**2)
  const held=await recommend('Orbit')
  assert.equal(held.target_id,null)
  assert.equal(held.excluded.filter(e=>e.reason==='local_large_assets').length,2)
  await put(home,'Projects/Orbit/frames/.git/config')
  assert.equal((await recommend('Orbit')).target_id,null)
})

test('rolling windows use numeric host samples and actual recent calls, dropping expired limits',async t=>{
  const home=await isolated(t)
  const stack=await startYunnaStack({hostId:'local',homeDir:home,yunnaHome:home,port:0,watch:false,
    probes:{networkPricing:false,allowSystemHostProbe:false}})
  t.after(()=>stack.close())
  const attributes=hostWindows({primary:{window_minutes:300,used_percent:100,resets_at:now/1000+600,token:secret},
    secondary:{window_minutes:10080,used_percent:50,resets_at:now/1000-3600}})
  stack.hostDb.appendEventsBatch([10,720].map((age,i)=>({source_kind:'cli',source_app:'codex_cli',kind:'llm.call',
    session_id:'sample-'+i,ts_ms:now-age*60000,attrs:attributes})))
  const view = readFleetActivity(stack.hostDb.db,now,new Set(['codex_cloud']))
  assert.equal(view.rolling.codex.calls_5h,1)
  assert.equal(view.rolling.codex.calls_7d,2)
  assert.deepEqual(view.rolling.codex.windows,[{minutes:300,used_percent:100,reset_ms:now+600000}])
  assert.equal(view.rolling.claude,undefined)
  const legacy = new DatabaseSync(':memory:')
  t.after(() => legacy.close())
  legacy.exec(`CREATE TABLE sessions_view (origin_host,source_app,project_id,last_ms,state);
    CREATE TABLE trace_events (seq INTEGER PRIMARY KEY,origin_host,source_kind,source_app,kind,ts_ms,duration_ms,attrs_json);
    CREATE INDEX idx_te_source_ts ON trace_events(source_kind,ts_ms)`)
  const add = legacy.prepare("INSERT INTO trace_events (source_kind,source_app,kind,ts_ms,attrs_json) VALUES ('cli','codex_cli','llm.call',?,?)")
  add.run(now-1,JSON.stringify(attributes))
  add.run(now,'{"host_windows":')
  assert.deepEqual(readFleetActivity(legacy, now, new Set(['codex_cloud'])).rolling.codex.windows, view.rolling.codex.windows)
  add.run(now+1,'{"host_windows":[{"reset_ms":1e22,"minutes":30,"used_percent":0}]}')
  assert.deepEqual(readFleetActivity(legacy, now+1, new Set(['codex_cloud'])).rolling.codex.windows, [])
  clean(view)
})
