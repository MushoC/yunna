import { createHash } from 'node:crypto'
import { opendir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { writeFileAtomicAsync } from '../lib/fs-atomic.mjs'
import { boundedProbe, runCommand } from './fleet-probe.mjs'
import { PORTS } from './providers.mjs'

const DRIVE_TTL = 45 * 60_000
const numeric = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value
  : typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(+value) ? +value : null

function oneLine(text) {
  const line = text.trim()
  if (/[\r\n]/.test(line)) throw new Error('multiple_lines')
  const data = JSON.parse(line)
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid_object')
  return data
}

export function parseDriveQuota(text) {
  const data = JSON.parse(text)
  const quota = data?.storageQuota ?? data?.quota ?? data
  const total = numeric(quota?.limit ?? quota?.total ?? quota?.total_bytes)
  const free = numeric(quota?.free ?? quota?.free_bytes)
  const used = numeric(quota?.usage ?? quota?.used ?? quota?.used_bytes) ?? (total != null && free != null ? total - free : null)
  if (used == null || used < 0) throw new Error('quota_missing')
  return { used_bytes:used, total_bytes:total, free_bytes:free ?? (total == null ? null : Math.max(0,total-used)) }
}

// Cache failed checks too. Refreshing the board must not retry rate-limited APIs.
export async function driveQuota({ yunnaHome, drive = { remote: 'drive', client_id: null }, run = runCommand, now, timeout = 3000 }) {
  const remote = drive.remote ?? 'drive'
  if (typeof remote !== 'string' || !/^[a-zA-Z0-9][\w.-]{0,63}$/.test(remote)) return { online:false }
  const key = createHash('sha256').update(JSON.stringify([remote,drive.client_id])).digest('hex')
  const file = path.join(yunnaHome, 'drive-quota.json')
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'))
    if (saved?.key === key && now >= saved.checked_ms && now-saved.checked_ms < DRIVE_TTL) {
      return { online:saved.online === true, checked_ms:saved.checked_ms, cached:true,
        ...(saved.online ? parseDriveQuota(JSON.stringify(saved)) : {}) }
    }
  } catch (err) {
    if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) return { online:false }
  }
  const clientId = typeof drive.client_id === 'string' ? drive.client_id : null
  const commands = [
    ['rclone', ['about', remote + ':', '--json', '--ask-password=false'], clientId ? { RCLONE_DRIVE_CLIENT_ID:clientId } : {}],
    ['gws', ['drive','about','get','--params','{"fields":"storageQuota"}'], clientId ? { GOOGLE_WORKSPACE_CLI_CLIENT_ID:clientId } : {}],
    ['gdrive', ['readonly','quota'], {}],
  ]
  const result = { online:false, checked_ms:now }
  try {
    const quota = await boundedProbe(async signal => {
      for (const [bin,args,env] of commands) {
        signal.throwIfAborted()
        try {
          return parseDriveQuota(await run(bin,args,signal,env))
        } catch (err) {
          if (signal.aborted || /403|rate.limit|quota.exceeded/i.test(err?.message)) break
        }
      }
      return null
    }, Math.min(3000,timeout))
    if (quota) Object.assign(result, quota, { online:true })
  } catch (err) {
    if (err.message !== 'probe_timeout') throw err
  }
  try {
    await writeFileAtomicAsync(file,JSON.stringify({ key, ...result }))
  } catch (err) {
    return { ...result, cache_error:'drive_cache_unwritable' }
  }
  return result
}

async function images(folder, signal, depth = 0) {
  let count = 0
  for await (const file of await opendir(folder)) {
    signal.throwIfAborted()
    if (file.isDirectory() && depth < 8) count += await images(path.join(folder,file.name),signal,depth+1)
    if (file.isFile() && /\.(?:webp|png|jpe?g|avif|gif)$/i.test(file.name)) count++
  }
  return count
}

async function customProbe(slot, run, signal) {
  const argv = Array.isArray(slot.command) ? slot.command : [slot.command, ...(Array.isArray(slot.args) ? slot.args : [])]
  if (!argv.length || !argv.every(s=>typeof s === 'string' && !/[\r\n\0]/.test(s)) || !argv[0]) throw new Error('invalid_command')
  const record = oneLine(await run(argv[0], argv.slice(1), signal))
  const metrics = {}
  for (const key of ['balance','frozen','used','total','remaining','count']) {
    const n = numeric(record[key])
    if (n != null) metrics[key] = n
  }
  const status = ['ready','busy','offline','idle','error'].includes(record.status) ? record.status : null
  if (!status && !Object.keys(metrics).length && typeof record.online !== 'boolean') throw new Error('no_metrics')
  return { online:record.online !== false && !['offline','error'].includes(status), status, metrics }
}

export async function serviceNodes({ setup, homeDir, yunnaHome, now, run, timeout }) {
  const nodes = setup.catalog.filter(item => item.enabled && item.layer !== 'personal'
    && !['colab','flow','claude_cloud','codex_cloud'].includes(item.id))
  return Promise.all(nodes.map(async ({id,label,layer,host,detected})=>{
    const base = { id,label,layer,host }
    if (Object.hasOwn(PORTS,id)) return { ...base, kind:'port', online:false }
    if (id === 'cloudflare' || id === 'aws') return { ...base, kind:'egress', online:detected }
    if (id === 'drive') {
      const quota = await driveQuota({ yunnaHome, drive:setup.local.drive ?? {}, run, now, timeout })
      return { ...base, kind:'storage', ...quota }
    }
    const kind = id === 'codex_images' ? 'images' : id === 'tripo' ? 'tripo' : host ? 'extension' : 'custom'
    try {
      const state = await boundedProbe(async signal=>{
        if (kind === 'images') return { online:true, count:await images(path.join(homeDir,'.codex','generated_images'),signal) }
        if (kind === 'tripo') {
          const data = JSON.parse(await run('tripo',['whoami','--json'],signal))
          const account = data?.data ?? data
          const balance = numeric(account?.balance), frozen = numeric(account?.frozen)
          if (balance == null) throw new Error('invalid_balance')
          return { online:true, balance, frozen }
        }
        const slot = setup.commands.get(id)
        return slot ? customProbe(slot,run,signal) : { online:detected }
      }, Math.min(3000,timeout))
      return { ...base, kind, ...state }
    } catch (err) {
      return { ...base, kind, online:false, reason:err.message === 'probe_timeout' ? 'timeout' : 'unavailable' }
    }
  }))
}
