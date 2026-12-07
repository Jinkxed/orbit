/**
 * The user's MCP servers as Claude Code has them, and calls to their tools, on Claude's own sign-in (claude.ai
 * connectors included): a `claude` child in a scratch folder, driven over stream-json control requests, with no model
 * turn. `mcp_status` lists every server with its tools; `mcp_call` calls one tool. Shapes from the Agent SDK's
 * sdk.d.ts (`SDKControlMcpStatusRequest`, `SDKControlMcpCallRequest`, 0.3.337) and Claude Code 2.1.319, which
 * advertises `mcp_call_check_permissions_v1` and `mcp_call_result_not_for_model_v1` in its initialize answer.
 * Orbit holds no credential: the CLI does.
 */
import { spawn as spawnChild } from 'node:child_process'
import { isRecord } from '../../../shared/guards'
import { removeScratchProject } from '../../housekeeping/claude'
import { scratchFolder, stopper } from '../../housekeeping/types'
import { claudeChildEnv } from '../../providers/claude/binary'
import { claudeServerName, controlError, controlRequest, controlResponse, readMessages, type StreamMessage, writeMessage } from '../../providers/claude/stream'
import { type ChildLike, collectStderr, withStderr } from '../../providers/common'
import { type CliServer, type CliSession, structuredResult, ToolCallError } from './types'

/** The capabilities a CLI must advertise for Orbit to call a tool through it: a permission check, and the raw result. */
const CHECK_PERMISSIONS = 'mcp_call_check_permissions_v1'
const RESULT_NOT_FOR_MODEL = 'mcp_call_result_not_for_model_v1'
/** Advertised by a CLI that hands back a tool's own error result (isError) when asked; older ones answer an error. */
const SOFT_ERROR_RESULT = 'mcp_call_soft_error_result_v1'

/** Why a CLI that cannot call tools for Orbit is not used: shown in the collection's place. */
export const CANNOT_CALL = "this Claude Code version can't call tools for Orbit. Update Claude Code."

/** The name Claude gives a server's tool: `mcp__<server>__<tool>`. */
const claudeToolName = (server: string, tool: string): string => `mcp__${claudeServerName(server)}__${tool}`

/** Claude's `needs-auth` and the rest, as one status. */
function statusOf(status: string): CliServer['status'] {
  if (status === 'connected') return 'connected'
  if (status === 'needs-auth') return 'needs-auth'
  if (status === 'pending') return 'pending'
  return 'unavailable'
}

/** A server as `mcp_status` reports it: tools as Claude names them (bare), destructive as `annotations.destructive`. */
function claudeServer(v: unknown): CliServer | null {
  if (!isRecord(v) || typeof v['name'] !== 'string' || typeof v['status'] !== 'string') return null
  const info = isRecord(v['serverInfo']) ? v['serverInfo'] : null
  const tools = Array.isArray(v['tools']) ? v['tools'] : []
  return {
    name: v['name'],
    status: statusOf(v['status']),
    connector: v['scope'] === 'claudeai',
    serverName: typeof info?.['name'] === 'string' ? info['name'] : null,
    tools: tools.flatMap((t) => {
      if (!isRecord(t) || typeof t['name'] !== 'string') return []
      const a = isRecord(t['annotations']) ? t['annotations'] : null
      return [{ name: t['name'], title: null, destructive: typeof a?.['destructive'] === 'boolean' ? a['destructive'] : null }]
    }),
  }
}

/** Starts the `claude` child in `cwd`; tests pass a stand-in. */
export type SpawnClaude = (bin: string, args: string[], cwd: string) => ChildLike

const spawnClaude: SpawnClaude = (bin, args, cwd) => spawnChild(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: claudeChildEnv() })

/**
 * A `claude` that runs no turn: stream-json both ways, nothing persisted, asks sent to Orbit. Each call is checked as
 * the model's own would be (check_permissions): the user's deny rules, managed settings and hooks win. The mode is
 * `default`, not the user's: a call Orbit makes is the user's own click, and in `auto` mode the classifier judged
 * those with no context and refused some (seen live, 2026-12-07: a title change denied as "Modify Shared Resources").
 * In `default` an MCP tool with no rule asks, and Orbit allows the exact tool it called.
 */
export const CLAUDE_MCP_ARGS = [
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--no-session-persistence',
  '--permission-mode',
  'default',
  '--permission-prompt-tool',
  'stdio',
]

interface Pending {
  resolve: (v: unknown) => void
  reject: (err: Error) => void
}

/** How often status is asked again while it settles, and how many equal answers settle it with no connector signal. */
const SETTLE_POLL_MS = 500
const SETTLE_EQUAL = 6

/**
 * One `claude` child for MCP calls. open() starts it and resolves once it answered initialize; every request after
 * waits on the process, not a clock: it settles with the answer, or rejects when the child exits (with its stderr) or
 * close() stops it.
 */
export class ClaudeMcp {
  private seq = 0
  private readonly pending = new Map<string, Pending>()
  /** The fully qualified tools a call is in flight for: the only asks Orbit allows. */
  private readonly calling = new Map<string, number>()
  private exitError: Error | null = null
  private readonly exited: Promise<void>
  private readonly stop: () => void
  /** What initialize answered: the CLI's capabilities, and whether it is on a claude.ai login (which loads connectors). */
  private init: { capabilities: ReadonlySet<string>; claudeAi: boolean } = { capabilities: new Set(), claudeAi: false }
  /** How many times the CLI said its commands changed: the claude.ai connector list arriving is one. */
  private commandsChanged = 0
  private wake: (() => void) | null = null

  private constructor(private readonly child: ChildLike) {
    child.stdin.on('error', () => {})
    const stderr = collectStderr(child.stderr)
    this.stop = stopper(child)
    this.exited = new Promise<void>((resolve) => {
      const gone = (err: Error) => {
        this.fail(err)
        resolve()
      }
      child.on('error', (err) => gone(new Error(`claude could not start: ${err.message}`)))
      child.on('close', (code, signal) => gone(new Error(withStderr(`claude exited (${signal ? `signal ${signal}` : `code ${code}`})`, stderr))))
    })
    readMessages(child.stdout, (m) => this.onMessage(m))
  }

  /** Whether this CLI can call tools for Orbit with the guards Orbit needs. */
  get canCall(): boolean {
    return this.init.capabilities.has(CHECK_PERMISSIONS) && this.init.capabilities.has(RESULT_NOT_FOR_MODEL)
  }

  /**
   * Starts `claude` in `cwd` and resolves once it answered initialize; rejects (the child stopped) when it could not.
   * `signal` stops the child whenever it fires, during the start too.
   */
  static async open(bin: string, cwd: string, spawn: SpawnClaude = spawnClaude, signal?: AbortSignal): Promise<ClaudeMcp> {
    const client = new ClaudeMcp(spawn(bin, CLAUDE_MCP_ARGS, cwd))
    if (signal?.aborted) void client.close()
    signal?.addEventListener('abort', () => void client.close(), { once: true })
    try {
      const answer = await client.request({ subtype: 'initialize' })
      const caps = isRecord(answer) && Array.isArray(answer['capabilities']) ? answer['capabilities'].filter((c): c is string => typeof c === 'string') : []
      const account = isRecord(answer) && isRecord(answer['account']) ? answer['account'] : null
      // claude.ai connectors load on a claude.ai login unless they are turned off (code.claude.com/docs/en/mcp).
      const off = /^(0|false|no|off)$/i.test(process.env['ENABLE_CLAUDEAI_MCP_SERVERS'] ?? '')
      client.init = { capabilities: new Set(caps), claudeAi: typeof account?.['subscriptionType'] === 'string' && !off }
      return client
    } catch (err) {
      await client.close()
      throw err
    }
  }

  private onMessage(m: StreamMessage): void {
    if (m.type === 'control_response') {
      const r = (m as Extract<StreamMessage, { type: 'control_response' }>).response
      const waiting = this.pending.get(r.request_id)
      if (!waiting) return
      this.pending.delete(r.request_id)
      if (r.subtype === 'error') waiting.reject(new ToolCallError(r.error ?? 'claude refused the request'))
      else waiting.resolve(r.response)
    } else if (m.type === 'control_request') {
      const { request_id: id, request } = m as Extract<StreamMessage, { type: 'control_request' }>
      if (request.subtype !== 'can_use_tool') {
        writeMessage(this.child.stdin, controlError(id, `Orbit does not handle ${request.subtype}`))
        return
      }
      // An ask for the tool Orbit is calling right now is the user's own request in Orbit (a list when they open or
      // refresh the Sites page, a change when they make one): allowed. Anything else is not. A deny rule never asks.
      const tool = request['tool_name']
      const input = request['input']
      const answer =
        typeof tool === 'string' && this.calling.has(tool)
          ? { behavior: 'allow', updatedInput: isRecord(input) ? input : {} }
          : { behavior: 'deny', message: 'Orbit only calls the tool it asked for.' }
      writeMessage(this.child.stdin, controlResponse(id, answer))
    } else if (m.type === 'system' && m.subtype === 'commands_changed') {
      this.commandsChanged++
      this.wake?.()
    }
  }

  private fail(err: Error): void {
    this.exitError = err
    for (const p of this.pending.values()) p.reject(err)
    this.pending.clear()
  }

  private request(request: { subtype: string; [field: string]: unknown }): Promise<unknown> {
    if (this.exitError) return Promise.reject(this.exitError)
    const id = `orbit-${request.subtype}-${++this.seq}`
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      writeMessage(this.child.stdin, controlRequest(id, request))
    })
  }

  /** Every server Claude Code would load here, with its tools, as it stands now. */
  async status(): Promise<CliServer[]> {
    const answer = await this.request({ subtype: 'mcp_status' })
    const servers = isRecord(answer) && Array.isArray(answer['mcpServers']) ? answer['mcpServers'] : []
    return servers.map(claudeServer).filter((s): s is CliServer => s !== null)
  }

  /**
   * Every server once the list settled: the CLI connects its servers after it starts and, on a claude.ai login, loads
   * the connector list after that (then says its commands changed; seen at about 1.5s on Claude Code 2.1.319, when the
   * first answer has no connector at all). Asked again on that signal and every SETTLE_POLL_MS until no server is
   * pending, two answers in a row agree, and the connectors arrived (or, with no such signal, SETTLE_EQUAL answers
   * agreed). With `only`, as soon as that server is listed and not pending (a change needs no other). `partial` is set
   * when the list settled with no sign that the connectors arrived: they may still be missing. Rejects when the child
   * exits meanwhile.
   */
  async settledStatus(only?: string): Promise<{ list: CliServer[]; partial: string | null }> {
    let last = ''
    let equal = 0
    for (;;) {
      const servers = await this.status()
      if (only && servers.some((s) => s.name === only && s.status !== 'pending')) return { list: servers, partial: null }
      const shape = JSON.stringify(servers.map((s) => [s.name, s.status, s.tools.length]))
      equal = shape === last ? equal + 1 : 0
      last = shape
      const connectors = !this.init.claudeAi || this.commandsChanged > 0
      if (!servers.some((s) => s.status === 'pending') && equal >= 1 && (connectors || equal >= SETTLE_EQUAL)) {
        return { list: servers, partial: connectors ? null : "Claude Code hadn't loaded its claude.ai connectors yet" }
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, SETTLE_POLL_MS)
        this.wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      this.wake = null
    }
  }

  /**
   * Calls `tool` on `server` (its configured name) with `args`. Resolves with the tool's result; rejects with a
   * ToolCallError carrying the server's sentence when it refused (a tool error), or the CLI's when the call never ran.
   */
  async call(server: string, tool: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this.canCall) throw new ToolCallError(CANNOT_CALL)
    const name = claudeToolName(server, tool)
    this.calling.set(name, (this.calling.get(name) ?? 0) + 1)
    try {
      const answer = await this.request({
        subtype: 'mcp_call',
        tool: name,
        arguments: args,
        result_not_for_model: true,
        check_permissions: true,
        ...(this.init.capabilities.has(SOFT_ERROR_RESULT) ? { soft_error_result: true } : {}),
      })
      return structuredResult(answer, tool)
    } finally {
      const left = (this.calling.get(name) ?? 1) - 1
      if (left > 0) this.calling.set(name, left)
      else this.calling.delete(name)
    }
  }

  /** Stops the child; settles once it exited. Requests still open reject. */
  async close(): Promise<void> {
    this.child.stdin.end()
    this.stop()
    await this.exited
  }
}

/**
 * Claude for one read or change of site collections: a ClaudeMcp in a fresh scratch folder (so no project's servers
 * join), its servers once settled. close() stops it and removes the folder and the project Claude made for it.
 */
export async function claudeSession(bin: string, signal?: AbortSignal, spawn?: SpawnClaude): Promise<CliSession> {
  const folder = scratchFolder()
  const cleanup = () => {
    folder.remove()
    void removeScratchProject(folder.path)
  }
  let client: ClaudeMcp
  try {
    client = await ClaudeMcp.open(bin, folder.path, spawn, signal)
  } catch (err) {
    cleanup()
    throw err
  }
  return {
    cannotCall: client.canCall ? null : CANNOT_CALL,
    servers: (only) => client.settledStatus(only),
    call: (server, tool, args) => client.call(server, tool, args),
    async close() {
      await client.close()
      cleanup()
    },
  }
}
