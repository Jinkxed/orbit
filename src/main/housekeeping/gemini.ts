import { execFile, spawn as spawnChild } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { errorMessage } from '../../shared/errors'
import { GEMINI_FASTEST } from '../../shared/models'
import { pidAlive } from '../outside/liveness'
import { orbitHome } from '../paths'
import { withDeadline } from '../timeout'
import {
  AGY_ACP_ARGS, type ConfigOption, denial, GEMINI_INITIALIZE, NOT_SIGNED_IN, notSignedIn, offered, type SessionUpdate,
} from '../providers/gemini/adapter'
import { AGENT_CHECK_MS, toollessAgentMarkdown, ToollessGuard, writeAgent } from '../providers/gemini/agentDef'
import { resolveGeminiBin } from '../providers/gemini/binary'
import { geminiBrainDir } from '../providers/gemini/transcript'
import { type ChildLike, collectStderr, retryingLookup, withStderr } from '../providers/common'
import { JsonRpcClient, JsonRpcError } from '../providers/jsonrpc'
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

/** The tool-less agy agent every call runs as (agentDef.ts), written into the call's scratch folder. */
export const HOUSEKEEPING_AGENT = 'orbit-housekeeping'
const HOUSEKEEPING_AGENT_MD = toollessAgentMarkdown(HOUSEKEEPING_AGENT)

/** HOUSEKEEPING_MODELS.gemini as agy's ACP session config: the model and its thinking level. */
const ACP_CONFIG = { model: GEMINI_FASTEST.model, thought_level: GEMINI_FASTEST.effort }

/** How long a request cut off by agy closing its output waits for agy's exit, which carries the reason. */
const EXIT_WAIT_MS = 2_000

/**
 * The argument list for one call: agy's ACP server with telemetry off (Orbit's privacy floor; print mode has no way to
 * turn it off), running every session as the housekeeping agent, its log in the call's scratch folder so it goes with it.
 */
export const geminiArgs = (cwd: string): string[] => [...AGY_ACP_ARGS, '--agent', HOUSEKEEPING_AGENT, '--log-file', join(cwd, 'agy.log')]

/** The prompt one call sends: the task's own, then the output shape ACP cannot enforce. */
export const geminiPrompt = (task: HousekeepingTask, input: string): string =>
  `${TASKS[task].prompt(input)}\n\nReply with only one JSON object matching this JSON Schema, with no other text and no code fence:\n` +
  JSON.stringify(TASKS[task].schema)

/** agy names conversations by UUID; anything else is never used in a path. */
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Removes a call's saved conversation (every ACP session is saved, about 0.5 MB): `agy conversations clean` deletes its
 * record, and its transcript folder under brain/, which clean leaves, is removed here.
 */
export async function forgetConversation(bin: string, id: string, brainDir = geminiBrainDir()): Promise<void> {
  if (!CONVERSATION_ID.test(id)) throw new Error(`not an agy conversation id: ${id}`)
  // Only agy's own answer for this id (exit 1) means it is gone already: never saved, or removed. Any other failure
  // rejects, so the conversation stays pending for the next sweep.
  const missing = `conversation "${id}" not found`
  await new Promise<void>((resolve, reject) =>
    execFile(bin, ['conversations', 'clean', '-y', id], { cwd: tmpdir(), timeout: 30_000 }, (err, _out, stderr) =>
      err && !String(stderr).includes(missing) ? reject(err) : resolve(),
    ),
  )
  await rm(join(brainDir, id), { recursive: true, force: true })
}

/**
 * Conversations housekeeping calls opened and have not removed: one empty `<pid>-<id>` marker each under ORBIT_HOME, so
 * Orbit processes sharing a home never touch each other's; the markers of a process that is gone are orphans.
 */
export class PendingConversations {
  constructor(
    readonly dir = join(orbitHome(), 'gemini-housekeeping-conversations'),
    private alive: (pid: number) => boolean = pidAlive,
  ) {}

  /** A failed write only warns: the call goes on, and only a crash before its own removal would then leave it behind. */
  add(id: string): void {
    try {
      mkdirSync(this.dir, { recursive: true })
      writeFileSync(join(this.dir, `${process.pid}-${id}`), '')
    } catch (err) {
      console.warn(`[orbit] could not record pending agy conversation ${id} in ${this.dir}: ${errorMessage(err)}`)
    }
  }

  /** Removes this process's own marker for `id`. */
  remove(id: string): void {
    rmSync(join(this.dir, `${process.pid}-${id}`), { force: true })
  }

  /** Removes the markers for `id` whose process is gone (the sweep's, once it removed the conversation). */
  removeOrphan(id: string): void {
    for (const m of this.markers()) if (m.id === id && !this.alive(m.pid)) rmSync(join(this.dir, m.name), { force: true })
  }

  /** The ids whose process is gone. */
  orphans(): string[] {
    return [...new Set(this.markers().flatMap((m) => (this.alive(m.pid) ? [] : [m.id])))]
  }

  /** Every marker, with its process and conversation; this process's own too. */
  markers(): { name: string; pid: number; id: string }[] {
    let names: string[]
    try {
      names = readdirSync(this.dir)
    } catch {
      return []
    }
    return names.flatMap((name) => {
      const m = /^(\d+)-(.+)$/.exec(name)
      return m ? [{ name, pid: Number(m[1]), id: m[2]! }] : []
    })
  }
}

/**
 * Removes every orphaned conversation in `pending` (left by an Orbit process that is gone); the binary is looked up
 * only when there is one. A removal that fails stays pending for the next sweep. Returns how many went.
 */
export async function sweepConversations(
  pending: PendingConversations,
  bin: () => Promise<string>,
  forget: (bin: string, id: string) => Promise<void> = forgetConversation,
): Promise<number> {
  const ids = pending.orphans()
  if (ids.length === 0) return 0
  const found = await bin()
  let removed = 0
  for (const id of ids) {
    try {
      await forget(found, id)
      pending.removeOrphan(id)
      removed++
    } catch (err) {
      console.warn(`[orbit] could not remove leftover agy conversation ${id}: ${errorMessage(err)}`)
    }
  }
  return removed
}

export interface GeminiHousekeeperDeps {
  bin?: () => Promise<string>
  spawn?: (bin: string, args: string[], opts: { cwd: string }) => ChildLike
  /** Removes a call's saved conversation; defaults to forgetConversation. */
  forget?: (bin: string, conversationId: string) => Promise<void>
  /** Where calls' conversations are recorded until removed; defaults to the file under ORBIT_HOME. */
  pending?: PendingConversations
  timeoutMs?: number
  /** How long a session may take to report its commands (the agent check). */
  agentCheckMs?: number
}

const noop = (): void => {}

/**
 * One `agy acp` child per task on the fast Gemini model, as the tool-less housekeeping agent, in a fresh empty folder:
 * one ACP session, one prompt. Every saved conversation is removed once its child has exited, and recorded (pending)
 * until then, so one a quit or crash cut short is removed by the next launch's sweep.
 */
export class GeminiHousekeeper implements Housekeeper {
  /** The agy binary, looked up once, and again after a failed lookup or call. */
  private bin = retryingLookup(() => (this.deps.bin ?? resolveGeminiBin)())
  private calls = new LiveCalls()
  private pending: PendingConversations
  /** Per call, the removal of its saved conversation once its child exits; dispose waits for these. */
  private cleanups = new Set<Promise<void>>()

  constructor(private deps: GeminiHousekeeperDeps = {}) {
    this.pending = deps.pending ?? new PendingConversations()
  }

  async run<T>(task: HousekeepingTask, input: string): Promise<HousekeepingResult<T>> {
    if (usesConnectors(task)) throw new Error(`housekeeping ${task}: the Gemini backend has no connectors; ${task} runs on Claude`)
    const started = Date.now()
    let bin = ''
    let conversationId: string | null = null
    let exited: Promise<void> = Promise.resolve()
    const call = runCall(this.calls, task, this.deps.timeoutMs ?? HOUSEKEEPING_TIMEOUT_MS, {
      prepare: async () => {
        bin = await this.bin.get()
      },
      spawn: (cwd) => {
        writeAgent(cwd, HOUSEKEEPING_AGENT, HOUSEKEEPING_AGENT_MD)
        const child = (this.deps.spawn ?? defaultSpawn)(bin, geminiArgs(cwd), { cwd })
        exited = new Promise<void>((resolve) => {
          child.on('close', () => resolve())
          child.on('error', () => resolve())
        })
        return child
      },
      parse: (child, cwd) =>
        converse(task, child, cwd, geminiPrompt(task, input), this.deps.agentCheckMs ?? AGENT_CHECK_MS, (id) => {
          conversationId = id
          this.pending.add(id)
        }),
    })
    // Removed once the child has exited (a stopped or timed-out one too), outside the call's model-call slot.
    this.track(call.then(noop, noop).then(() => exited).then(() => this.forget(task, bin, conversationId)))
    try {
      const value = await call
      return { value: value as T, model: HOUSEKEEPING_MODELS.gemini, backend: 'gemini', ms: Date.now() - started }
    } catch (err) {
      this.bin.reset()
      throw err
    }
  }

  /** Stops the calls in flight; resolves once every call's saved conversation is removed (those stopped here too). */
  dispose(): Promise<void> {
    this.calls.dispose()
    return Promise.all(this.cleanups).then(noop)
  }

  private track(cleanup: Promise<void>): void {
    this.cleanups.add(cleanup)
    void cleanup.finally(() => this.cleanups.delete(cleanup))
  }

  /** Removes the call's saved conversation, when it opened one; a failure only warns and leaves it pending. */
  private async forget(task: HousekeepingTask, bin: string, id: string | null): Promise<void> {
    if (!id) return
    try {
      await (this.deps.forget ?? forgetConversation)(bin, id)
      this.pending.remove(id)
    } catch (err) {
      console.warn(`[orbit] housekeeping ${task}: could not remove agy conversation ${id}: ${errorMessage(err)}`)
    }
  }
}

/** A reply's JSON, with a code fence around it dropped. */
const unfenced = (text: string): string => text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/, '$1')

/**
 * One call over ACP: a session (its id to `opened` at once) checked to run the housekeeping agent, then the prompt.
 * A tool call, permission request, wider agent, refusal, other stop reason or exit fails it at once.
 */
function converse(task: HousekeepingTask, child: ChildLike, cwd: string, prompt: string, agentCheckMs: number, opened: (id: string) => void): Promise<unknown> {
  const stderr = collectStderr(child.stderr)
  const rpc = new JsonRpcClient(child.stdout, child.stdin, 'agy acp')
  let text = ''
  const guard = new ToollessGuard({
    wider: (other) => `housekeeping ${task}: agy is not running the ${HOUSEKEEPING_AGENT} agent (its session offers /${other})`,
    tool: (u) => `housekeeping ${task}: agy called ${u.name ?? u.title ?? u.kind ?? 'a tool'}; housekeeping runs without tools`,
    unconfirmed: () => `housekeeping ${task}: agy did not report the session's commands, so its agent is unconfirmed`,
  })
  /** The call's first failure: it settles the call, and no request goes out after it. */
  let failure: Error | null = null
  let reject!: (err: Error) => void
  const failed = new Promise<never>((_, r) => (reject = r))
  failed.catch(noop) // a failure before anyone races it is still read below
  const fail = (err: Error) => {
    failure ??= err
    reject(err)
  }
  let sessionId: string | null = null
  const noteSession = (id: unknown) => {
    if (sessionId !== null || typeof id !== 'string' || !CONVERSATION_ID.test(id)) return
    sessionId = id
    opened(id)
  }

  child.on('error', (err) => fail(new Error(`housekeeping ${task}: agy failed to start: ${err.message}`)))
  child.on('close', (code, signal) =>
    fail(new Error(withStderr(`housekeeping ${task}: agy exited (${signal ? `signal ${signal}` : `code ${code}`}) before answering`, stderr))),
  )
  rpc.onServerRequest = (id, method, params) => {
    if (method === 'session/request_permission') {
      rpc.respond(id, denial((params as { options?: { optionId: string; kind: string }[] }).options ?? []))
      fail(new Error(`housekeeping ${task}: agy asked to use a tool; housekeeping runs without tools`))
    } else rpc.respondError(id, -32601, `Orbit housekeeping does not handle ${method}`)
  }
  rpc.onNotification = (method, params) => {
    if (method !== 'session/update') return
    const p = params as { sessionId?: unknown; update?: SessionUpdate }
    noteSession(p.sessionId)
    const u = p.update
    if (!u) return
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text ?? ''
    else {
      const err = guard.onUpdate(u)
      if (err) fail(err)
    }
  }
  const call = (method: string, params: unknown): Promise<unknown> => {
    if (failure) return Promise.reject(failure)
    return rpc.request(method, params).catch((err: unknown) => {
      if (notSignedIn(err)) throw new Error(`housekeeping ${task}: ${NOT_SIGNED_IN}`)
      if (err instanceof JsonRpcError) throw new Error(`housekeeping ${task}: agy refused ${method}: ${err.message}`)
      const reason = `housekeeping ${task}: ${errorMessage(err)}`
      // Its output closed because it is exiting: the exit status and stderr say why, so wait briefly for them.
      return rpc.closed ? withDeadline(failed, EXIT_WAIT_MS, reason) : Promise.reject(new Error(reason))
    })
  }

  const work = (async () => {
    await call('initialize', GEMINI_INITIALIZE)
    const session = (await call('session/new', { cwd, mcpServers: [] })) as { sessionId?: unknown; configOptions?: ConfigOption[] }
    noteSession(session.sessionId)
    if (sessionId === null) throw new Error(`housekeeping ${task}: agy opened no session`)
    await guard.confirmed(agentCheckMs, failed)
    for (const [configId, value] of Object.entries(ACP_CONFIG)) {
      // Already the session's value: nothing to set.
      if (session.configOptions?.find((o) => o.id === configId)?.currentValue === value) continue
      const values = offered(session.configOptions, configId)
      if (values && !values.includes(value)) throw new Error(`housekeeping ${task}: agy does not offer ${configId} ${value} (it offers ${values.join(', ')})`)
      await call('session/set_config_option', { sessionId, configId, value })
    }
    const done = (await call('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] })) as { stopReason?: unknown }
    if (done.stopReason !== 'end_turn') throw new Error(`housekeeping ${task}: agy ended the turn: ${String(done.stopReason)}`)
    return parseOutput(task, unfenced(text))
  })()
  child.stdin.on('error', noop) // a child that died early surfaces through 'close'
  return Promise.race([work, failed])
}

function defaultSpawn(bin: string, args: string[], opts: { cwd: string }): ChildLike {
  return spawnChild(bin, args, { cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'] })
}
