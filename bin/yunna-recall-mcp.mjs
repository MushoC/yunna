#!/usr/bin/env node
// Lightweight read-only MCP stdio shim for Yunna.
// Fast path: proxies JSON-RPC calls over the local Yunna daemon's Unix Domain Socket / Named Pipe
// (`recall.sock`), avoiding loading `node:sqlite`, `host.db` page caches, or fleet probe modules.
// Offline fallback: lazily imports `../server/recall-mcp.mjs` only when the daemon socket is absent.

import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { redactEgressJson } from '../server/lib/egress-redact.mjs'
import { resolveRecallSocketPath, resolveYunnaHome } from '../server/lib/paths.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'))
    return typeof pkg?.version === 'string' && pkg.version ? pkg.version : '0.1.0'
  } catch (err) {
    if (err?.code !== 'ENOENT') process.stderr.write(`[yunna-recall-mcp] version read failed: ${err?.message || err}\n`)
    return '0.1.0'
  }
})()

const SERVER_INFO = {
  name: 'yunna-recall',
  version: PKG_VERSION,
}

let lazyLocalModule = null
async function getLocalRecall() {
  if (!lazyLocalModule) {
    lazyLocalModule = await import('../server/recall-mcp.mjs')
  }
  return lazyLocalModule
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(redactEgressJson(msg).value)}\n`)
}

/**
 * Attempt to forward a JSON-RPC request to the active Yunna daemon socket.
 * Falls back to `null` if no daemon is listening or when `YUNNA_HOST_DB` explicitly overrides the target DB.
 */
function tryDaemonSocketCall(req, timeoutMs = 450) {
  if (typeof process.env.YUNNA_HOST_DB === 'string' && process.env.YUNNA_HOST_DB.trim()) {
    return Promise.resolve(null)
  }
  const yunnaHome = resolveYunnaHome()
  const sockPath = resolveRecallSocketPath({ yunnaHome })
  if (process.platform !== 'win32') {
    try {
      if (!fs.lstatSync(sockPath).isSocket()) return Promise.resolve(null)
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        process.stderr.write(`[yunna-recall-mcp] socket stat check: ${err instanceof Error ? err.message : String(err)}\n`)
      }
      return Promise.resolve(null)
    }
  }

  return new Promise(resolve => {
    let settled = false
    const finish = val => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(val)
    }
    const socket = net.createConnection(sockPath)
    socket.setEncoding('utf8')
    // Tools like fleet status may probe SSH up to 8s once connected; 450ms bounds initial connect only.
    const timer = setTimeout(() => finish(null), timeoutMs)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.setTimeout(25_000, () => finish(null))
      socket.write(`${JSON.stringify(req)}\n`)
    })
    let buf = ''
    socket.on('data', chunk => {
      buf += chunk
      if (buf.length > 8 * 1024 * 1024) {
        finish(null)
        return
      }
      const nl = buf.indexOf('\n')
      if (nl >= 0) {
        const line = buf.slice(0, nl).trim()
        try {
          finish(JSON.parse(line))
        } catch (err) {
          void err
          finish(null)
        }
      }
    })
    socket.once('error', () => finish(null))
    socket.once('close', () => finish(null))
  })
}

async function handleRequest(req) {
  const { id, method, params } = req
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    })
  }
  if (method === 'notifications/initialized') return
  if (method === 'ping') {
    return send({ jsonrpc: '2.0', id, result: {} })
  }
  if (method === 'tools/list') {
    const proxied = await tryDaemonSocketCall(req)
    if (proxied && proxied.result) return send(proxied)
    const { RECALL_TOOLS } = await getLocalRecall()
    return send({ jsonrpc: '2.0', id, result: { tools: RECALL_TOOLS } })
  }
  if (method === 'tools/call') {
    const proxied = await tryDaemonSocketCall(req)
    if (proxied && (proxied.result || proxied.error)) return send(proxied)
    try {
      const { callRecallTool } = await getLocalRecall()
      const name = params?.name
      const args = params?.arguments ?? {}
      const toolResult = await callRecallTool(name, args)
      const normalized = toolResult && typeof toolResult === 'object' && Array.isArray(toolResult.content)
        ? toolResult
        : { content: [{ type: 'text', text: typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult, null, 2) }] }
      return send({
        jsonrpc: '2.0',
        id,
        result: normalized,
      })
    } catch (err) {
      return send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: err?.message || String(err) }] },
      })
    }
  }
  if (id !== undefined) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    })
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', async line => {
  const trimmed = line.trim()
  if (!trimmed) return
  try {
    const req = JSON.parse(trimmed)
    await handleRequest(req)
  } catch (err) {
    if (!(err instanceof SyntaxError)) {
      process.stderr.write(`[yunna-recall-mcp] request error: ${err?.message || err}\n`)
    }
  }
})
