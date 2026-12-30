#!/usr/bin/env node
// Yunna CLI entry point: 10-second local web board + headless Tailscale Hub + offline archive import.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { redactEgressJson, redactPrivatePaths } from '../server/lib/egress-redact.mjs'
import { resolveHostDbPath, resolveYunnaHome } from '../server/lib/paths.mjs'
import { startYunnaStack } from '../server/index.mjs'

function readVersion() {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  return pkg.version || '0.0.0'
}

function parseArgs(argv) {
  const envPort = process.env.YUNNA_PORT ? Number(process.env.YUNNA_PORT) : null
  const opts = {
    port: envPort || 18900,
    explicitPort: Boolean(envPort),
    bindHost: process.env.YUNNA_BIND || null,
    headless: false,
    hub: false,
    noOpen: false,
    parentStdin: false,
    hostId: process.env.YUNNA_HOST_ID || null,
    yunnaHome: resolveYunnaHome(),
    explicitHome: false,
    importPath: null,
    help: false,
    version: false,
    unknownArg: null,
  }
  const isUpgrade = argv[0] === 'upgrade'
  for (let i = isUpgrade ? 1 : 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--version' || arg === '-v' || arg === '-V') opts.version = true
    else if (arg === '--headless') { opts.headless = true; opts.noOpen = true }
    else if (arg === '--hub') opts.hub = true
    else if (arg === '--no-open') opts.noOpen = true
    else if (arg === '--parent-stdin') opts.parentStdin = true
    else if (arg === '--port' || arg === '-p') { opts.port = Number(argv[++i]) || 18900; opts.explicitPort = true }
    else if (arg.startsWith('--port=')) { opts.port = Number(arg.slice(7)) || 18900; opts.explicitPort = true }
    else if (arg === '--bind') opts.bindHost = argv[++i]
    else if (arg.startsWith('--bind=')) opts.bindHost = arg.slice(7)
    else if (arg === '--host-id') opts.hostId = argv[++i]
    else if (arg.startsWith('--host-id=')) opts.hostId = arg.slice(10)
    else if (arg === '--home') { opts.yunnaHome = argv[++i]; opts.explicitHome = true }
    else if (arg.startsWith('--home=')) { opts.yunnaHome = arg.slice(7); opts.explicitHome = true }
    else if (arg === '--import') opts.importPath = argv[++i]
    else if (arg.startsWith('--import=')) opts.importPath = arg.slice(9)
    else if (!isUpgrade && arg.startsWith('-')) { opts.unknownArg = arg; break }
  }
  return opts
}

function printHelp() {
  console.log(`
Yunna — Local-first, read-only multi-AI observability board

Usage:
  yunna [options]
  yunna upgrade [--check] [--fleet] [--home <dir>]

Options:
  --check             Check the latest Release without installing
  --fleet             Include online SSH peers in the check or upgrade
  --port, -p <port>   HTTP listen port (default: 18900, or YUNNA_PORT)
  --bind <addr>       Bind address (default: 127.0.0.1; 0.0.0.0 with --hub)
  --hub               Start as Tailscale Hub node (generates sync token if absent)
  --headless          Run without opening a browser window
  --no-open           Do not auto-open browser on startup
  --parent-stdin      Exit when stdin closes (the desktop app holds the other end)
  --host-id <name>    Override stable device identity (or YUNNA_HOST_ID)
  --home <dir>        Override data directory (default: ~/.yunna, or YUNNA_HOME)
  --import <path>     Import an offline chat archive (5 formats supported) and exit
  --version, -v       Print the installed Yunna version and exit
  --help, -h          Show this help message
`.trim())
}

function openBrowser(url) {
  try {
    if (process.platform === 'darwin') {
      const p = spawn('open', [url], { stdio: 'ignore', detached: true })
      p.unref()
    } else if (process.platform === 'win32') {
      const p = spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', detached: true })
      p.unref()
    } else if (process.platform === 'linux') {
      const p = spawn('xdg-open', [url], { stdio: 'ignore', detached: true })
      p.unref()
    }
  } catch (err) {
    console.warn(`[yunna] unable to open browser automatically: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.version) {
    console.log(readVersion())
    return
  }
  if (opts.help) {
    printHelp()
    return
  }
  if (opts.unknownArg) {
    console.error(`[yunna] unknown option: ${opts.unknownArg} (run \`yunna --help\` for usage)`)
    process.exitCode = 1
    return
  }

  if (process.argv[2] === 'upgrade') {
    const { parseArgs: parseUpgradeArgs } = await import('node:util')
    const { values } = parseUpgradeArgs({ args: process.argv.slice(3), options: {
      check: { type: 'boolean' }, fleet: { type: 'boolean' }, home: { type: 'string' },
    } })
    const { createUpgrade } = await import('../server/upgrade.mjs')
    const service = createUpgrade({ yunnaHome: opts.yunnaHome })
    const result = values.check ? await service.check(values.fleet) : await service.upgrade({ fleet: values.fleet })
    console.log(JSON.stringify(result))
    if (result.ok === false || ['release_unavailable', 'gh_missing'].includes(result.code)) process.exitCode = 1
    return
  }

  if (opts.importPath) {
    const { importChatArchive } = await import('../server/core-db/archive-import.mjs')
    const res = importChatArchive({
      inputPath: opts.importPath,
      apply: true,
      dbPath: resolveHostDbPath({
        yunnaHome: opts.yunnaHome,
        respectHostDbEnv: !opts.explicitHome,
      }),
    })
    const safeRes = redactEgressJson({
      ...res,
      input: typeof res.input === 'string' ? redactPrivatePaths(res.input) : res.input,
      db_path: typeof res.db_path === 'string' ? redactPrivatePaths(res.db_path) : res.db_path,
    }).value
    console.log(JSON.stringify(safeRes, null, 2))
    return
  }

  const stack = await startYunnaStack({
    yunnaHome: opts.yunnaHome,
    hostId: opts.hostId,
    port: opts.port,
    autoRetryPort: !opts.explicitPort,
    bindHost: opts.bindHost,
    hubMode: opts.hub,
  })

  console.log(`[yunna] listening on ${stack.endpoint.url} (host=${stack.hostId}, role=${stack.role})`)
  console.log(`[yunna] data dir: ${stack.yunnaHome}`)
  console.log(`[yunna] OTLP HTTP/JSON endpoint: ${stack.endpoint.url}/v1/traces`)
  if (stack.role === 'hub' && stack.syncToken) {
    console.log(`[yunna] Hub sync token ready (configure your Spoke device in the Sync page or via /api/v1/tailscale/pair)`)
  }

  if (!opts.headless && !opts.noOpen) {
    openBrowser(stack.endpoint.url)
  }

  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    console.log('\n[yunna] shutting down...')
    try { await stack.close() } finally { process.exit(0) }
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  // The desktop app never writes here. EOF means it quit or crashed, so the daemon must not outlive it.
  if (opts.parentStdin) process.stdin.on('close', shutdown).resume()
}

main().catch(err => {
  console.error(process.argv[2] === 'upgrade' ? '[yunna] upgrade_failed' : `[yunna] fatal: ${err?.message || err}`)
  process.exit(1)
})
