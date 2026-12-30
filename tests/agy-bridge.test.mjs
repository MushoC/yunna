import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { runBridgeTool } from '../bin/yunna-agy-bridge.mjs'
import { inspectCloudAccess } from '../server/collectors/cloud-access.mjs'
import { readCloudQuota } from '../server/collectors/cloud-quota.mjs'
import { API_PATHS, API_ROUTES } from '../server/contracts/api-contract.mjs'
import { BRIDGE_NAMES, BRIDGE_TOOLS } from '../server/contracts/recall-tools.mjs'
import { createFleet } from '../server/fleet.mjs'
import { startYunnaStack } from '../server/index.mjs'
import { boundCommand, cloudBinding, publicBinding } from '../server/lib/cloud-binding.mjs'
import { redactEgressJson, redactEgressText } from '../server/lib/egress-redact.mjs'
import { callRecallTool, RECALL_TOOLS } from '../server/recall-mcp.mjs'

const mail = 'studio+render@example.org'
const secret = ['sk', 'proj', 'aaabbbcccdddeeefffggghhhiii'].join('-')
const csrf = 'local-fake-session-value'
const profiles = { colab: { profile: 'lab' }, flow: { profile: 'studio' } }
const flowArgs = { prompt: 'A paper windmill in a spring garden', max_credits: 24 }
const usage = (amount, active = 0) => `Current balance: ${amount} compute units\nUsage rate: ${active}.00/hr\nActive assignments: ${active}`
const sessions = '[colab] No active sessions found on server.'
const flow = n => `Google account: ${mail}\nCredits: ${n}`
const clean = data => {
  for (const value of [mail, secret, csrf]) assert.ok(!JSON.stringify(data).includes(value), 'private value escaped')
}

async function setup(t, initial = { binding: profiles }) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'yunna-bridge-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const ledger = path.join(home, 'cloud-quota-ledger.json')
  const script = path.join(home, 'train example.py')
  await writeFile(script, 'print(2 + 2)\n')
  await writeFile(ledger, JSON.stringify(initial))
  const traces = []
  const options = {
    homeDir: home, yunnaHome: home, env: { ANTIGRAVITY_CSRF_TOKEN: csrf },
    pollMs: 1, execute: async () => 'ok',
    request: async (url, opts) => {
      traces.push({ url, body: JSON.parse(opts.body) })
      return Response.json({ ingested_events: 1 })
    },
  }
  return { home, script, ledger, options, traces, read: async () => JSON.parse(await readFile(ledger, 'utf8')) }
}

test('fixed bindings produce provider-specific argv and protect addresses, account names, CSRF and CLI output', () => {
  const adc = cloudBinding('colab', { colab: { binding: { auth: 'adc' } } })
  const oauth2 = cloudBinding('colab', { colab: { binding: { auth: 'oauth2' } } })
  const lab = cloudBinding('colab', { binding: profiles })
  const account = cloudBinding('flow', { flow: { binding: { profile: mail } } })
  assert.deepEqual(boundCommand('colab', adc, 'usage'), ['colab', ['--auth=adc', 'usage']])
  assert.deepEqual(boundCommand('colab', oauth2, 'usage'), ['colab', ['--auth=oauth2', 'usage']])
  assert.deepEqual(boundCommand('colab', lab, 'sessions'), ['colab', ['-a', 'lab', 'sessions']])
  assert.deepEqual(boundCommand('flow', account, 'credits'), ['gflow', ['credits', 'user', '--profile', mail]])
  assert.equal(publicBinding(account).profile, '[REDACTED_EMAIL]')
  assert.equal(cloudBinding('flow', {}).mode, 'unbound')
  for (const binding of [{ profile: '--other' }, { profile: secret }, { auth: 'adc', profile: 'lab' }, { profile: '' }]) {
    assert.equal(cloudBinding('colab', { colab: { binding } }).mode, 'invalid')
  }
  assert.equal(cloudBinding('flow', { binding: profiles, flow: { binding: profiles.flow } }).mode, 'invalid')
  const scrub = redactEgressJson({ email: mail, 'x-antigravity-csrf-token': csrf, token: secret, stdout: 'value ' + csrf }, [csrf])
  clean(scrub.value)
  const text = redactEgressText(`account=${mail} token=${csrf} ${secret}`)
  clean(text)
  clean(redactEgressText('access_token=Bearer ' + csrf + ' "refresh_token": "' + csrf + '"'))
  assert.equal(publicBinding({ profile: 'account@local' }).profile, '[REDACTED_EMAIL]')
  assert.match(text.text, /REDACTED_EMAIL/)
  assert.equal(redactEgressText(text.text).text, text.text)
})

test('direct Colab jobs bind every command, always verify live capacity in preflight and always verify VM teardown', async t => {
  const { home, script, options, traces, read, ledger } = await setup(t)
  const probeCfg = path.join(home, 'colab-probe-sessions.json')
  const argv = []
  let busy = false
  let busyAfterRun = false
  const run = async (file, args) => {
    argv.push([file, ...args])
    return args.at(-1) === 'sessions' ? sessions : usage(730, Number(busy))
  }
  const execute = async (file, args) => {
    argv.push([file, ...args])
    if (busyAfterRun) busy = true
    return { stdout: [secret, mail, csrf], token: 'private' }
  }
  const job = () => runBridgeTool(BRIDGE_NAMES.colab, { script, gpu: 'L4' }, { ...options, run, execute })
  const result = await job()
  assert.equal(result.ok, true)
  assert.equal(result.postflight_confirmed, true)
  assert.equal(result.preflight_skipped, false)
  assert.equal(result.active_sessions, 0)
  assert.equal(result.otlp_written, true)
  const probes = [['colab','-a','lab','usage'], ['colab','-a','lab','--config',probeCfg,'sessions']]
  assert.deepEqual(argv.splice(0), [...probes, ['colab','-a','lab','run','--gpu','L4',script], ...probes])
  clean(result)
  assert.equal((await job()).preflight_skipped, false)
  assert.deepEqual(argv.splice(0), [...probes, ['colab','-a','lab','run','--gpu','L4',script], ...probes])
  const data = await read()
  assert.equal(data.colab.balance_ccu, 730)
  data.binding.colab = { auth: 'adc' }
  await writeFile(ledger, JSON.stringify(data))
  assert.equal((await job()).preflight_skipped, false)
  assert.ok(argv.splice(0).every(c => c[1] === '--auth=adc' && !c.includes('--keep')))
  busyAfterRun = true
  const unconfirmed = await job()
  busyAfterRun = false
  assert.equal(unconfirmed.code, 'POSTFLIGHT_FAILED')
  assert.equal(unconfirmed.active_sessions, 1)
  assert.equal(unconfirmed.postflight_confirmed, false)
  assert.equal((await job()).code, 'COLAB_BUSY')
  assert.equal(traces.length, 4)
  assert.equal(traces[0].url, 'http://127.0.0.1:18900' + API_PATHS.otlpTraces)
  clean(traces)
})

test('Colab bridge refuses execution when a concurrent busy commit invalidates an in-flight idle preflight', async t => {
  const { home, script, options, read } = await setup(t)
  const t4Line = '[?] synth-t4-02 | Hardware: T4 | Shape: High-RAM | Variant: GPU'
  const gate = Promise.withResolvers()
  let executed = 0
  const staleJob = runBridgeTool(BRIDGE_NAMES.colab, { script, gpu: 'L4' }, {
    ...options,
    run: async (_file, args) => {
      await gate.promise
      return args.at(-1) === 'sessions' ? sessions : usage(730, 0)
    },
    execute: async () => { executed++; return 'should-not-run' },
  })
  // Concurrent observer commits a busy Colab session while staleJob preflight is in flight.
  const { readCloudQuota } = await import('../server/collectors/cloud-quota.mjs')
  await readCloudQuota({
    yunnaHome: home, now: Date.now(), only: 'colab', refresh: true,
    run: async (_file, args) => args.at(-1) === 'sessions' ? t4Line : usage(725, 1),
  })
  gate.resolve()
  const res = await staleJob
  assert.equal(res.ok, false)
  assert.equal(res.code, 'COLAB_BUSY')
  assert.equal(executed, 0)
  assert.equal((await read()).colab.active_sessions, 1)
})

test('Flow passes a hard cap and literal prompt, records spend and invalidates a failed postflight', async t => {
  const { options, read, traces } = await setup(t)
  const argv = []
  const values = [952, 932, 916]
  const run = async (file, args) => {
    argv.push([file, ...args])
    if (!values.length) throw new Error(secret)
    return flow(values.shift())
  }
  const execute = async (file, args) => {
    argv.push([file, ...args])
    return `artifact 1 ${mail} ${secret} ${csrf}`
  }
  const job = (params = {}) => runBridgeTool(BRIDGE_NAMES.flow, { ...flowArgs, ...params }, { ...options, run, execute })
  const initial = await job()
  assert.equal(initial.observed_spend, 20)
  assert.equal(initial.code, 'COMPLETED')
  const probe = ['gflow','credits','user','--profile','studio']
  assert.deepEqual(argv.splice(0), [probe, ['gflow','video','generate','--profile','studio','--max-credits','24','--json','--',flowArgs.prompt], probe])
  assert.equal((await read()).flow.balance_credits, 932)
  assert.equal((await job({ prompt: '--no-max-credits' })).preflight_skipped, true)
  assert.deepEqual(argv.at(-2).slice(-2), ['--', '--no-max-credits'])
  assert.equal(argv.splice(0).length, 2)
  assert.equal((await job()).code, 'POSTFLIGHT_FAILED')
  assert.equal((await read()).flow.invalidated, true)
  assert.equal((await job()).code, 'PREFLIGHT_FAILED')
  assert.equal(traces.length, 3)
  clean([initial,traces])
})

test('missing bindings, invalid job controls, an offline LS and an absent plugin never launch work', async t => {
  const { options, script, traces } = await setup(t, {})
  let calls = 0
  const opts = { ...options, run: async () => { calls++; return flow(945) }, execute: async () => { calls++ } }
  assert.equal((await runBridgeTool(BRIDGE_NAMES.flow, flowArgs, opts)).code, 'BINDING_REQUIRED')
  for (const args of [{ ...flowArgs, max_credits: 0 }, { ...flowArgs, profile: 'other' }, { prompt: 'hello' }, { ...flowArgs, max_credits: 0.5 }]) {
    assert.equal((await runBridgeTool(BRIDGE_NAMES.flow, args, opts)).code, 'INVALID_ARGUMENTS')
  }
  assert.equal((await runBridgeTool(BRIDGE_NAMES.colab, { script, keep: true }, opts)).code, 'INVALID_ARGUMENTS')
  const args = { ...flowArgs, provider:'flow', operation:'scenes' }
  for (const address of ['', 'remote.example.org:1234', '127.0.0.1:0']) {
    const res = await runBridgeTool(BRIDGE_NAMES.relay, args, { ...opts, env: { ...opts.env, ANTIGRAVITY_LS_ADDRESS:address } })
    assert.equal(res.code, 'ANTIGRAVITY_OFFLINE')
    assert.match(res.message, /启动 Antigravity/)
    clean(res)
  }
  assert.equal(calls, 0)
  assert.equal(traces.length, 0)
})

test('CLI errors still settle, OTLP errors preserve the outcome and a concurrent binding edit is not overwritten', async t => {
  const { script, options, ledger, read, traces } = await setup(t)
  const run = async () => flow(948)
  const failed = await runBridgeTool(BRIDGE_NAMES.flow, flowArgs, {
    ...options, run, execute: async () => { throw new Error(secret) },
  })
  assert.equal(failed.code, 'CLI_FAILED')
  assert.equal(failed.postflight_confirmed, true)
  assert.equal(traces[0].body.resourceSpans[0].scopeSpans[0].spans[0].status.code, 2)
  const notTraced = await runBridgeTool(BRIDGE_NAMES.flow, flowArgs, {
    ...options, run, request: async () => { throw new Error(mail) },
  })
  assert.equal(notTraced.code, 'OTLP_WRITE_FAILED')
  assert.equal(notTraced.postflight_confirmed, true)
  assert.equal(notTraced.output, 'ok')
  const swapped = await runBridgeTool(BRIDGE_NAMES.flow, flowArgs, {
    ...options, run: async (bin,args) => { assert.equal(args.at(-1),'studio'); return flow(932) },
    execute: async () => {
      await writeFile(ledger, JSON.stringify({ binding: { flow: { profile: 'other' } }, flow: { balance_credits: 700 } }))
      return 'sent'
    },
  })
  assert.equal(swapped.ledger_error,'binding_changed')
  assert.equal(swapped.code, 'POSTFLIGHT_FAILED')
  assert.equal((await read()).flow.balance_credits, 700)
  let ranWhenRaised = 0
  await writeFile(ledger, JSON.stringify({ colab: { binding: { auth: 'oauth2' }, safe_watermark: 50, invalidated: true } }))
  const raised = await runBridgeTool(BRIDGE_NAMES.colab, { script }, {
    ...options,
    run: async (_bin, args) => {
      if (args.at(-1) === 'usage') {
        const cur = await read()
        cur.colab.safe_watermark = 600
        await writeFile(ledger, JSON.stringify(cur))
        return usage(482)
      }
      return sessions
    },
    execute: async () => { ranWhenRaised++; return 'should-not-run' },
  })
  assert.equal(raised.code, 'QUOTA_LOW')
  assert.equal(ranWhenRaised, 0)
  assert.equal((await read()).colab.safe_watermark, 600)
  clean([failed,notTraced,swapped,raised,traces])
})

async function mockAntigravity(t, pending = 'RUN_STATE_RUNNING') {
  const calls = []
  const server = http.createServer(async (req, res) => {
    let data = ''
    for await (const chunk of req) data += chunk
    calls.push({ url:req.url, headers:req.headers, body:JSON.parse(data) })
    const create = req.url.endsWith('/CreateConversation')
    const running = create || calls.length % 3 === 2
    const conversation = { id:'local-id', state:{ runState:running ? pending : 'RUN_STATE_IDLE', summary: secret } }
    res.writeHead(200, {'content-type':'application/json'})
    res.end(JSON.stringify(create?{conversation}:conversation))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return { address:'127.0.0.1:'+server.address().port, calls }
}

test('Connect HTTP+JSON relay awaits idle, enforces profile instructions, posts sanitized resource spans to real Yunna', async t => {
  const { home, script, options, read } = await setup(t)
  const { address, calls } = await mockAntigravity(t)
  const stack = await startYunnaStack({
    hostId:'bridge', homeDir:home, yunnaHome:home, port:0, watch:false,
    probes:{networkPricing:false,allowSystemHostProbe:false},
  })
  t.after(() => stack.close())
  const env = { ...options.env, YUNNA_PORT: new URL(stack.endpoint.url).port, ANTIGRAVITY_LS_ADDRESS:address }
  const job = { ...flowArgs, provider:'flow', operation:'characters', prompt:`a character sheet ${secret} ${mail} ${csrf}` }
  const callsAtCheck = []
  const run = async (file, args) => {
    callsAtCheck.push(calls.length)
    if (file === 'colab') return args.at(-1) === 'usage' ? usage(485) : sessions
    return flow(calls.length === 0 ? 875 : 855)
  }
  const opts = { ...options, run, env, request:fetch }
  assert.equal((await runBridgeTool(BRIDGE_NAMES.relay, job, opts)).code,'ANTIGRAVITY_PLUGIN_MISSING')
  for (const name of ['antigravity-flow','google-colab']) {
    await mkdir(path.join(home,'.gemini','config','plugins',name),{ recursive:true })
  }
  const result = await runBridgeTool(BRIDGE_NAMES.relay, job, opts)
  assert.equal(result.code,'RELAY_IDLE')
  assert.equal(result.artifact_verified,false)
  assert.equal(result.conversation_id,'local-id')
  assert.equal(result.observed_spend,20)
  assert.equal(result.otlp_written,true)
  assert.equal(result.route_mode,'antigravity_relay')
  assert.deepEqual(callsAtCheck,[0,3])
  const prefix='/product.v1.ConversationService/'
  assert.deepEqual(calls.map(c=>c.url),[prefix+'CreateConversation',prefix+'GetConversation',prefix+'GetConversation'])
  for (const call of calls) {
    assert.equal(call.headers['connect-protocol-version'],'1')
    assert.equal(call.headers['x-antigravity-csrf-token'],csrf)
    clean(call.body)
  }
  assert.deepEqual(calls[1].body,{conversationId:'local-id'})
  const text=calls[0].body.prompt[0].text
  for(const part of ['antigravity-flow','characters','[BOUND_PROFILE]','--max-credits 24','不得切换账号']) assert.ok(text.includes(part),part)
  assert.ok(!text.includes('"studio"'), 'private profile name must not leak into relay prompt')
  assert.equal((await read()).flow.balance_credits,855)
  const colab = await runBridgeTool(BRIDGE_NAMES.relay,{provider:'colab',script,gpu:'T4'},opts)
  assert.equal(colab.code,'RELAY_IDLE')
  assert.match(calls[3].body.prompt[0].text,/google-colab.*-a.*run.*禁止 --keep/)
  assert.equal(colab.active_sessions,0)
  assert.equal(colab.postflight_confirmed,true)
  await writeFile(path.join(home, 'cloud-quota-ledger.json'), JSON.stringify({ colab: { binding: { auth: 'oauth2' } } }))
  const colabOauth = await runBridgeTool(BRIDGE_NAMES.relay,{provider:'colab',script,gpu:'T4'},opts)
  assert.equal(colabOauth.code,'RELAY_IDLE')
  assert.match(calls[6].body.prompt[0].text,/google-colab.*--auth=oauth2 run.*禁止 --keep/)
  assert.equal(colabOauth.postflight_confirmed,true)
  const events = stack.hostDb.db.prepare("SELECT * FROM trace_events WHERE kind = 'bridge.consumption' ORDER BY seq").all()
  assert.equal(events.length,3)
  const attrs=JSON.parse(events[0].attrs_json)
  assert.equal(attrs['bridge.observed_spend'],20)
  assert.equal(attrs['bridge.postflight_confirmed'],true)
  assert.equal(events[0].trace_id,result.trace_id)
  assert.ok(!JSON.stringify(events).includes('character sheet'))
  clean([events,colab,result])
})

test('cancelled relay waits for idle before postflight and still writes its span', async t => {
  const { home, options, traces } = await setup(t)
  const { address, calls } = await mockAntigravity(t, 'RUN_STATE_CANCELLING')
  await mkdir(path.join(home, '.gemini', 'config', 'plugins', 'antigravity-flow'), { recursive: true })
  const checks = []
  const result = await runBridgeTool(BRIDGE_NAMES.relay, { ...flowArgs, provider: 'flow', operation: 'tools' }, {
    ...options, env: { ...options.env, ANTIGRAVITY_LS_ADDRESS: address },
    run: async () => { checks.push(calls.length); return flow(840) },
    request: (url, opts) => String(url).endsWith(API_PATHS.otlpTraces) ? options.request(url, opts) : fetch(url, opts),
  })
  assert.deepEqual(checks, [0, 3])
  assert.equal(result.code, 'ANTIGRAVITY_CANCELLED')
  assert.equal(result.ok, false)
  assert.equal(result.postflight_confirmed, true)
  assert.equal(result.otlp_written, true)
  clean([result, traces])
})

test('binding diagnostics separate CLI presence, supported switches, plugin, configured clients and live LS', async t => {
  const { home, options } = await setup(t)
  const { address } = await mockAntigravity(t)
  const bin=path.join(home,'bin')
  await mkdir(bin)
  for(const name of ['gflow','colab','agy','codex','claude','yunna-agy-bridge']) {
    await writeFile(path.join(bin,name+(process.platform==='win32'?'.exe':'')),'fixture',{mode:0o755})
  }
  await mkdir(path.join(home,'.gemini','config','plugins','google-colab'),{recursive:true})
  await mkdir(path.join(home,'.codex'))
  await writeFile(path.join(home,'.claude.json'),JSON.stringify({mcpServers:{yunna:{command:'yunna-agy-bridge'}},email:mail}))
  await writeFile(path.join(home,'.codex','config.toml'),'[mcp_servers.yunna]\ncommand="yunna-agy-bridge"\n')
  const env={ ...options.env, PATH:bin, ANTIGRAVITY_LS_ADDRESS:address }
  const health=await inspectCloudAccess({env,homeDir:home,run:async ()=>'--auth <oauth2|adc>'})
  assert.ok(health.cli.colab && health.cli.gflow && health.cli.agy)
  assert.equal(health.ls_online,true)
  assert.equal(health.colab_profile_supported,false)
  assert.deepEqual(health.plugins,{colab:true,flow:false})
  assert.deepEqual(health.configured,{claude:true,codex:true})
  clean(health)
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ enabled_providers: { colab: true, flow: true } }))
  const probe=createFleet({
    homeDir:home,yunnaHome:home,platform:'linux',probeAccess:async()=>health,
    probeTailscale:async()=>({peers:[]}),run:async (file,args)=>file==='gflow'?flow(1500):args.at(-1)==='usage'?usage(750):sessions,
  })
  const snapshot=await probe()
  assert.equal(snapshot.pools[0].binding.status,'unsupported')
  assert.equal(snapshot.pools[1].binding.status,'ready')
  clean(snapshot)
})

test('Recall suggests both bridge lanes without registering or executing the separate tools', async t => {
  const { home }=await setup(t)
  const {pools}=await readCloudQuota({yunnaHome:home,now:Date.now(),run:async(file,argv)=>
    file==='gflow'?flow(1999):argv.at(-1)==='usage'?usage(723):sessions})
  for(const pool of pools)pool.binding.status='ready'
  const snapshot={pools,devices:[],observed_ms:Date.now(),access:{ls_online:true,plugins:{flow:true}}}
  const suggest=async args=>(await callRecallTool('yunna_recommend_compute',args,{probeFleet:async()=>snapshot})).structuredContent
  for(const tool of BRIDGE_TOOLS){
    assert.equal(tool.annotations.readOnlyHint,false)
    assert.ok(!RECALL_TOOLS.some(t=>t.name===tool.name))
    assert.equal((await callRecallTool(tool.name,flowArgs)).isError,true)
  }
  assert.ok(!API_ROUTES.some(r=>r.id.startsWith('bridge.')))
  const video=await suggest({workload:'veo_video'})
  assert.equal(video.route_mode,'direct_cli')
  assert.equal(video.bridge.tool,BRIDGE_NAMES.flow)
  assert.equal((await suggest({workload:'cuda_12g'})).bridge.tool,BRIDGE_NAMES.colab)
  for(const flow_operation of ['scenes','characters','tools']){
    const relay=await suggest({workload:'veo_video',flow_operation})
    assert.equal(relay.route_mode,'antigravity_relay')
    assert.equal(relay.bridge.tool,BRIDGE_NAMES.relay)
    assert.equal(relay.bridge.arguments.operation,flow_operation)
    assert.equal(relay.bridge.ready,true)
  }
  snapshot.devices.push({id:'mini',os:'macos',online:true,local:true,ram_free_gb:32,ram_total_gb:48,processes:[],releases:[]})
  const local=await suggest({workload:'cpu_build'})
  assert.equal(local.route_mode,'local_host')
  assert.equal(local.bridge,null)
})

test('the standalone executable serves JSON-RPC over stdio and reports an offline relay from CLI', async t => {
  const {home}=await setup(t)
  const env={...process.env,YUNNA_HOME:home,ANTIGRAVITY_LS_ADDRESS:'',ANTIGRAVITY_CSRF_TOKEN:''}
  const exec=promisify(execFile)
  const args={...flowArgs,provider:'flow',operation:'tools'}
  const rpc = exec(process.execPath,['bin/yunna-agy-bridge.mjs','--stdio'],{env})
  rpc.child.stdin.end([
    {id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}},
    {method:'notifications/initialized'},
    {id:2,method:'tools/list'},
    {id:3,method:'tools/call',params:{name:BRIDGE_NAMES.relay,arguments:args}},
  ].map(r=>JSON.stringify({jsonrpc:'2.0',...r})).join('\n')+'\n')
  const results=(await rpc).stdout.trim().split('\n').map(line=>JSON.parse(line).result)
  assert.equal(results[0].serverInfo.name,'yunna-agy-bridge')
  assert.deepEqual(results[1].tools.map(t=>t.name),Object.values(BRIDGE_NAMES))
  assert.equal(results[2].structuredContent.code,'ANTIGRAVITY_OFFLINE')
  assert.equal(results[2].isError,true)
  await assert.rejects(exec(process.execPath,['bin/yunna-agy-bridge.mjs',BRIDGE_NAMES.relay,JSON.stringify(args)],{env}),
    err=>err.code===1 && JSON.parse(err.stdout).code==='ANTIGRAVITY_OFFLINE')
})
