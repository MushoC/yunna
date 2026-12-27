#!/usr/bin/env node
// Lightweight read-only MCP stdio server for Yunna.
// Exposes local history & topic timelines to external AI clients without touching user workspaces.

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { redactEgressJson } from '../server/lib/egress-redact.mjs'
import { RECALL_TOOLS, callRecallTool } from '../server/recall-mcp.mjs'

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

function send(msg) {
  process.stdout.write(`${JSON.stringify(redactEgressJson(msg).value)}\n`)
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
    return send({ jsonrpc: '2.0', id, result: { tools: RECALL_TOOLS } })
  }
  if (method === 'tools/call') {
    try {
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
