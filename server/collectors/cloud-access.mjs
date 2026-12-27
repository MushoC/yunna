// Presence and capability checks only. The observer never runs a job or creates a conversation.
import { constants } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { conversationEndpoint } from '../lib/cloud-binding.mjs'
import { boundedProbe, runCommand } from './fleet-probe.mjs'

export async function installed(name, env, homeDir) {
  const dirs = [...new Set([...(env.PATH ?? '').split(path.delimiter), path.join(homeDir, '.local', 'bin')].filter(Boolean))]
  const names = process.platform === 'win32' ? [name + '.exe', name + '.cmd'] : [name]
  for (const dir of dirs) {
    for (const candidate of names) {
      try {
        const file = path.join(dir, candidate)
        await access(file, constants.X_OK)
        if ((await stat(file)).isFile()) return true
      } catch (err) {
        if (!['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR'].includes(err.code)) throw err
      }
    }
  }
  return false
}

async function hasPlugin(home, name) {
  const info = await stat(path.join(home, '.gemini', 'config', 'plugins', name), { throwIfNoEntry: false })
  return info?.isDirectory() ?? false
}

async function configured(file, client) {
  try {
    const text = await readFile(file, 'utf8')
    if (client === 'claude') {
      return Object.values(JSON.parse(text)?.mcpServers ?? {}).some(value =>
        value?.disabled !== true && [value?.command, ...(Array.isArray(value?.args) ? value.args : [])]
          .some(s => typeof s === 'string' && /(?:^|[/\\])yunna-agy-bridge(?:\.mjs)?$/.test(s)))
    }
    return text.split(/(?=^\s*\[)/m).some(block => /^\s*\[mcp_servers\./m.test(block)
      && !/^\s*enabled\s*=\s*false/m.test(block)
      && /^\s*(?:command|args)\s*=.*["'/\\]yunna-agy-bridge(?:\.mjs)?['"]/m.test(block))
  } catch (err) {
    if (err.code === 'ENOENT') return false
    return null
  }
}

export function languageServerOnline(env) {
  const endpoint = conversationEndpoint(env)
  if (!endpoint) return Promise.resolve(false)
  return new Promise(resolve => {
    const socket = createConnection({ host: endpoint.hostname.replace(/[[\]]/g, ''), port: Number(endpoint.port) })
    const finish = ok => { socket.destroy(); resolve(ok) }
    socket.setTimeout(500)
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.once('timeout', () => finish(false))
  })
}

export async function inspectCloudAccess({ homeDir = os.homedir(), env = process.env, run = runCommand, pools = ['colab', 'flow'] } = {}) {
  const names = [...(pools.includes('colab') ? ['colab'] : []), ...(pools.includes('flow') ? ['gflow'] : []), 'agy', 'claude', 'codex', 'yunna-agy-bridge']
  const checks = await Promise.allSettled([
    ...names.map(name => installed(name, env, homeDir)),
    pools.includes('colab') && hasPlugin(homeDir, 'google-colab'),
    pools.includes('flow') && hasPlugin(homeDir, 'antigravity-flow'), languageServerOnline(env),
    configured(path.join(homeDir, '.claude.json'), 'claude'),
    configured(path.join(homeDir, '.codex', 'config.toml'), 'codex'),
  ])
  const values = checks.map(r => r.status === 'fulfilled' ? r.value : null)
  const cli = Object.fromEntries(names.map((name, i) => [name, values[i]]))
  let profile = null
  if (cli.colab) {
    try {
      const help = await boundedProbe(signal => run('colab', ['--help'], signal), 1500)
      profile = /(?:^|[\s,])-a(?:[\s,]|$)/m.test(help.replace(/\x1b\[[\d;]*m/g, ''))
    } catch (err) {
      if (err.code === 'ENOENT') cli.colab = false
    }
  }
  const [colab, flow, online, claude, codex] = values.slice(names.length)
  return {
    cli, colab_profile_supported: profile, plugins: { colab, flow }, ls_online: online,
    configured: { claude, codex },
  }
}
