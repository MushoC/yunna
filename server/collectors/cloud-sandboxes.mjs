import { stat } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker, parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { boundedProbe } from './fleet-probe.mjs'

// A worker keeps the host's SQLite file and busy locks off the observer event loop.
function threadStats({ file, now }) {
  const db = new DatabaseSync(file, { readOnly:true, timeout:200 })
  try {
    const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(col=>col.name))
    const time = columns.has('updated_at_ms')
      ? columns.has('updated_at') ? 'COALESCE(updated_at_ms, updated_at*1000)' : 'updated_at_ms'
      : 'updated_at*1000'
    const active = columns.has('archived') ? 'COALESCE(archived,0)=0 AND' : ''
    const source = ['source','thread_source','originator'].filter(k=>columns.has(k))
    const match = source.map(k=>`lower(${k}) IN ('cloud','codex_cloud','codex-cloud')`).join(' OR ')
    const cloud = match ? 'COUNT(*) FILTER (WHERE ' + match + ')' : 'NULL'
    return db.prepare(`SELECT COUNT(*) AS recent_threads, ${cloud} AS cloud_threads FROM threads
      WHERE ${active} ${time} BETWEEN ? AND ?`).get(now - 600_000, now)
  } finally {
    db.close()
  }
}

if (parentPort && workerData?.query === 'yunna_threads') parentPort.postMessage(threadStats(workerData))

async function codexThreads(homeDir, now, signal) {
  const file = path.join(homeDir, '.codex', 'state_5.sqlite')
  const [db,wal,shm] = await Promise.all([file,file+'-wal',file+'-shm'].map(name=>stat(name,{throwIfNoEntry:false})))
  // Never let SQLite create a missing WAL sidecar in a host's state directory.
  if (!db?.isFile() || Boolean(wal) !== Boolean(shm)) return null
  signal.throwIfAborted()
  const uri = !wal && !shm ? pathToFileURL(file).href + '?mode=ro&immutable=1' : file
  const worker = new Worker(new URL(import.meta.url), {
    execArgv:[], workerData:{query:'yunna_threads', file:uri, now},
  })
  const stop = () => { void worker.terminate() }
  signal.addEventListener('abort',stop,{once:true})
  try {
    return await new Promise((resolve, reject)=>{
      worker.once('error', reject)
      worker.once('message', resolve)
      worker.once('exit', () => reject(new Error('threads_unavailable')))
    })
  } finally {
    signal.removeEventListener('abort',stop)
    stop()
  }
}

function agentStats(raw) {
  const data = JSON.parse(raw)
  const agents = Array.isArray(data) ? data : data?.agents ?? data?.sessions
  if (!Array.isArray(agents)) return null
  const active = agents.filter(a => /^(?:running|active|working|busy)$/i.test(a?.status ?? a?.state))
  return { active_agents:active.length, cloud_agents:active.filter(a => a.kind === 'cloud' || a.cloud === true).length }
}

export async function sandboxes({ setup, homeDir, now, run, timeout }) {
  const hosts = setup.catalog.filter(d => d.enabled && (d.id === 'codex_cloud' || d.id === 'claude_cloud'))
  return Promise.all(hosts.map(async ({id,label,host}) => {
    const node = { id, label, host, layer:'cloud', kind:'sandbox' }
    const claude = host === 'claude'
    const cli = (args,signal) => run(host, args, signal, { DISABLE_AUTOUPDATER:'1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1' })
    const probe = fn => boundedProbe(fn,Math.min(timeout,3000))
    const [help, review, activity] = await Promise.allSettled([
      probe(signal=>cli(claude ? ['--help'] : ['exec','--help'],signal)),
      claude ? probe(signal=>cli(['ultrareview','--help'],signal)) : null,
      probe(signal=>claude ? cli(['agents','--all','--json'],signal).then(agentStats) : codexThreads(homeDir,now,signal)),
    ])
    const text = help.status === 'fulfilled' ? help.value : ''
    const capabilities = {
      cloud:/--cloud(?![\w-])/.test(text), teleport:claude && /--teleport(?![\w-])/.test(text),
      ultrareview:claude && review.status === 'fulfilled' && /--json(?![\w-])/.test(review.value),
      environment:!claude && /--env(?![\w-])/.test(text),
    }
    return { ...node, online:capabilities.cloud, capabilities,
      activity:activity.status === 'fulfilled' ? activity.value : null }
  }))
}
