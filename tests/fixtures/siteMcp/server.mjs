// A stand-in site host as a stdio MCP server (one JSON-RPC message per line), for a real agent CLI to load with
// --mcp-config. Its store's options come as JSON in SITE_MCP_OPTIONS (see sites.mjs).
import { createInterface } from 'node:readline'
import { siteStore } from './sites.mjs'

const store = siteStore(JSON.parse(process.env.SITE_MCP_OPTIONS || '{}'))
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)

createInterface({ input: process.stdin }).on('line', (line) => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (msg.id === undefined) return // a notification
  if (msg.method === 'initialize') {
    send({
      id: msg.id,
      result: { protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'stand-in-sites', version: '1.0.0' } },
    })
  } else if (msg.method === 'tools/list') send({ id: msg.id, result: { tools: store.tools } })
  else if (msg.method === 'tools/call') send({ id: msg.id, result: store.call(msg.params?.name, msg.params?.arguments) })
  else if (msg.method === 'ping') send({ id: msg.id, result: {} })
  else send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } })
})
