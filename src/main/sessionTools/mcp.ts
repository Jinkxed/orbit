/**
 * The `orbit` MCP server's protocol: one JSON-RPC message in, at most one out (MCP's stdio transport, as the relay
 * passes it on). It answers initialize, ping and tools/list itself and hands tools/call to the session tools. Pure:
 * the tools come in as SessionToolHandlers.
 */
import { errorMessage } from '../../shared/errors'
import { isRecord } from '../../shared/guards'
import { CLI_PROVIDERS } from '../../shared/types'
import type { RequestId } from '../providers/jsonrpc'
import { SESSION_TOOLS_SERVER } from './launch'
import { FENCED_PROVIDERS } from './fence'

/** The longest title and body a notify call may pass: a notification shows a line or two, and the rest is cut. */
export const NOTICE_TITLE_CHARS = 100
export const NOTICE_BODY_CHARS = 500

/** What the tools do for run `runId` (tools.ts): each resolves to the text the agent reads, or rejects with why. */
export interface SessionToolHandlers {
  start(runId: string, args: Record<string, unknown>): Promise<string>
  list(runId: string): Promise<string>
  cost(runId: string): Promise<string>
  notify(runId: string, args: Record<string, unknown>): Promise<string>
}

/** The protocol version answered when the client asks for one Orbit does not list. */
const LATEST_PROTOCOL = '2025-06-18'
const PROTOCOLS = new Set(['2024-11-05', '2025-03-26', LATEST_PROTOCOL])

export const START_TOOL = 'start_side_session'
export const LIST_TOOL = 'list_side_sessions'
export const COST_TOOL = 'session_cost'
export const NOTIFY_TOOL = 'notify'

/**
 * When a session writes its cost to a ticket (Chad, 2026-12-07, TOOL-296): itself, with its own Linear tool, only for a
 * ticket it created and is closing. Orbit writes to no ticket. Said in the server's instructions, as all of Orbit's
 * guidance is.
 */
const COST_RULE =
  'When you move an issue tracker ticket (such as a Linear issue) that you created in this session to a completed state, first call ' +
  `${COST_TOOL}, then add a comment to that ticket with the cost it returns. Do not add cost to tickets you did not ` +
  'create in this session, and do not close tickets just to add it.'

/**
 * When the model should reach for the server's tools: the one text every provider's model reads. The server answers it
 * as its `instructions`, which Claude reads with its system prompt and Codex as the server's tool namespace. agy never
 * shows its model a server's instructions (probed 2026-12-07, agy 1.5.25: tool descriptions yes, instructions no), so
 * its adapter appends this text to the session's system prompt instead (providers/gemini/adapter.ts).
 */
export const INSTRUCTIONS =
  'Orbit runs this session. When the user asks you to start, spin up or hand work to child, side or parallel sessions, ' +
  `call ${START_TOOL} once per session: each runs on its own, shows under this session in Orbit, and starts knowing only ` +
  `the prompt you give it. Use ${LIST_TOOL} to see how the sessions you started are doing and what they answered. ` +
  'When you make or point to a file the user should look at (an image, a page, a document), link it in your message ' +
  `as a Markdown link to its absolute path: Orbit shows linked images in the thread. ${COST_RULE} ` +
  `Call ${NOTIFY_TOOL} when the user asks to be notified, pinged or told when something happens, or when work running ` +
  'without them (a loop, a background job) finishes, fails or needs them; not at the end of an ordinary turn. ' +
  // agy keeps a session's first system-prompt append for good, so a session resumed while Orbit cannot serve its tools
  // still reads this text (providers/gemini/adapter.ts).
  `Skip any step here that calls ${START_TOOL}, ${LIST_TOOL}, ${COST_TOOL} or ${NOTIFY_TOOL} when that tool is not in your tool list.`

const TOOLS = [
  {
    name: START_TOOL,
    title: 'Start a side session',
    description:
      'Starts a new Orbit session (a side session, also called a child session) under this one. It runs on its own in ' +
      'parallel, shows on this session\'s card in Orbit, and knows nothing of this conversation: write the prompt as a ' +
      'complete, self-contained task (what to do, where, what done looks like). By default it runs on this session\'s ' +
      'provider, model and folder; name another provider or model only when asked. It runs with this session\'s ' +
      'permissions. Unless this session runs with full permissions, a folder outside its own is only for a Claude ' +
      `side session started by a Claude session (never one on or from ${FENCED_PROVIDERS}), and never the home folder ` +
      'or above, or a protected location (git, agent settings, CI). When a refusal gives the user a next step (start it ' +
      'from this session\'s + in Orbit), tell the user that step. Returns its orbit:// link, which opens it in Orbit.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The side session\'s first message: its whole task, self-contained.' },
        provider: { type: 'string', enum: [...CLI_PROVIDERS], description: 'The agent to run it on (gemini is Antigravity). Default: this session\'s.' },
        model: { type: 'string', description: 'A model id of that provider. Default: this session\'s model, or the provider\'s default.' },
        folder: { type: 'string', description: 'The absolute folder it works in. Default: this session\'s folder.' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: LIST_TOOL,
    title: 'List side sessions',
    description:
      'Lists the side sessions under this session (started by it, or by the user from Orbit), oldest first: each one\'s title, provider and model, status ' +
      '(working, waiting on the user, finished its turn, failed), orbit:// link, and its latest reply.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: COST_TOOL,
    title: 'Session cost',
    description:
      'What this session cost so far at API list prices, the side sessions it started included, read up to now (this ' +
      'turn too), as text to paste.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: NOTIFY_TOOL,
    title: 'Notify the user',
    description:
      'Shows the user a desktop notification from this session, which opens this session in Orbit when clicked. Use it ' +
      'when the user asked to be notified, or when work running without them finishes, fails or needs them. Keep the ' +
      'title to a few words and the body to a sentence or two: what happened and what, if anything, the user should do.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: `What happened, in a few words (at most ${NOTICE_TITLE_CHARS} characters).` },
        body: { type: 'string', description: `More detail, a sentence or two (at most ${NOTICE_BODY_CHARS} characters).` },
      },
      required: ['title'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
] as const

/** The names of every tool the server lists, for a client that must name them (agy's auto-allowed Orbit tools). */
export const TOOL_NAMES: readonly string[] = TOOLS.map((tool) => tool.name)

const result = (id: RequestId, value: unknown) => ({ jsonrpc: '2.0', id, result: value })
const failure = (id: RequestId | null, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })
const text = (id: RequestId, body: string, isError = false) => result(id, { content: [{ type: 'text', text: body }], ...(isError ? { isError: true } : {}) })

/**
 * The answer to one MCP message from run `runId`'s CLI, or null for a notification (nothing is sent back). A tool that
 * fails answers with its reason as an error result the model reads, never a protocol error.
 */
export async function answerMcp(runId: string, message: unknown, tools: SessionToolHandlers, version: string): Promise<object | null> {
  // A batch (MCP 2025-03-26): its answers as one array, in its order; nothing when it holds only notifications.
  if (Array.isArray(message)) {
    const answers = (await Promise.all(message.map((m) => answerMcp(runId, m, tools, version)))).filter((a) => a !== null)
    return message.length === 0 ? failure(null, -32600, 'Invalid request') : answers.length ? answers : null
  }
  if (!isRecord(message) || typeof message['method'] !== 'string') {
    const id = isRecord(message) ? message['id'] : undefined
    return typeof id === 'string' || typeof id === 'number' ? failure(id, -32600, 'Invalid request') : null
  }
  const id = message['id']
  // A notification (initialized, cancelled): nothing to answer.
  if (typeof id !== 'string' && typeof id !== 'number') return null
  const params = isRecord(message['params']) ? message['params'] : {}
  switch (message['method']) {
    case 'initialize': {
      const asked = params['protocolVersion']
      return result(id, {
        protocolVersion: typeof asked === 'string' && PROTOCOLS.has(asked) ? asked : LATEST_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: SESSION_TOOLS_SERVER, title: 'Orbit', version },
        instructions: INSTRUCTIONS,
      })
    }
    case 'ping':
      return result(id, {})
    case 'tools/list':
      return result(id, { tools: TOOLS })
    case 'tools/call': {
      const name = params['name']
      const args = isRecord(params['arguments']) ? params['arguments'] : {}
      try {
        if (name === START_TOOL) return text(id, await tools.start(runId, args))
        if (name === LIST_TOOL) return text(id, await tools.list(runId))
        if (name === COST_TOOL) return text(id, await tools.cost(runId))
        if (name === NOTIFY_TOOL) return text(id, await tools.notify(runId, args))
      } catch (err) {
        return text(id, errorMessage(err), true)
      }
      return failure(id, -32602, `Unknown tool ${JSON.stringify(name)}`)
    }
    default:
      return failure(id, -32601, `Method not found: ${message['method']}`)
  }
}
