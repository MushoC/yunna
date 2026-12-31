// Local single-daemon Unix Domain Socket / Named Pipe JSON-RPC server for Recall MCP.
// Allows N concurrent AI desktop clients (Claude, Codex, Antigravity, Kimi) to share the running
// Yunna daemon's SQLite cache and fleet probe snapshot with zero extra V8/SQLite memory footprint.

import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import readline from 'node:readline'
import { redactEgressJson } from './lib/egress-redact.mjs'
import { resolveRecallSocketPath } from './lib/paths.mjs'
import { RECALL_TOOLS, callRecallTool } from './recall-mcp.mjs'

function unlinkStaleSocket(sockPath, platform = process.platform) {
  if (platform === 'win32' || !sockPath) return
  try {
    const st = fs.lstatSync(sockPath)
    if (st.isSocket()) fs.unlinkSync(sockPath)
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.warn(`[yunna-recall-sock] stale check warning: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

/**
 * Start the local Recall IPC server bound to `<yunnaHome>/recall.sock`.
 * @param {{
 *   yunnaHome: string,
 *   dbPath: string,
 *   hostId: string,
 *   port?: number,
 *   now?: () => number,
 *   probeFleet?: ((opts?: any) => Promise<any>) | undefined,
 * }} opts
 */
export async function startRecallSocketServer({
  yunnaHome,
  dbPath,
  hostId,
  port = 18900,
  now = () => Date.now(),
  probeFleet = undefined,
}) {
  if (!dbPath || dbPath === ':memory:') {
    return { socketPath: null, close: async () => {} }
  }
  const socketPath = resolveRecallSocketPath({ yunnaHome })
  if (process.platform !== 'win32') {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 })
    unlinkStaleSocket(socketPath)
  }

  const sockets = new Set()
  const childEnv = {
    ...process.env,
    YUNNA_HOME: yunnaHome,
    YUNNA_HOST_DB: dbPath,
    YUNNA_HOST_ID: hostId,
    YUNNA_PORT: String(port),
  }

  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', err => {
      const code = err && 'code' in err ? err.code : undefined
      if (code !== 'EPIPE' && code !== 'ECONNRESET') {
        console.warn(`[yunna-recall-sock] client socket error: ${err.message}`)
      }
    })

    const writeMsg = payload => {
      if (socket.destroyed || !socket.writable) return
      socket.write(`${JSON.stringify(redactEgressJson(payload).value)}\n`)
    }

    const rl = readline.createInterface({ input: socket, crlfDelay: Infinity })
    rl.on('line', async line => {
      const trimmed = line.trim()
      if (!trimmed) return
      let req
      try {
        req = JSON.parse(trimmed)
      } catch (err) {
        void err
        return
      }
      const { id, method, params } = req
      if (method === 'ping') {
        writeMsg({ jsonrpc: '2.0', id, result: { ok: true, daemon: true } })
        return
      }
      if (method === 'tools/list') {
        writeMsg({ jsonrpc: '2.0', id, result: { tools: RECALL_TOOLS } })
        return
      }
      if (method === 'tools/call') {
        try {
          const toolResult = await callRecallTool(params?.name, params?.arguments ?? {}, {
            dbPath,
            env: childEnv,
            now,
            probeFleet,
          })
          const normalized = toolResult && typeof toolResult === 'object' && Array.isArray(toolResult.content)
            ? toolResult
            : { content: [{ type: 'text', text: typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult, null, 2) }] }
          writeMsg({ jsonrpc: '2.0', id, result: normalized })
        } catch (err) {
          writeMsg({
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] },
          })
        }
        return
      }
      if (id !== undefined) {
        writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
      }
    })
  })

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, () => {
        server.off('error', reject)
        resolve(undefined)
      })
    })
    if (process.platform !== 'win32') {
      try { fs.chmodSync(socketPath, 0o600) } catch (err) { void err }
    }
  } catch (err) {
    console.warn(`[yunna-recall-sock] IPC socket disabled (${err instanceof Error ? err.message : String(err)})`)
    return { socketPath: null, close: async () => {} }
  }

  async function close() {
    for (const s of sockets) s.destroy()
    sockets.clear()
    await new Promise(resolve => server.close(() => resolve(undefined)))
    unlinkStaleSocket(socketPath)
  }

  return { socketPath, close }
}
