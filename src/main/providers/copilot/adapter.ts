import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { version as orbitVersion } from '../../../../package.json'
import type { UserMessage } from '../../../shared/attachments'
import type { ReportedCommand } from '../../../shared/commands'
import type { ModelInfo } from '../../../shared/models'
import { thoughtHeadline } from '../../../shared/text'
import { lineSplitter } from '../../lines'
import { serialByKey } from '../../serial'
import { SESSION_TOOLS_SERVER, sessionToolsFor } from '../../sessionTools/launch'
import { unlessAborted, waitAtMost, withDeadline } from '../../timeout'
import { assertCommandsOnPath, EventHub, type ChildLike } from '../common'
import { JsonRpcClient, JsonRpcError, type RequestId } from '../jsonrpc'
import type { McpProgress } from '../mcpProgress'
import {
  assertNotStopped, MessageNotDispatchedError, RequestChangedError, RequestGoneError, SignInBeforeStartError, StoppedBeforeSendError,
  type AdapterHold, type NormalizedEvent, type OutgoingMessage, type ProviderAdapter, type RequestAnswer, type RunConfig,
  type TerminalLaunch,
} from '../types'
import { resolveCopilotBin } from './binary'
import { copilotHome } from './record'
import { readCopilotHistory } from './history'
import { assertLocalSession, assertNoRememberedGrants } from './permissions'
import {
  AGENT_MODE, COPILOT_FLAGS, COPILOT_NAMESPACE, MANUAL_REQUIRED, SIGN_IN, configOption, editPaths,
  isAuthError, isSafeCommand, modelsFrom, nativeModel, object, offers, promptBlocks, safeCommands, slashName, validSessionId,
} from './protocol'
import { approval, form, FORM_METHOD, PERMISSION_METHOD, type RequestView } from './requests'

class ProfileChangedError extends MessageNotDispatchedError {}

const PROFILE_CHANGED = 'The Copilot CLI profile changed. Close Copilot terminals and restart Orbit before continuing.'
const SETUP_MS = 60_000
const DRAIN_MS = 5_000
const CANCEL_PERMISSION = { outcome: { outcome: 'cancelled' } }

interface Connection {
  file: string
  env: NodeJS.ProcessEnv
  child: ChildLike
  rpc: JsonRpcClient
  ready: Promise<void>
  initialized: boolean
  disconnected: boolean
  users: number
  load: boolean
  steering: boolean
  image: boolean
  sessions: Map<string, Session>
  requests: Map<RequestId, OpenRequest>
  commands: Map<string, ReportedCommand[]>
}

interface Turn {
  id: string
  nativeId?: string
  started: boolean
  text: string[]
  messageId?: string
  thoughts: string
  headline: string | null
  tools: Map<string, { paths: string[]; summary: string }>
  requests: Map<RequestId, OpenRequest>
  cancelled: boolean
  aborted: boolean
  response: AbortController
  settled: Promise<boolean>
}

interface Session {
  runId: string
  id: string
  conn: Connection
  commands: ReportedCommand[] | null
  options: unknown
  configuring: boolean
  handoff?: Promise<void>
  turn?: Turn
  closed?: Promise<void>
  pending: AbortController
}

interface OpenRequest {
  rpcId: RequestId
  generation: string
  session: Session
  turn: Turn
  view: RequestView
  payload: string
}

interface Opening {
  stop: AbortController
  session: Promise<Session>
  nativeRef?: string
}

export interface CopilotAdapterOptions {
  onModels?: (models: ModelInfo[]) => void
  onSessionClosed?: (nativeRef: string, profile: string) => void
  mcpProgress?: McpProgress
  spawn?: (file: string, args: string[], env: NodeJS.ProcessEnv) => ChildLike
}

/** One ACP connection for interactive runs. A loaded session is published only after its permission checks pass. */
export class CopilotAdapter implements ProviderAdapter {
  readonly provider = 'copilot'

  // Detection can refresh the shell environment. Re-resolve after failed lookups and on each cold start.
  private get env(): NodeJS.ProcessEnv {
    const conn = this.connection
    if (conn?.rpc.closed) this.disconnect(conn, new Error('Copilot CLI closed its output.'))
    const idle = !this.terminal.size && !this.connection?.sessions.size && !this.connection?.users
    const prior = this.connection?.env
    const pathChanged = prior && !prior.ORBIT_COPILOT_BIN && prior.PATH !== process.env.PATH
    if (this.profile !== copilotHome() || (prior && prior.ORBIT_COPILOT_BIN !== process.env.ORBIT_COPILOT_BIN) || (idle && pathChanged)) {
      if (!idle) throw new ProfileChangedError(PROFILE_CHANGED)
      if (this.connection) this.disconnect(this.connection, new Error(PROFILE_CHANGED))
    }
    if (this.connection) return this.connection.env
    const env: NodeJS.ProcessEnv = { ...process.env, COPILOT_ALLOW_ALL: 'false' }
    delete env.COPILOT_ASSISTED_APPROVAL
    return env
  }

  private assertProfile(env: NodeJS.ProcessEnv): void {
    const home = copilotHome(env)
    if (home !== copilotHome() || home !== this.profile || env.ORBIT_COPILOT_BIN !== process.env.ORBIT_COPILOT_BIN)
      throw new ProfileChangedError(PROFILE_CHANGED)
  }

  get profile(): string {
    return copilotHome(this.connection?.env ?? this.terminal.values().next().value ?? process.env)
  }

  private readonly hub = new EventHub()
  private readonly shutdown = new AbortController()
  private readonly sessions = new Map<string, Session>()
  private readonly opening = new Map<string, Opening>()
  private readonly requests = new Map<string, OpenRequest>()
  private readonly released = new Map<string, number>()
  private readonly write = serialByKey<Session>()
  private readonly terminal = new Map<string, NodeJS.ProcessEnv>()
  private connection?: Connection
  private modelSignature: string | undefined

  constructor(private readonly opts: CopilotAdapterOptions = {}) {}

  onEvent(cb: (runId: string, event: NormalizedEvent) => void): () => void {
    return this.hub.onEvent(cb)
  }

  readHistory(ref: string, signal?: AbortSignal, through?: string | number) {
    return readCopilotHistory(ref, signal, through, this.profile)
  }

  async checkLaunch(requiredCommands: readonly string[]): Promise<void> {
    const env = this.env
    if (!this.connection || this.connection.rpc.closed) await resolveCopilotBin(env)
    assertCommandsOnPath(requiredCommands, env)
  }

  checkMessage(message: UserMessage): void {
    const command = slashName(message)
    if (!command) return
    if (!isSafeCommand(command)) throw new Error(`Use /${command} in the Copilot CLI terminal.`)
    if (message.images.length) throw new Error('Copilot CLI commands cannot be sent with attachments.')
  }

  async start(cfg: RunConfig, message: OutgoingMessage, signal?: AbortSignal): Promise<{ nativeRef: string }> {
    assertNotStopped(signal)
    this.checkMessage(message)
    this.checkRun(cfg)
    if (cfg.nativeRef) throw new Error('Use resume to continue an existing Copilot CLI session.')
    if (this.sessions.has(cfg.runId) || this.opening.has(cfg.runId)) throw new Error('This Copilot run is already open.')
    const opening = this.beginOpen(cfg, message.beforeCreate, signal, message.startSignal)
    const session = await this.waitOpen(opening, signal, message.startSignal).catch((error: unknown) => {
      if (error instanceof ProfileChangedError) throw new SignInBeforeStartError(PROFILE_CHANGED)
      if (isAuthError(error)) throw new SignInBeforeStartError(SIGN_IN)
      throw error
    })
    await this.send(session.runId, message, signal)
    return { nativeRef: session.id }
  }

  async resume(cfg: RunConfig & { nativeRef: string }, signal?: AbortSignal, beforeResume?: () => void): Promise<void> {
    assertNotStopped(signal)
    this.checkRun(cfg)
    if (this.terminal.has(cfg.nativeRef)) throw new Error('Close the Copilot CLI terminal before continuing in Orbit.')
    const session = this.sessions.get(cfg.runId)
    if (session && session.id !== cfg.nativeRef) throw new Error('Orbit holds a different Copilot session for this run.')
    if (session?.handoff) throw new MessageNotDispatchedError('The Copilot CLI session is stepping aside for Terminal.')
    if (session && !session.conn.rpc.closed && !session.closed) {
      this.assertProfile(session.conn.env)
      return
    }
    if (session?.closed) await unlessAborted(session.closed, signal)
    assertNotStopped(signal)
    const pending = this.opening.get(cfg.runId)
    if (pending && pending.nativeRef !== cfg.nativeRef) throw new Error('Orbit is opening a different Copilot session for this run.')
    const opening = pending ?? this.beginOpen(cfg, beforeResume, signal)
    await this.waitOpen(opening, signal)
  }

  async send(runId: string, message: OutgoingMessage, signal?: AbortSignal, onNewTurn?: () => UserMessage): Promise<void> {
    assertNotStopped(signal)
    const session = this.sessions.get(runId)
    if (!session) throw new MessageNotDispatchedError('Copilot CLI has no live session for this run.')
    const stop = this.signal(session.pending.signal, signal, message.startSignal)
    const predecessor = !session.turn?.cancelled && !session.turn?.aborted ? session.turn : undefined
    await this.inOrder(session, stop, async () => {
      const command = slashName(message)
      this.checkMessage(message)
      if (command && !session.commands?.some(c => c.name === command)) {
        throw new MessageNotDispatchedError(`Copilot CLI did not advertise /${command} in this session.`)
      }
      const blocks = await unlessAborted(promptBlocks(message, session.conn.image), stop)
      this.assertWritable(session, stop)
      const active = session.turn
      if (active && !active.cancelled && message.beforeWrite) {
        throw new MessageNotDispatchedError('The Copilot session is still busy. Wait for it to finish.')
      }
      const steering = active && !active.cancelled && !command && session.conn.steering && !active.aborted
      if (steering) {
        const injected = await this.steer(session, active, blocks, message, stop)
        if (injected) {
          message.deliveryResult?.(Promise.resolve(true))
          return
        }
      }
      const waiting = session.turn
      if (waiting) await this.waitTurn(waiting, stop)
      if (predecessor && !(await predecessor.settled)) {
        throw new MessageNotDispatchedError('The preceding Copilot turn failed or was interrupted. Send again to start a new turn.')
      }
      const prompt = onNewTurn && predecessor ? await unlessAborted(promptBlocks(onNewTurn(), session.conn.image), stop) : blocks
      this.assertWritable(session, stop)
      message.beforeWrite?.()
      if (!steering) message.onSteerDispatch?.()
      this.assertWritable(session, stop)
      const delivered = this.prompt(session, prompt)
      message.deliveryResult?.(delivered)
    }).catch((err: unknown) => {
      assertNotStopped(stop)
      throw err
    })
  }

  async commands(runId: string): Promise<ReportedCommand[] | null> {
    const session = this.sessions.get(runId)
    return session && !session.conn.rpc.closed ? session.commands : null
  }

  runsAgent(runId: string): boolean {
    const session = this.sessions.get(runId)
    return !!session && !session.closed && !session.conn.rpc.closed
  }

  holdsLive(runId: string): boolean {
    return this.runsAgent(runId)
  }

  hold(runId: string): AdapterHold {
    const session = this.sessions.get(runId)
    return { live: !!session && !session.conn.rpc.closed, goneAt: this.released.get(runId) ?? null }
  }

  releaseWhenIdle(runId: string): void {
    if (this.sessions.has(runId)) void this.stepAside(runId).catch(() => {})
  }

  currentStopTurn(runId: string, nativeRef: string): string | undefined {
    const session = this.sessions.get(runId)
    if (session?.id === nativeRef && !session.conn.rpc.closed && !session.turn?.cancelled) return session.turn?.id
  }

  async interruptCurrentTurn(runId: string, nativeRef: string, turnId: string, beforeWrite: () => void): Promise<boolean> {
    if (this.currentStopTurn(runId, nativeRef) !== turnId) return false
    beforeWrite()
    if (this.currentStopTurn(runId, nativeRef) !== turnId) return false
    await this.interrupt(runId)
    return true
  }

  async interrupt(runId: string): Promise<void> {
    this.opening.get(runId)?.stop.abort(new StoppedBeforeSendError())
    const session = this.sessions.get(runId)
    if (!session) return
    this.withdrawPrepared(session)
    const turn = session.turn
    if (!turn || turn.cancelled) return
    turn.cancelled = true
    this.flush(session, turn, false)
    this.closeRequests(turn)
    session.conn.rpc.notify('session/cancel', { sessionId: session.id })
  }

  currentRequest(runId: string, providerRequestId: string) {
    const req = this.requests.get(providerRequestId)
    if (req?.session.runId !== runId || req.session.turn !== req.turn ||
        req.turn.cancelled || req.turn.aborted || req.session.conn.rpc.closed) return
    return { generation: req.generation, request: req.view.prompt }
  }

  async answer(runId: string, providerRequestId: string, answer: RequestAnswer, generation?: string): Promise<void> {
    const current = this.currentRequest(runId, providerRequestId)
    if (!current) throw new RequestGoneError('This Copilot request is no longer open.')
    if (generation !== undefined && current.generation !== generation) throw new RequestChangedError('This Copilot request changed.')
    const req = this.requests.get(providerRequestId)!
    const result = req.view.reply(answer)
    this.finishRequest(req, result)
  }

  async setModel(runId: string, model: string, beforeWrite?: () => void): Promise<void> {
    const value = nativeModel(model)
    const session = this.sessions.get(runId)
    if (!session || value === undefined) return
    const stop = this.signal(session.pending.signal)
    await this.inOrder(session, stop, async () => {
      this.assertWritable(session, stop)
      if (session.turn) throw new Error('Wait for the Copilot turn to finish before switching models.')
      session.configuring = true
      try {
        await this.setOption(session, 'model', value, beforeWrite)
        this.requireManual(session.options)
        this.publishModels(session.options)
      } finally {
        session.configuring = false
      }
    }, true)
  }

  async stop(runId: string): Promise<void> {
    await this.interrupt(runId)
    await this.opening.get(runId)?.session.catch(() => {})
    const session = this.sessions.get(runId)
    if (session) await this.closeSession(session)
  }

  async stepAside(runId: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const opening = this.opening.get(runId)
    if (opening) await unlessAborted(opening.session, signal)
    const session = this.sessions.get(runId)
    if (!session) return
    if (session.handoff) return unlessAborted(session.handoff, signal)
    this.withdrawPrepared(session)
    const handoff = async () => {
      // A model switch may already be on the wire. Its confirmed result must reach Orbit before close.
      await unlessAborted(this.write(session, async () => {}), signal)
      if (session.turn) await this.waitTurn(session.turn, signal)
      signal?.throwIfAborted()
      await this.closeSession(session)
    }
    session.handoff = handoff().finally(() => { session.handoff = undefined })
    await session.handoff
  }

  async terminalLaunch(cfg: RunConfig & { nativeRef: string }): Promise<TerminalLaunch> {
    this.checkRun(cfg)
    await this.stepAside(cfg.runId)
    // The supervisor may already have closed the last session for handoff. Keep its CLI even if PATH refreshed.
    const connection = this.connection?.rpc.closed ? undefined : this.connection
    const env = connection?.env ?? this.env
    this.assertProfile(env)
    await assertLocalSession(env, cfg.nativeRef)
    const file = connection?.file ?? await resolveCopilotBin(env)
    this.assertProfile(env)
    if (this.terminal.has(cfg.nativeRef) || this.connection?.sessions.has(cfg.nativeRef) ||
        [...this.opening.values()].some(o => o.nativeRef === cfg.nativeRef)) {
      throw new Error('This Copilot session is already open.')
    }
    const tools = sessionToolsFor(cfg, 'copilot')
    const args = [...COPILOT_FLAGS, `--resume=${cfg.nativeRef}`]
    if (tools) args.push('--additional-mcp-config', JSON.stringify({
      mcpServers: { [SESSION_TOOLS_SERVER]: { ...tools, type: 'local', tools: ['*'] } },
    }))
    this.terminal.set(cfg.nativeRef, env)
    return { file, args, env: { ...env }, end: () => {
      if (this.terminal.delete(cfg.nativeRef)) this.opts.onSessionClosed?.(cfg.nativeRef, copilotHome(env))
    } }
  }

  dispose(): void {
    this.shutdown.abort(new Error('GitHub Copilot CLI is closing with Orbit.'))
    if (this.connection) this.disconnect(this.connection, new Error('GitHub Copilot CLI closed with Orbit.'), true)
  }

  private checkRun(cfg: RunConfig): void {
    if (cfg.forkFrom || cfg.extraFolders?.length || cfg.tools === 'none' || cfg.endsWithOrbit || cfg.chrome) {
      throw new Error('Copilot CLI in Orbit supports interactive sessions in a single working folder.')
    }
    if (cfg.nativeRef !== undefined && !validSessionId(cfg.nativeRef)) throw new Error('Invalid Copilot CLI session id.')
    nativeModel(cfg.model)
  }

  private signal(...signals: (AbortSignal | undefined)[]): AbortSignal {
    return AbortSignal.any([this.shutdown.signal, ...signals.filter((s): s is AbortSignal => s !== undefined)])
  }

  private beginOpen(
    cfg: RunConfig, beforeOpen: (() => void) | undefined, signal?: AbortSignal, startSignal?: AbortSignal,
  ): Opening {
    const stop = new AbortController()
    const setup = this.signal(stop.signal, signal, startSignal)
    const session = this.openSession(cfg, beforeOpen, setup).finally(() => this.opening.delete(cfg.runId))
    const opening = { stop, session, nativeRef: cfg.nativeRef }
    this.opening.set(cfg.runId, opening)
    return opening
  }

  private async waitOpen(opening: Opening, signal?: AbortSignal, startSignal?: AbortSignal): Promise<Session> {
    const wait = this.signal(opening.stop.signal, signal, startSignal)
    try {
      return await unlessAborted(opening.session, wait)
    } catch (err) {
      assertNotStopped(wait)
      throw err
    }
  }

  private async openSession(cfg: RunConfig, beforeOpen: (() => void) | undefined, signal: AbortSignal): Promise<Session> {
    const nativeRef = cfg.nativeRef
    const tools = sessionToolsFor(cfg, 'copilot')
    const params = { cwd: cfg.folder, mcpServers: tools ? [{ name: SESSION_TOOLS_SERVER, ...tools, env: [] }] : [] }
    const env = this.env
    const cold = !this.connection?.initialized || this.connection.rpc.closed
    if (cold) await assertNoRememberedGrants(cfg.folder, env, signal, nativeRef)
    const conn = await this.connect(signal, env)
    conn.users++
    let id: string | undefined
    let owned = false
    try {
      if (nativeRef && !conn.load) throw new Error('This Copilot CLI does not support loading sessions over ACP.')
      if (nativeRef && (this.terminal.has(nativeRef) || conn.sessions.has(nativeRef) ||
          [...this.opening].some(([runId, o]) => runId !== cfg.runId && o.nativeRef === nativeRef))) {
        throw new Error('This Copilot session is already open.')
      }
      await assertNoRememberedGrants(cfg.folder, conn.env, signal, nativeRef)
      signal.throwIfAborted()
      this.assertProfile(env)
      beforeOpen?.()
      signal.throwIfAborted()
      if (conn.rpc.closed) throw new Error('Copilot CLI disconnected before opening the session.')
      // Keep the response when a caller stops waiting. Its native id is needed to close a late creation.
      const result = object(await this.call(conn, nativeRef ? 'session/load' : 'session/new',
        nativeRef ? { ...params, sessionId: nativeRef } : params))
      if (nativeRef && result.sessionId !== undefined && result.sessionId !== nativeRef) {
        throw new Error('Copilot CLI returned a different session id on load.')
      }
      const ref = nativeRef ?? result.sessionId
      if (!validSessionId(ref) || conn.sessions.has(ref)) throw new Error('Copilot CLI returned an invalid or already open session id.')
      id = ref
      const session: Session = {
        id, runId: cfg.runId, conn, commands: conn.commands.get(id) ?? null, options: result.configOptions,
        configuring: true, pending: new AbortController(),
      }
      signal.throwIfAborted()
      conn.sessions.set(id, session)
      // Session load can restore a grant written while the CLI was opening its journal.
      if (nativeRef) await assertNoRememberedGrants(cfg.folder, conn.env, signal, nativeRef)
      await this.configure(session, cfg.model, signal)
      signal.throwIfAborted()
      if (conn.rpc.closed) throw new Error('Copilot CLI closed while opening the session.')
      session.configuring = false
      this.publishModels(session.options, result.models)
      this.sessions.set(cfg.runId, session)
      owned = true
      if (!nativeRef) this.emit(session, { type: 'run.started', nativeRef: id })
      return session
    } catch (err) {
      if (id && !owned) {
        conn.sessions.delete(id)
        await this.closeNative(conn, id).catch(() => {})
      }
      if (isAuthError(err)) {
        this.publishModels(undefined, { availableModels: [] })
        if (conn.sessions.size === 0 && conn.users === 1) this.disconnect(conn, new Error(SIGN_IN))
        throw new Error(SIGN_IN)
      }
      throw err
    } finally {
      conn.users--
      if (conn.users === 0) conn.commands.clear()
    }
  }

  private async configure(session: Session, model: string, signal: AbortSignal): Promise<void> {
    for (const [id, value] of [['mode', AGENT_MODE], ['allow_all', 'off']] as const) {
      signal.throwIfAborted()
      const option = configOption(session.options, id)
      if (option.currentValue === value) continue
      if (!offers(option, value)) throw new Error(MANUAL_REQUIRED)
      await this.setOption(session, id, value)
    }
    const value = nativeModel(model)
    signal.throwIfAborted()
    if (value !== undefined) await this.setOption(session, 'model', value)
    this.requireManual(session.options)
  }

  private async setOption(session: Session, id: string, value: string, beforeWrite?: () => void): Promise<void> {
    const option = configOption(session.options, id)
    if (option.currentValue === value) return
    if (!offers(option, value)) throw new Error(`Copilot CLI did not offer the requested ${id} setting.`)
    beforeWrite?.()
    const result = object(await this.call(session.conn, 'session/set_config_option', { sessionId: session.id, configId: id, value }))
    if (result.configOptions !== undefined) session.options = result.configOptions
    if (configOption(session.options, id).currentValue !== value) throw new Error(`Copilot CLI did not confirm the ${id} setting.`)
  }

  private requireManual(options: unknown): void {
    if (!manualOptions(options)) throw new Error(MANUAL_REQUIRED)
  }

  private publishModels(options: unknown, models?: unknown): void {
    if (!this.opts.onModels) return
    const list = modelsFrom(options, models)
    if (!list) return
    const signature = JSON.stringify(list)
    if (signature === this.modelSignature) return
    this.modelSignature = signature
    this.opts.onModels(list)
  }

  private async inOrder<T>(session: Session, signal: AbortSignal, run: () => Promise<T>, confirm = false): Promise<T> {
    const next = this.write(session, async () => {
      this.assertWritable(session, signal)
      return run()
    })
    return confirm ? next : unlessAborted(next, signal)
  }

  private assertWritable(session: Session, signal: AbortSignal): void {
    assertNotStopped(signal)
    if (session.closed || session.handoff || session.conn.rpc.closed || this.sessions.get(session.runId) !== session) {
      throw new MessageNotDispatchedError('The Copilot CLI session closed before the message was sent.')
    }
    this.assertProfile(session.conn.env)
    this.requireManual(session.options)
  }

  private async waitTurn(turn: Turn, signal?: AbortSignal): Promise<void> {
    const settled = turn.cancelled ? waitAtMost(turn.settled, DRAIN_MS) : turn.settled.then(() => true)
    if (!await unlessAborted(settled, signal)) {
      throw new MessageNotDispatchedError('Copilot CLI is still stopping the preceding turn.')
    }
  }

  private async steer(session: Session, turn: Turn, prompt: unknown[], message: OutgoingMessage, signal: AbortSignal): Promise<boolean> {
    message.onSteerDispatch?.()
    this.assertWritable(session, signal)
    let result: Record<string, unknown>
    try {
      result = object(await this.call(session.conn, '_session/steering', { sessionId: session.id, prompt }))
    } catch (err) {
      if (err instanceof JsonRpcError && err.code === -32601) {
        session.conn.steering = false
        assertNotStopped(signal)
        return false
      }
      if (isAuthError(err)) throw new Error(SIGN_IN)
      throw new Error('Copilot CLI did not confirm delivery of this steer.', { cause: err })
    }
    if (result.outcome === 'injected') return true
    if (result.outcome === 'promptRequired' && result.reason === 'noRunningTurn') {
      assertNotStopped(signal)
      if (await unlessAborted(turn.settled, signal)) return false
      throw new MessageNotDispatchedError('The preceding Copilot turn failed or was interrupted before the steer.')
    }
    throw new MessageNotDispatchedError('Copilot CLI declined the steer.')
  }

  private prompt(session: Session, prompt: unknown[]): Promise<boolean> {
    const turn: Turn = {
      id: randomUUID(), started: false, text: [], thoughts: '', headline: null, tools: new Map(), requests: new Map(),
      cancelled: false, aborted: false, response: new AbortController(), settled: Promise.resolve(false),
    }
    session.turn = turn
    const request = session.conn.rpc.request('session/prompt', { sessionId: session.id, prompt }, turn.response.signal)
    turn.settled = request.then(result => {
      const reason = object(result).stopReason
      if (reason === 'refusal') return this.endTurn(session, turn, new Error('Copilot CLI refused the request.'))
      if (reason !== 'end_turn' && reason !== 'cancelled') {
        return this.endTurn(session, turn, new Error('Copilot CLI ended the prompt before completing it.'))
      }
      if (reason === 'cancelled') turn.aborted = true
      return this.endTurn(session, turn)
    }, err => this.endTurn(session, turn, err))
    return turn.settled
  }

  private startTurn(session: Session, turn: Turn): void {
    if (turn.started) return
    turn.started = true
    this.emit(session, { type: 'turn.started', turnId: turn.nativeId ?? turn.id })
  }

  private endTurn(session: Session, turn: Turn, err?: unknown): boolean {
    if (session.turn !== turn) return false
    const interrupted = turn.cancelled || turn.aborted
    if (!this.shutdown.signal.aborted) this.startTurn(session, turn)
    session.turn = undefined
    turn.response.abort()
    this.closeRequests(turn)
    this.opts.mcpProgress?.clear(session.runId)
    if (this.shutdown.signal.aborted) return false
    this.flush(session, turn, !err && !interrupted)
    const turnId = turn.nativeId ?? turn.id
    if (err && !turn.cancelled) {
      if (isAuthError(err)) {
        this.publishModels(undefined, { availableModels: [] })
        void this.closeSession(session).then(() => {
          if (!session.conn.sessions.size && !session.conn.users) this.disconnect(session.conn, new Error(SIGN_IN))
        }, () => {})
      }
      this.emit(session, { type: 'run.failed', turnId, message: isAuthError(err) ? SIGN_IN : err instanceof Error ? err.message : 'Copilot CLI failed.' })
    } else {
      this.emit(session, { type: 'turn.completed', turnId, ...(interrupted && { interrupted: true }) })
    }
    return !err && !interrupted
  }

  private withdrawPrepared(session: Session): void {
    session.pending.abort(new StoppedBeforeSendError())
    session.pending = new AbortController()
  }

  private closeSession(session: Session): Promise<void> {
    if (session.closed) return session.closed
    this.withdrawPrepared(session)
    session.closed = this.closeNative(session.conn, session.id).then(() => {
      if (session.turn) this.endTurn(session, session.turn)
      this.forget(session)
    }, err => {
      session.closed = undefined
      throw err
    })
    return session.closed
  }

  private async closeNative(conn: Connection, id: string): Promise<void> {
    if (conn.rpc.closed) return
    await this.call(conn, 'session/close', { sessionId: id })
  }

  private forget(session: Session): void {
    if (this.sessions.get(session.runId) === session) {
      this.sessions.delete(session.runId)
      this.released.set(session.runId, Date.now())
      this.opts.onSessionClosed?.(session.id, copilotHome(session.conn.env))
    }
    session.conn.sessions.delete(session.id)
    session.conn.commands.delete(session.id)
    this.hub.forget(session.runId)
  }

  private async connect(signal: AbortSignal, env: NodeJS.ProcessEnv): Promise<Connection> {
    signal.throwIfAborted()
    if (this.connection?.rpc.closed) this.disconnect(this.connection, new Error('Copilot CLI closed its output.'))
    const file = this.connection?.file ?? await unlessAborted(resolveCopilotBin(env), signal)
    signal.throwIfAborted()
    this.assertProfile(env)
    const conn = this.connection ??= this.spawnConnection(file, env)
    conn.users++
    try {
      await unlessAborted(conn.ready, signal)
      return conn
    } finally {
      conn.users--
      if (!conn.initialized && conn.users === 0) this.disconnect(conn, new Error('Copilot CLI setup stopped.'))
    }
  }

  private spawnConnection(file: string, env: NodeJS.ProcessEnv): Connection {
    const args = ['--acp', ...COPILOT_FLAGS]
    const child = this.opts.spawn?.(file, args, env) ?? spawn(file, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    const rpc = new JsonRpcClient(child.stdout, child.stdin, 'Copilot CLI')
    let signInRequired = false
    const stderr = lineSplitter(line => { signInRequired ||= isAuthError(new Error(line)) }, 2048)
    child.stderr.on('data', stderr).once('end', () => stderr.flush())
    const conn: Connection = {
      child, file, env, rpc, ready: Promise.resolve(), initialized: false, disconnected: false, users: 0,
      load: false, steering: false, image: false, sessions: new Map(), requests: new Map(), commands: new Map(),
    }
    let spawned!: () => void
    let exited!: (error: Error) => void
    const started = new Promise<void>((resolve, reject) => { spawned = resolve; exited = reject })
    const gone = (error: Error) => {
      exited(error)
      this.disconnect(conn, error)
    }
    child.on('spawn', spawned)
    child.on('error', gone)
    child.on('exit', (code, signal) => gone(new Error(signInRequired ? SIGN_IN :
      `GitHub Copilot CLI exited (${signal ?? code}). Check the CLI in Terminal and retry.`)))
    rpc.onNotification = (method, params) => this.notification(conn, method, object(params))
    rpc.onServerRequest = (id, method, params) => this.serverRequest(conn, id, method, object(params))
    conn.ready = started.then(async () => {
      const result = object(await this.call(conn, 'initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'orbit', title: 'Orbit', version: orbitVersion },
        clientCapabilities: {
          elicitation: { form: {} },
          _meta: { [COPILOT_NAMESPACE]: { interactive: true, approveReadOnlyShellCommands: false,
            events: ['assistant.turn_start', 'assistant.idle', 'session.idle'] } },
        },
      }))
      const agent = object(result.agentCapabilities)
      const meta = object(result._meta)
      if (result.protocolVersion !== 1 || object(meta[COPILOT_NAMESPACE]).approveReadOnlyShellCommands !== false ||
          !isCapability(object(agent.sessionCapabilities).close)) {
        throw new Error('Update GitHub Copilot CLI to a version with ACP v1 Manual permissions and session close.')
      }
      conn.load = agent.loadSession === true
      conn.steering = object(meta.steering).supported === true
      conn.image = object(agent.promptCapabilities).image === true
      conn.initialized = true
    }).catch(err => {
      this.disconnect(conn, err)
      throw isAuthError(err) ? new Error(SIGN_IN) : err
    })
    return conn
  }

  private disconnect(conn: Connection, error: Error, quiet = false): void {
    if (conn.disconnected) return
    conn.disconnected = true
    if (this.connection === conn) this.connection = undefined
    conn.rpc.close(error)
    for (const session of conn.sessions.values()) {
      if (session.turn && !quiet) this.endTurn(session, session.turn, error)
      else if (session.turn) {
        this.closeRequests(session.turn)
        this.opts.mcpProgress?.clear(session.runId)
        session.turn = undefined
      }
      this.forget(session)
    }
    conn.commands.clear()
    conn.child.kill()
  }

  private call(conn: Connection, method: string, params: unknown): Promise<unknown> {
    const timer = new AbortController()
    const message = `Copilot CLI did not answer ${method}.`
    return withDeadline(conn.rpc.request(method, params, timer.signal), SETUP_MS, message, () => timer.abort(new Error(message)))
  }

  private notification(conn: Connection, method: string, params: Record<string, unknown>): void {
    const { sessionId } = params
    if (typeof sessionId !== 'string') return
    const session = conn.sessions.get(sessionId)
    const update = object(params.update)
    if (method === 'session/update' && update.sessionUpdate === 'available_commands_update') {
      const commands = safeCommands(update.availableCommands)
      if (session) session.commands = commands
      else if (conn.users && commands) conn.commands.set(sessionId, commands)
      return
    }
    if (!session) return
    if (method === 'session/update' && ['config_option_update', 'current_mode_update'].includes(String(update.sessionUpdate))) {
      if (update.sessionUpdate === 'config_option_update') session.options = update.configOptions
      if (session.configuring) return
      const unsafeMode = update.sessionUpdate === 'current_mode_update' && update.currentModeId !== AGENT_MODE
      if (unsafeMode) session.options = undefined
      const manual = manualOptions(session.options)
      if (!manual && session.turn) {
        const turn = session.turn
        session.conn.rpc.notify('session/cancel', { sessionId })
        this.endTurn(session, turn, new Error(MANUAL_REQUIRED))
        void this.closeSession(session).catch(() => {})
      }
      if (manual) this.publishModels(session.options)
      return
    }
    const turn = session.turn
    if (!turn || turn.cancelled) return // session/load replays the native thread; Orbit imports it separately.
    if (method === `${COPILOT_NAMESPACE}/sessionEvent` && !params.agentId) {
      const data = object(params.data)
      if (params.type === 'assistant.turn_start') {
        if (!turn.started && typeof data.interactionId === 'string') turn.nativeId = data.interactionId
        this.startTurn(session, turn)
        this.hub.heartbeat(session.runId)
      } else if (params.type === 'session.idle' || params.type === 'assistant.idle') {
        if (data.aborted === true) {
          turn.aborted = true
          this.closeRequests(turn)
        }
      }
      return
    }
    if (method !== 'session/update' || update.sessionUpdate === 'user_message_chunk') return
    this.updateTurn(session, turn, update)
  }

  private updateTurn(session: Session, turn: Turn, update: Record<string, unknown>): void {
    const content = object(update.content)
    const text = content.type === 'text' && typeof content.text === 'string' ? content.text : ''
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        if (!text) break
        const id = typeof update.messageId === 'string' ? update.messageId : undefined
        if (id && turn.messageId && id !== turn.messageId) this.flush(session, turn, false)
        turn.messageId = id ?? turn.messageId
        turn.text.push(text)
        break
      }
      case 'agent_thought_chunk': {
        turn.thoughts = (turn.thoughts + text).slice(0, 1024)
        const headline = thoughtHeadline(turn.thoughts)
        if (headline && headline !== turn.headline && (text.includes('\n') || !turn.headline)) {
          turn.headline = headline
          this.startTurn(session, turn)
          this.emit(session, { type: 'thought', text: headline })
        }
        break
      }
      case 'tool_call':
      case 'tool_call_update':
        this.toolUpdate(session, turn, update)
        break
      case 'plan': {
        const entry = Array.isArray(update.entries) ? update.entries.map(object).find(e => e.status === 'in_progress') : undefined
        const headline = thoughtHeadline(entry?.content)
        if (headline && headline !== turn.headline) {
          turn.headline = headline
          this.startTurn(session, turn)
          this.emit(session, { type: 'thought', text: headline })
        }
        break
      }
    }
    this.hub.heartbeat(session.runId)
  }

  private toolUpdate(session: Session, turn: Turn, update: Record<string, unknown>): void {
    const { toolCallId: id, title, kind, status } = update
    if (typeof id !== 'string' || !id) return
    const progress = this.opts.mcpProgress
    if (!turn.tools.has(id) && update.sessionUpdate === 'tool_call') {
      this.startTurn(session, turn)
      this.flush(session, turn, false)
      const summary = typeof title === 'string' ? title : 'Copilot tool'
      const paths = kind === 'edit' ? editPaths(update) : []
      turn.tools.set(id, { paths, summary })
      this.emit(session, { type: 'tool.started', name: typeof kind === 'string' ? kind : 'tool', summary, ...(paths.length && { paths }) })
      progress?.start(session.runId, id, summary, turn.id)
    }
    if (!turn.tools.has(id)) return
    if (status === 'completed' || status === 'failed') {
      const { paths } = turn.tools.get(id)!
      turn.tools.delete(id)
      if (status === 'completed' && paths.length) this.emit(session, { type: 'files.written', paths })
      progress?.finish(session.runId, id, turn.id)
    } else if (typeof update.progress === 'string') progress?.update(session.runId, id, update.progress, turn.id)
  }

  private serverRequest(conn: Connection, id: RequestId, method: string, params: Record<string, unknown>): void {
    const session = typeof params.sessionId === 'string' ? conn.sessions.get(params.sessionId) : undefined
    const turn = session?.turn
    if (method !== PERMISSION_METHOD && method !== FORM_METHOD) {
      conn.rpc.respondError(id, -32601, 'Orbit does not implement this Copilot ACP client method.')
      conn.rpc.forget(id)
      return
    }
    const payload = JSON.stringify({ method, params })
    const old = conn.requests.get(id)
    if (old) {
      // A different request cannot borrow a displayed approval, even under the same RPC id.
      if (old.payload !== payload && this.requests.has(old.generation)) this.finishRequest(old, old.view.cancel)
      return
    }
    const view = method === PERMISSION_METHOD ? approval(params, turn?.tools) : form(params)
    const cancel = view?.cancel ?? (method === PERMISSION_METHOD ? CANCEL_PERMISSION : { action: 'decline' })
    if (!session || !turn || turn.cancelled || turn.aborted || !manualOptions(session.options) || !view) {
      conn.rpc.respond(id, cancel)
      conn.rpc.forget(id)
      return
    }
    const generation = randomUUID()
    const req = { rpcId: id, generation, session, turn, view, payload }
    turn.requests.set(id, req)
    conn.requests.set(id, req)
    this.requests.set(generation, req)
    this.startTurn(session, turn)
    this.flush(session, turn, false)
    this.emit(session, { type: 'request.opened', providerRequestId: generation, kind: view.kind, prompt: view.prompt })
  }

  private finishRequest(req: OpenRequest, response: unknown): void {
    this.requests.delete(req.generation)
    const rpc = req.session.conn.rpc
    rpc.respond(req.rpcId, response)
    this.emit(req.session, { type: 'request.closed', providerRequestId: req.generation })
  }

  private closeRequests(turn: Turn): void {
    for (const req of turn.requests.values()) {
      if (this.requests.has(req.generation)) this.finishRequest(req, req.view.cancel)
      req.session.conn.rpc.forget(req.rpcId)
      req.session.conn.requests.delete(req.rpcId)
    }
    turn.requests.clear()
  }

  private flush(session: Session, turn: Turn, final: boolean): void {
    const text = turn.text.join('')
    turn.text = []
    turn.messageId = undefined
    turn.thoughts = ''
    turn.headline = null
    if (text) {
      this.startTurn(session, turn)
      this.emit(session, { type: 'message', role: 'assistant', text, final })
    }
  }

  private emit(session: Session, event: NormalizedEvent): void {
    this.hub.emit(session.runId, event)
  }
}

const isCapability = (value: unknown): boolean => typeof value === 'object' && value !== null
const manualOptions = (options: unknown): boolean =>
  configOption(options, 'mode').currentValue === AGENT_MODE && configOption(options, 'allow_all').currentValue === 'off'
