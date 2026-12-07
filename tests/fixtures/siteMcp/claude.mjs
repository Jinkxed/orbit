// A stand-in `claude` for the site-MCP client: Claude Code's stream-json control requests that Orbit sends to it
// (initialize, mcp_status, mcp_call), answered as Claude Code 2.1.319 does, over stand-in site stores (sites.mjs).
// It runs no turn. Configured with JSON in FAKE_CLAUDE_SITES:
//   capabilities  what initialize advertises (default: the two Orbit needs)
//   claudeAi      on a claude.ai login: connectors arrive only after the second mcp_status, announced by
//                 commands_changed (as Claude Code 2.1.319 loads them about 1.5s after it starts)
//   noSignal      on a claude.ai login, the connectors never arrive and nothing says so
//   exitOnCall    every mcp_call makes it write this to stderr and exit with code 3, the call unanswered
//   (capabilities with mcp_call_soft_error_result_v1: a tool error asked for with soft_error_result answers success
//   with isError, as newer CLIs do)
//   servers       [{ name, status ('connected' | 'needs-auth' | ...), connector, store (sites.mjs options) }]
//   pendingFirst  servers answer `pending` (no tools) to the first mcp_status
//   ask           every mcp_call first asks Orbit (can_use_tool), as `default` mode does for an MCP tool with no rule
//   askAs         the tool name the ask names, in place of the called one
// Every mcp_call and every answer to an ask is appended to FAKE_CLAUDE_LOG (JSON lines), when set.
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { siteStore } from './sites.mjs'

const config = JSON.parse(process.env.FAKE_CLAUDE_SITES || '{}')
const capabilities = config.capabilities ?? ['mcp_call_result_not_for_model_v1', 'mcp_call_check_permissions_v1']
const servers = (config.servers ?? []).map((s) => ({ ...s, store: siteStore(s.store) }))
const log = (entry) => process.env.FAKE_CLAUDE_LOG && appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify(entry)}\n`)
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)
const success = (request_id, response) => send({ type: 'control_response', response: { subtype: 'success', request_id, response } })
const error = (request_id, message) => send({ type: 'control_response', response: { subtype: 'error', request_id, error: message } })
const norm = (name) => name.replace(/[^A-Za-z0-9_-]/g, '_')

let statusAsked = 0
let connectorsLoaded = !config.claudeAi
const asks = new Map()
let askSeq = 0

function status() {
  statusAsked++
  const pending = config.pendingFirst && statusAsked === 1
  const list = servers
    .filter((s) => connectorsLoaded || !s.connector)
    .map((s) => {
      const connected = s.status === 'connected' && !pending
      return {
        name: s.name,
        status: pending ? 'pending' : s.status,
        scope: s.connector ? 'claudeai' : 'user',
        ...(connected
          ? {
              serverInfo: { name: s.serverName ?? `${norm(s.name)}-server`, version: '1' },
              tools: s.store.tools.map((t) => ({
                name: t.name,
                annotations: t.annotations?.destructiveHint === undefined ? {} : { destructive: t.annotations.destructiveHint },
              })),
            }
          : {}),
      }
    })
  if (!connectorsLoaded && !config.noSignal && statusAsked === 2) {
    setTimeout(() => {
      connectorsLoaded = true
      send({ type: 'system', subtype: 'commands_changed' })
    }, 50)
  }
  return { mcpServers: list }
}

async function call(id, request) {
  log({ call: request.tool, arguments: request.arguments, check_permissions: request.check_permissions, result_not_for_model: request.result_not_for_model, ...(request.soft_error_result ? { soft_error_result: true } : {}) })
  if (config.exitOnCall) {
    process.stderr.write(`${config.exitOnCall}\n`, () => process.exit(3))
    return
  }
  const server = servers.find((s) => request.tool.startsWith(`mcp__${norm(s.name)}__`))
  if (!server || server.status !== 'connected' || (server.connector && !connectorsLoaded)) return error(id, `MCP server not connected: ${request.tool.split('__')[1]}`)
  if (config.ask) {
    const askId = `ask-${++askSeq}`
    const asked = config.askAs ?? request.tool
    const answer = await new Promise((resolve) => {
      asks.set(askId, resolve)
      send({ type: 'control_request', request_id: askId, request: { subtype: 'can_use_tool', tool_name: asked, input: request.arguments } })
    })
    log({ ask: asked, behavior: answer.behavior })
    if (answer.behavior !== 'allow') return error(id, `The tool did not run: ${answer.message}`)
  }
  const result = server.store.call(request.tool.slice(`mcp__${norm(server.name)}__`.length), request.arguments)
  if (result.isError && request.soft_error_result) return success(id, { content: result.content, structuredContent: result.structuredContent, isError: true })
  // Without soft_error_result, Claude Code 2.1.319 answers a tool's own error with the error subtype and its text.
  if (result.isError) return error(id, result.content.map((c) => c.text).join(' '))
  success(id, { content: result.content, structuredContent: result.structuredContent })
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (msg.type === 'control_response') {
    asks.get(msg.response.request_id)?.(msg.response.response)
    asks.delete(msg.response.request_id)
    return
  }
  if (msg.type !== 'control_request') return
  const { request_id: id, request } = msg
  if (request.subtype === 'initialize') success(id, { capabilities, account: config.claudeAi ? { subscriptionType: 'max' } : {} })
  else if (request.subtype === 'mcp_status') success(id, status())
  else if (request.subtype === 'mcp_call') void call(id, request)
  else error(id, `unsupported ${request.subtype}`)
})
