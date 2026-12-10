/**
 * A `codex app-server` child of its own for one short job (a fetch, a tool call), and the locked-down ephemeral thread
 * such a job runs its calls on. Used by the Sites tab's readers, which each start their own and stop it with the job.
 */
import { spawn as spawnChild } from 'node:child_process'
import { scratchFolder, stopper } from '../../housekeeping/types'
import { type ChildLike, collectStderr, withStderr } from '../common'
import { JsonRpcClient, JsonRpcError } from '../jsonrpc'
import { CODEX_INITIALIZE } from './server'
import type { ThreadStartParams } from './protocol/v2/ThreadStartParams'

/** Calls into an app-server: a request and its answer. */
export type Rpc = (method: string, params: unknown) => Promise<unknown>

/** Starts an app-server in `cwd`, with `args` after `app-server` (`-c` overrides); tests pass a stand-in. */
export type SpawnAppServer = (bin: string, cwd: string, args: readonly string[]) => ChildLike

const spawnAppServer: SpawnAppServer = (bin, cwd, args) => spawnChild(bin, ['app-server', ...args], { cwd, stdio: ['pipe', 'pipe', 'pipe'] })

/** `args` go after `app-server`; `cwd` runs it in a folder the caller owns (kept on close) instead of a fresh scratch one. */
export interface AppServerOptions {
  args?: readonly string[]
  cwd?: string
}

/** An initialized app-server of its own, in a fresh scratch folder (`cwd`); close() stops it and removes the folder. */
export interface AppServer {
  rpc: Rpc
  cwd: string
  /** Settles once the child has exited and the folder is gone. */
  close(): Promise<void>
}

/**
 * Starts an app-server child for one fetch or call, in a fresh scratch folder, and initializes it. Waits on the
 * process, not a clock: every request settles with its answer, or rejects when the child exits (its stderr then says
 * why) or `signal` stops it (a forced refresh, or the quit). The server's own requests are refused with `refusal`.
 */
export async function openAppServer(
  bin: string,
  signal: AbortSignal,
  refusal: string,
  spawn: SpawnAppServer = spawnAppServer,
  options: AppServerOptions = {},
): Promise<AppServer> {
  // Stopped before it starts (a quit, or a forced refresh, while the binary was looked up): nothing starts.
  if (signal.aborted) throw Object.assign(new Error('stopped'), { code: 'ABORTED' })
  const folder = options.cwd ? { path: options.cwd, remove: () => {} } : scratchFolder()
  const child = spawn(bin, folder.path, options.args ?? [])
  const stop = stopper(child)
  const exited = new Promise<void>((resolve) => child.on('close', () => resolve()))
  const stderr = collectStderr(child.stderr)
  const client = new JsonRpcClient(child.stdout, child.stdin, 'codex app-server')
  client.onServerRequest = (id) => client.respondError(id, -32000, refusal)
  const ended = new Promise<never>((_resolve, reject) => {
    child.on('error', (err) => reject(new Error(`codex could not start: ${err.message}`)))
    child.on('close', (code, sig) => reject(new Error(withStderr(`codex app-server exited (${sig ? `signal ${sig}` : `code ${code}`})`, stderr))))
    signal.addEventListener('abort', () => reject(Object.assign(new Error('stopped'), { code: 'ABORTED' })), { once: true })
  })
  ended.catch(() => {})
  const close = async () => {
    stop()
    await exited
    folder.remove()
  }
  // An answer that is an error stands; a channel that closed waits for the exit, whose stderr says why.
  const rpc: Rpc = (method, params) =>
    Promise.race([client.request(method, params).catch((err: unknown) => (err instanceof JsonRpcError ? Promise.reject(err) : ended)), ended])
  try {
    await rpc('initialize', CODEX_INITIALIZE)
    client.notify('initialized')
    return { rpc, cwd: folder.path, close }
  } catch (err) {
    await close()
    throw err
  }
}

/**
 * An ephemeral, read-only thread in `cwd` that asks nothing (approvals never), with no turn-end notify program and no
 * hooks, as Orbit's other Codex threads; `servers` turns the user's MCP servers on or off by name (one not named keeps
 * the user's own setting). No turn runs on it:
 * it is where `mcpServer/tool/call` and `mcpServerStatus/list` run. Resolves with its id.
 */
export async function startEphemeralThread(rpc: Rpc, cwd: string, servers: Record<string, boolean>): Promise<string> {
  const params: ThreadStartParams = {
    cwd,
    ephemeral: true,
    sandbox: 'read-only',
    approvalPolicy: 'never',
    config: { notify: [], features: { hooks: false }, mcp_servers: Object.fromEntries(Object.entries(servers).map(([name, enabled]) => [name, { enabled }])) },
  }
  const { thread } = (await rpc('thread/start', params)) as { thread: { id: string } }
  return thread.id
}
