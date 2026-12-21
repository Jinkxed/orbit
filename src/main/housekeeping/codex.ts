import { spawn as spawnChild } from 'node:child_process'
import { type ChildLike, collectStderr, withStderr } from '../providers/common'
import { CODEX_INITIALIZE } from '../providers/codex/adapter'
import { assertCodexBin, codexBinPath } from '../providers/codex/binary'
import type { ThreadStartParams } from '../providers/codex/protocol/v2/ThreadStartParams'
import type { ThreadStartResponse } from '../providers/codex/protocol/v2/ThreadStartResponse'
import type { Turn } from '../providers/codex/protocol/v2/Turn'
import type { TurnStartParams } from '../providers/codex/protocol/v2/TurnStartParams'
import { JsonRpcClient } from '../providers/jsonrpc'
import { codexConfigPath, codexLockdown, mcpServerCache } from '../providers/codex/lockdown'
import { usesConnectors } from './connectors'
import { TASKS, parseOutput } from './prompts'
import {
  HOUSEKEEPING_MODELS,
  HOUSEKEEPING_TIMEOUT_MS,
  type Housekeeper,
  type HousekeepingResult,
  type HousekeepingTask,
  LiveCalls,
  runCall,
} from './types'

export interface CodexHousekeeperDeps {
  binPath?: string
  spawn?: (bin: string, args: string[]) => ChildLike
  timeoutMs?: number
  /** The user's Codex config.toml, whose mtime and size say when the cached MCP server list is stale. */
  configPath?: string
}

/**
 * One ephemeral Terra thread per task in its own app-server child, so a timeout can kill it. Never writes and
 * never reaches out: read-only sandbox, approvalPolicy never, web search off, no turn-end notify program, every
 * feature in DISABLED_FEATURES off, and the user's own MCP servers off (config.toml can pre-approve their tools).
 * It has no connectors, so it rejects the connector task (the ticket refresh): createHousekeeper routes it to Claude.
 */
export class CodexHousekeeper implements Housekeeper {
  private calls = new LiveCalls()
  /** The user's MCP server names, listed again when config.toml changes or a listing failed. */
  private userServers = mcpServerCache()

  constructor(private deps: CodexHousekeeperDeps = {}) {}

  dispose(): void {
    this.calls.dispose()
  }

  async run<T>(task: HousekeepingTask, input: string, atSend?: () => string): Promise<HousekeepingResult<T>> {
    if (usesConnectors(task)) throw new Error(`housekeeping ${task}: the Codex backend has no connectors; ${task} runs on Claude`)
    const started = Date.now()
    const bin = this.deps.binPath ?? codexBinPath()
    const value = await runCall(this.calls, task, this.deps.timeoutMs ?? HOUSEKEEPING_TIMEOUT_MS, {
      spawn: () => (this.deps.spawn ? this.deps.spawn(bin, ['app-server']) : defaultSpawn(bin)),
      parse: (child, cwd) => this.turn(task, atSend ?? (() => input), cwd, child),
    })
    return { value: value as T, model: HOUSEKEEPING_MODELS.codex, backend: 'codex', ms: Date.now() - started }
  }

  private async turn(task: HousekeepingTask, input: () => string, cwd: string, child: ChildLike): Promise<unknown> {
    const stderr = collectStderr(child.stderr)
    const rpc = new JsonRpcClient(child.stdout, child.stdin, 'codex app-server')
    let finalText: string | null = null
    let settle!: { resolve: (turn: Turn) => void; reject: (err: Error) => void }
    const completed = new Promise<Turn>((resolve, reject) => (settle = { resolve, reject }))
    completed.catch(() => {}) // a request failure can win the race before anyone awaits this

    child.on('error', (err) => settle.reject(new Error(`housekeeping ${task}: codex failed to start: ${err.message}`)))
    child.on('close', (code, signal) =>
      settle.reject(new Error(withStderr(`housekeeping ${task}: codex app-server exited (${signal ? `signal ${signal}` : `code ${code}`})`, stderr))),
    )
    rpc.onServerRequest = (id) => rpc.respondError(id, -32000, 'Orbit housekeeping never approves anything')
    rpc.onNotification = (method, params) => {
      const p = params as { item?: { type: string; text?: string }; turn?: Turn }
      if (method === 'item/completed' && p.item?.type === 'agentMessage') finalText = p.item.text ?? null
      if (method === 'turn/completed' && p.turn) settle.resolve(p.turn)
    }

    await rpc.request('initialize', CODEX_INITIALIZE)
    rpc.notify('initialized')
    const servers = await this.userServers((m, p) => rpc.request(m, p), this.deps.configPath ?? codexConfigPath())
    const lockdown = codexLockdown(servers)
    const threadParams: ThreadStartParams = { model: HOUSEKEEPING_MODELS.codex, cwd, ephemeral: true, ...lockdown }
    const { thread } = (await rpc.request('thread/start', threadParams)) as ThreadStartResponse
    const turnParams: TurnStartParams = {
      threadId: thread.id,
      ...(task === 'screen_slack' && { effort: 'low' as const }),
      input: [{ type: 'text', text: TASKS[task].prompt(input()), text_elements: [] }],
      outputSchema: TASKS[task].schema as TurnStartParams['outputSchema'],
    }
    await rpc.request('turn/start', turnParams)
    const turn = await completed
    if (turn.status !== 'completed') {
      throw new Error(`housekeeping ${task}: codex turn ${turn.status}: ${turn.error?.message ?? 'no error message'}`)
    }
    return parseOutput(task, finalText ?? '')
  }
}

function defaultSpawn(bin: string): ChildLike {
  assertCodexBin(bin)
  return spawnChild(bin, ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'] })
}
