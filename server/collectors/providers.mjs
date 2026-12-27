// The setup catalog only checks local names. No host CLI, quota, git or remote probes here.
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { redactEgressJson, redactEgressText } from '../lib/egress-redact.mjs'
import { installed } from './cloud-access.mjs'

export const PORTS = {
  github: 'GitHub', gitee: 'Gitee', cnb: 'CNB', gitcode: 'GitCode', gitlab: 'GitLab',
}
const builtins = [
  ['claude_cloud', 'Claude Cloud VM', 'cloud', 'claude'],
  ['claude_worktrees', 'Claude Worktree', 'personal', 'claude'],
  ['codex_cloud', 'Codex Cloud VM', 'cloud', 'codex'],
  ['codex_images', 'Codex 生图', 'studio', 'codex'],
  ['codex_worktrees', 'Codex Worktree', 'personal', 'codex'],
  ['colab', 'Google Colab', 'cloud', 'antigravity'],
  ['drive', 'Google Drive', 'cloud', 'antigravity'],
  ['flow', 'Google Flow', 'studio', 'antigravity'],
  ['cloudflare', 'Cloudflare', 'cloud', 'antigravity'],
  ['aws', 'AWS', 'cloud'],
  ['tripo', 'Tripo 3D', 'studio'],
  ...Object.entries(PORTS).map(([id, label]) => [id, label, 'cloud']),
]
const idPattern = /^[a-z][a-z0-9_-]{0,47}$/
const builtInIds = new Set([...builtins.map(([id]) => id), 'pixellab', 'nano_banana', 'constructor', 'prototype'])

export function customNodes(items) {
  const nodes = new Map()
  if (!Array.isArray(items)) return []
  for (const item of items) {
    if (typeof item?.id !== 'string' || !idPattern.test(item.id) || builtInIds.has(item.id) || item.id.startsWith('extension_')) continue
    if (!['studio', 'cloud'].includes(item.layer)) continue
    const label = typeof item.label === 'string' ? item.label.trim() : item.id
    if (!label || label.length > 48 || /[\u0000-\u001f]/.test(label) || redactEgressText(label).total) continue
    nodes.set(item.id, { id: item.id, label, layer: item.layer })
  }
  return [...nodes.values()]
}

export function providerFlags(value) {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([k, v]) => idPattern.test(k) && typeof v === 'boolean'))
}

// Only decode object keys. Values (including credentials and command arguments) are skipped byte by byte.
async function extensionKeys(file) {
  const keys = new Set()
  const stack = []
  let quoted = false, escaped = false, capture = false, key = '', pending = '', prev = 0
  try {
    for await (const chunk of createReadStream(file, { end: 4 * 1024 * 1024 - 1 })) {
      for (const byte of chunk) {
        if (quoted) {
          if (escaped) escaped = false
          else if (byte === 92) escaped = true
          else if (byte === 34) {
            quoted = false
            if (capture) pending = key
            prev = byte
          } else if (capture && key.length < 128) key += String.fromCharCode(byte)
          continue
        }
        if (byte <= 32) continue
        if (byte === 34) {
          quoted = true
          capture = stack.at(-1)?.object && (prev === 123 || prev === 44)
          key = ''
        } else if (byte === 123 || byte === 91) {
          stack.push({ object: byte === 123, name: prev === 58 ? pending : '' })
        } else if (byte === 125 || byte === 93) stack.pop()
        else if (byte === 58 && prev === 34 && capture) {
          const parent = stack.at(-1)?.name
          if (parent === 'mcpServers' || parent === 'enabledPlugins') keys.add(pending.split('@')[0])
          if (/pixel[-_]?lab|nano[-_]?banana/i.test(pending)) keys.add(/pixel[-_]?lab/i.test(pending) ? 'pixellab' : 'nano_banana')
        }
        prev = byte
      }
    }
  } catch (err) {
    if (!['ENOENT','ENOTDIR','EACCES','EPERM','EISDIR'].includes(err.code)) throw err
  }
  return [...keys]
}

async function localJson(file) {
  try {
    const data = JSON.parse(await readFile(file, 'utf8'))
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch (err) {
    return err.code === 'ENOENT' ? {} : { invalid: true }
  }
}

async function present(dir) {
  try { return Boolean((await stat(dir, { throwIfNoEntry: false }))?.isDirectory()) }
  catch (err) {
    if (!['ENOTDIR','EACCES','EPERM'].includes(err.code)) throw err
    return false
  }
}

export async function setupCollectors(registry, homeDir, flags) {
  return Promise.all(registry.list().map(async plugin => {
    const roots = await Promise.all((plugin.defaultPaths?.(homeDir) ?? []).map(async root => ({
      label: root.label, path: root.label, exists: await present(root.path), recentFiles: null,
    })))
    const found = roots.some(r => r.exists)
    return {
      id: plugin.id, name: plugin.name, vendor: plugin.vendor, kind: plugin.kind,
      source_app: plugin.sourceApp ?? plugin.id, description: plugin.description ?? '',
      found, enabled: flags?.[plugin.id] ?? found, roots,
    }
  }))
}

export async function providerSetup({ yunnaHome, homeDir, config = null, env = process.env }) {
  const names = ['claude', 'codex', 'agy', 'colab', 'gflow', 'rclone', 'gws', 'gdrive', 'tripo', 'cf', 'wrangler', 'aws', 'gh', 'glab']
  const [settings, local, claude, plugins, paths, dirs] = await Promise.all([
    config ?? localJson(path.join(yunnaHome, 'config.json')),
    localJson(path.join(yunnaHome, 'providers.json')),
    extensionKeys(path.join(homeDir, '.claude.json')),
    extensionKeys(path.join(homeDir, '.claude', 'settings.json')),
    Promise.all(names.map(name => installed(name, env, homeDir))),
    Promise.all(['.claude/worktrees','.codex/worktrees','.codex/generated_images',
      '.gemini/config/plugins/google-colab','.gemini/config/plugins/antigravity-flow',
      '.gemini/config/plugins/cloudflare','.gemini/config/plugins/gdrive'].map(d => present(path.join(homeDir, d)))),
  ])
  const cli = Object.fromEntries(names.map((name, i) => [name, paths[i]]))
  const found = {
    claude_cloud: cli.claude, codex_cloud: cli.codex,
    claude_worktrees: dirs[0], codex_worktrees: dirs[1], codex_images: dirs[2],
    colab: cli.colab || dirs[3], flow: cli.gflow || dirs[4], tripo: cli.tripo,
    cloudflare: cli.cf || cli.wrangler || dirs[5], aws: cli.aws, github: cli.gh, gitlab: cli.glab,
    drive: cli.rclone || cli.gws || cli.gdrive || dirs[6],
  }
  const definitions = new Map(builtins.map(([id, label, layer, host]) => [id, {
    id, label, layer, host, independent: !host || id === 'cloudflare', detected: Boolean(found[id]),
  }]))
  for (const label of new Set([...claude, ...plugins])) {
    const key = label.toLowerCase()
    const id = /pixel[-_]?lab/.test(key) ? 'pixellab' : /nano[-_]?banana/.test(key) ? 'nano_banana'
      : /tripo/.test(key) ? 'tripo' : 'extension_' + key
    if (id === 'tripo') { definitions.get(id).detected = true; continue }
    if (!idPattern.test(id) || /secret|token|credential|password|api_?key|yunna/i.test(key) || redactEgressText(label).total) continue
    definitions.set(id, { id, label: id === 'pixellab' ? 'PixelLab' : id === 'nano_banana' ? 'Nano Banana' : label,
      host: 'claude', layer: 'studio', independent: false, detected: true })
  }
  const slots = Array.isArray(local.nodes) ? local.nodes : []
  const custom = customNodes(settings.custom_nodes)
  const commands = new Map()
  for (const node of customNodes([...custom, ...slots])) {
    const slot = slots.find(s => s?.id === node.id)
    if (slot?.command) commands.set(node.id, slot)
    definitions.set(node.id, { ...node, host: undefined, independent: true, detected: Boolean(slot?.command) })
  }
  const flags = providerFlags(settings.enabled_providers)
  const catalog = [...definitions.values()].map(d => {
    const opted = flags[d.id] ?? slots.some(s => s?.id === d.id && s.enabled === true)
    const enabled = !settings.invalid && !local.invalid && opted && (d.independent || settings.enabled_collectors?.[d.host] !== false)
    return { ...d, enabled }
  })
  const blocks = [local, settings].filter(s => Object.hasOwn(s, 'archive_blocklist')).map(s => s.archive_blocklist)
  const policy = {
    archive_allowlist: local.archive_allowlist ?? settings.archive_allowlist ?? [],
    archive_blocklist: blocks.every(Array.isArray) ? blocks.flat() : null,
  }
  return {
    catalog: redactEgressJson(catalog).value, cli, commands, custom, local, policy,
    selected: new Set(catalog.filter(d => d.enabled).map(d => d.id)),
    error: local.invalid || settings.invalid ? 'invalid_provider_config' : null,
  }
}
