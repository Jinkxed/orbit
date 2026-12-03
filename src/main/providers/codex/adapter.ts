import { randomBytes, randomUUID } from 'node:crypto'
import { spawn as spawnChild } from 'node:child_process'
import type { PermissionProfile } from '../../../shared/types'
import { isPdf, textWithoutPdfLines, withPdfLines, type UserMessage } from '../../../shared/attachments'
import { collectStderr, EventHub, STDERR_TAIL, withStderr } from '../common'
import type { ChildLike } from '../common'
import { HISTORY_READ_TIMEOUT_MS, RequestGoneError, WRITER_HELD_RE, WriterHeldError } from '../types'
import type { NormalizedEvent, ProviderAdapter, ProviderHistory, ProviderHistoryTurn, RequestAnswer, RunConfig } from '../types'
import { assertCodexBin, codexBinPath } from './binary'
import { JsonRpcClient, JsonRpcError } from '../jsonrpc'
import { rolloutTurnOpen } from './rollout'
import { withDeadline } from '../../timeout'
import { codexConfigPath, codexLockdown, mcpServerCache } from './lockdown'
import { delegationInput, unwrapDelegation } from './delegation'
import type { InitializeParams } from './protocol/InitializeParams'
import type { GetAccountResponse } from './protocol/v2/GetAccountResponse'
import type { ThreadQueueAddParams } from './protocol/v2/ThreadQueueAddParams'
import type { ThreadQueueAddResponse } from './protocol/v2/ThreadQueueAddResponse'
import type { RequestId } from './protocol/RequestId'
import type { ServerNotification } from './protocol/ServerNotification'
import type { ServerRequest } from './protocol/ServerRequest'
import type { CommandExecutionRequestApprovalResponse } from './protocol/v2/CommandExecutionRequestApprovalResponse'
import type { FileChangeRequestApprovalResponse } from './protocol/v2/FileChangeRequestApprovalResponse'
import type { PermissionsRequestApprovalResponse } from './protocol/v2/PermissionsRequestApprovalResponse'
import type { Thread } from './protocol/v2/Thread'
import type { ThreadItem } from './protocol/v2/ThreadItem'
import type { ThreadArchiveParams } from './protocol/v2/ThreadArchiveParams'
import type { ThreadReadParams } from './protocol/v2/ThreadReadParams'
import type { ThreadReadResponse } from './protocol/v2/ThreadReadResponse'
import type { ThreadSetNameParams } from './protocol/v2/ThreadSetNameParams'
import type { RealtimeVoicesList } from './protocol/RealtimeVoicesList'
import type { ThreadRealtimeListVoicesResponse } from './protocol/v2/ThreadRealtimeListVoicesResponse'
import type { ThreadRealtimeStartParams } from './protocol/v2/ThreadRealtimeStartParams'
import type { ThreadRealtimeStopParams } from './protocol/v2/ThreadRealtimeStopParams'
import type { ThreadForkParams } from './protocol/v2/ThreadForkParams'
import type { ThreadForkResponse } from './protocol/v2/ThreadForkResponse'
import type { ThreadResumeParams } from './protocol/v2/ThreadResumeParams'
import type { ThreadStartParams } from './protocol/v2/ThreadStartParams'
import type { ThreadStartResponse } from './protocol/v2/ThreadStartResponse'
import type { ThreadResumeResponse } from './protocol/v2/ThreadResumeResponse'
import type { ToolRequestUserInputResponse } from './protocol/v2/ToolRequestUserInputResponse'
import type { Turn } from './protocol/v2/Turn'
import type { TurnInterruptParams } from './protocol/v2/TurnInterruptParams'
import type { TurnStartParams } from './protocol/v2/TurnStartParams'
import type { TurnStartResponse } from './protocol/v2/TurnStartResponse'
import type { TurnSteerParams } from './protocol/v2/TurnSteerParams'
import type { UserInput } from './protocol/v2/UserInput'

export interface CodexAdapterOptions {
  /** Defaults to ORBIT_CODEX_BIN, then the ChatGPT-bundled codex. */
  binPath?: string
  env?: NodeJS.ProcessEnv
  spawn?: (bin: string, args: string[]) => ChildLike
  /** How long the handshake, thread and turn-start calls may go unanswered. */
  callTimeoutMs?: number
  /** How long a thread/read for recovery may go unanswered. */
  historyTimeoutMs?: number
  /** Tags this adapter's provider request ids; defaults to a random token, so ids never repeat across Orbit launches. */
  instanceId?: string
}

/** The service tier for a speed: 'priority' (the tier model/list names Fast), else 'default'. */
const codexTier = (fast: boolean): string => (fast ? 'priority' : 'default')

/** How Codex warns that it omits a service tier it cannot use ("Configured service tier `x` is not advertised..."). */
const TIER_DROPPED_RE = /service tier .*priority.* (?:not advertised|will be omitted)/i

/** What a run asked for fast mode hears when Codex runs its thread at standard speed. */
export const CODEX_FAST_DECLINED = 'Codex is running this session at standard speed: it did not accept the Fast tier for this model and account.'

type PermissionParams = Pick<ThreadStartParams, 'approvalPolicy' | 'approvalsReviewer' | 'sandbox'>
/** The settings a new thread and a forked one take alike (thread/fork's narrower `ephemeral` fits thread/start too). */
type NewThreadSettings = Pick<ThreadForkParams, 'sandbox' | 'approvalPolicy' | 'approvalsReviewer' | 'config' | 'ephemeral' | 'serviceTier'>

export function codexPermissions(profile: PermissionProfile, env: NodeJS.ProcessEnv = process.env): PermissionParams {
  if (env['ORBIT_FORCE_PROMPTS'] === '1') {
    return { approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: 'workspace-write' }
  }
  if (profile === 'full') return { approvalPolicy: 'never', sandbox: 'danger-full-access' }
  return { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' }
}

const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
])
const QUESTION_METHOD = 'item/tool/requestUserInput'
const QUESTION_FEATURE = 'default_mode_request_user_input'
/** Lets the model ask multiple-choice questions (item/tool/requestUserInput) outside plan mode. */
export const CODEX_APP_SERVER_ARGS = ['app-server', '--enable', QUESTION_FEATURE]
const BASE_APP_SERVER_ARGS = ['app-server']
/** A build that does not know the feature (or --enable) fails the handshake with one of these in its output. */
const FLAG_REJECTED_RE = new RegExp(`${QUESTION_FEATURE}|--enable|unknown feature`, 'i')
/** Calls that must answer promptly; a hung app-server fails the run instead of leaving it working forever. */
/** Orbit's app-server client name; the app-server records it as the originator of threads Orbit creates. */
export const CODEX_CLIENT_NAME = 'orbit'

/** The initialize params every Orbit app-server connection sends (runs and housekeeping alike). */
export const CODEX_INITIALIZE: InitializeParams = {
  clientInfo: { name: CODEX_CLIENT_NAME, title: 'Orbit', version: '0.1.0' },
  capabilities: { experimentalApi: true, requestAttestation: false },
}

const TIMED_METHODS = new Set([
  'initialize',
  'account/read',
  'thread/start',
  'thread/fork',
  'thread/resume',
  'turn/start',
  'mcpServerStatus/list',
  'thread/realtime/listVoices',
  'thread/realtime/start',
  'thread/realtime/stop',
  'thread/name/set',
])
const CALL_TIMEOUT_MS = 30_000
/** How the app-server rejects a thread/read for a thread with no record ("thread not loaded") or a bad id. */
const NO_THREAD_RE = /^(thread not loaded|invalid thread id)\b/
/** How thread/archive refuses a thread whose rollout is gone: already archived (archiving moves it), or removed. */
const NO_ROLLOUT_RE = /^no rollout found for thread id\b/
/** How long to wait for a dying child's stderr before deciding why its handshake failed. */
const EXIT_GRACE_MS = 2000
export const NOT_SIGNED_IN = 'codex is not signed in. Open the ChatGPT app and sign in.'

interface Session {
  runId: string
  threadId: string
  activeTurnId: string | null
  /** Turns that already finished, so a late turn/start response cannot revive one. */
  finishedTurns: Set<string>
  /** Turns Orbit interrupted; their late events are dropped. */
  interruptedTurns: Set<string>
  /** Live voice (thread/realtime) was started on the thread and has not been stopped or closed. */
  realtime: boolean
  /** A speed Chad picked mid-session, sent with the next turn (and kept by the thread for later ones); null: none. */
  nextTier: string | null
  /** The tier Orbit asked this thread for; null when it named none (a thread another app started keeps its own). */
  tier: string | null
}

/**
 * What live voice on a run's thread reports (the thread/realtime/* notifications): the answer SDP for the WebRTC offer,
 * transcript text as it grows and when a part is done, an error, or the transport closed.
 */
export type RealtimeEvent =
  | { type: 'sdp'; sdp: string }
  | { type: 'transcript.delta'; role: 'user' | 'assistant'; delta: string }
  | { type: 'transcript.done'; role: 'user' | 'assistant'; text: string }
  | { type: 'error'; message: string }
  | { type: 'closed'; reason: string | null }

/**
 * The reason Codex gives when it closes a realtime session because a client stopped it. It arrives a moment after the
 * stop is answered, so it can reach a run that went live again meanwhile.
 */
const REQUESTED_CLOSE = 'requested'

/** Start params for live voice on a run's thread; the adapter adds the thread. */
export type RealtimeStart = Omit<ThreadRealtimeStartParams, 'threadId'>

const transcriptRole = (role: string): 'user' | 'assistant' | null => (role === 'user' || role === 'assistant' ? role : null)

interface OpenRequest {
  runId: string
  conn: Connection
  rpcId: RequestId
  method: string
  params: Record<string, unknown>
}

interface Connection {
  /** Which child of this adapter this is, counting from 1. */
  gen: number
  /**
   * Server request ids restart at 0 in every child, so provider request ids carry the adapter's instance and this
   * generation: a resumed run's request ids are stored (pending_requests is unique per run and id), and a repeat
   * after a relaunch would be taken for the old, answered request and never shown.
   */
  tag: string
  child: ChildLike
  rpc: JsonRpcClient
  ready: Promise<void>
  gone: boolean
  /** Spawned with --enable default_mode_request_user_input. */
  questionFlag: boolean
  stderrTail: string[]
  /** Settles once the child exited and its stdio drained. */
  closed: Promise<void>
  /**
   * Per thread, the thread/realtime/stop calls sent on this child that it has not yet answered with a requested close.
   * A stop that timed out stays counted, since the child may still answer it; a child that died answers none.
   */
  stopsSent: Map<string, number>
}

/**
 * A user message as app-server input: each attached image as a local file the app-server reads itself, then one text
 * part: the PDFs, which the app-server has no input for, as pdfLine lines naming their saved paths for Codex to read
 * from disk, ahead of the text (the part left out when both are empty and images carry the message).
 */
const userInput = (message: UserMessage): UserInput[] => {
  const { images } = message
  const said = withPdfLines(message)
  return [
    ...images.flatMap((i): UserInput[] => (isPdf(i) ? [] : [{ type: 'localImage', path: i.path }])),
    ...(said || images.length === 0 ? [{ type: 'text', text: said, text_elements: [] } satisfies UserInput] : []),
  ]
}

/** The Codex app-server has no thread queue (an older build, or the experimental API changed): queueing cannot work. */
export class QueueUnavailableError extends Error {
  override readonly name = 'QueueUnavailableError'
}

/** How the app-server refuses a method it does not have: JSON-RPC's method-not-found, or serde's unknown variant. */
const isMissingMethod = (err: JsonRpcError): boolean =>
  err.code === -32601 || /unknown variant|method not found/i.test(err.message)

/** A UUID v7 (time-ordered), as Codex expects for a client user message id. */
export function uuidV7(now = Date.now()): string {
  const bytes = randomBytes(16)
  bytes.writeUIntBE(now, 0, 6)
  bytes[6] = (bytes[6]! & 0x0f) | 0x70
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** The provider request id for a server request: unique across child restarts and Orbit launches, unlike the JSON-RPC id. */
const providerRequestIdFor = (conn: Connection, id: RequestId): string => `c${conn.tag}:${String(id)}`

export function timeoutMessage(method: string, ms: number): string {
  const span = ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`
  return `codex app-server did not respond to ${method} within ${span}`
}

/** Drives `codex app-server` over JSON-RPC: one long-lived child per Orbit process. */
export class CodexAdapter implements ProviderAdapter {
  readonly provider = 'codex' as const
  private conn: Connection | null = null
  private sessions = new Map<string, Session>()
  private threadToRun = new Map<string, string>()
  /** Each run's thread/resume still out, so a second resume (live voice holding the thread) waits on it. */
  private resuming = new Map<string, Promise<void>>()
  private requests = new Map<string, OpenRequest>()
  /** Paths of started file-change items, so a file change approval can show what it would touch. */
  private fileChangePaths = new Map<string, string[]>()
  private hub = new EventHub()
  private realtimeListeners = new Set<(runId: string, e: RealtimeEvent) => void>()
  /** The user's MCP server names for tool-less runs, listed again when config.toml changes or a listing failed. */
  private userServers = mcpServerCache()
  /** Keys of requests already answered, so a repeat answer is a no-op, even after the request closed. */
  private answered = new Set<string>()
  private connGen = 0
  /** Cleared when this codex build rejects the flag; questions then work only in plan mode. */
  private questionFlag = true
  private env: NodeJS.ProcessEnv
  private instanceId: string

  constructor(private opts: CodexAdapterOptions = {}) {
    this.env = opts.env ?? process.env
    this.instanceId = opts.instanceId ?? randomUUID().slice(0, 8)
  }

  onEvent(cb: (runId: string, e: NormalizedEvent) => void): () => void {
    return this.hub.onEvent(cb)
  }

  /** Live voice notifications for runs' threads; the transcripts are never run events. */
  onRealtime(cb: (runId: string, e: RealtimeEvent) => void): () => void {
    this.realtimeListeners.add(cb)
    return () => this.realtimeListeners.delete(cb)
  }

  /**
   * Which app-server child is up, or null when none is. Each child gets a new number, so what one reported (its voice
   * list) is known stale once this changes.
   */
  get connectionGen(): number | null {
    return this.conn && !this.conn.gone ? this.conn.gen : null
  }

  /** The realtime voices this Codex offers, per protocol version. */
  async realtimeVoices(): Promise<RealtimeVoicesList> {
    return (await this.call<ThreadRealtimeListVoicesResponse>('thread/realtime/listVoices', {})).voices
  }

  /**
   * Starts live voice on the run's thread, which must be live here (started or resumed by this adapter). The call
   * answers at once; the answer SDP, or an error, arrives as a realtime event.
   */
  async startRealtime(runId: string, params: RealtimeStart): Promise<void> {
    const session = this.sessions.get(runId)
    if (!session) throw new Error(`No live Codex session for run ${runId}`)
    session.realtime = true
    try {
      await this.call('thread/realtime/start', { ...params, threadId: session.threadId } satisfies ThreadRealtimeStartParams)
    } catch (err) {
      session.realtime = false
      throw err
    }
  }

  /**
   * Ends live voice on the run's thread; nothing is sent when the run has no session here. The requested close Codex
   * answers the stop with is never emitted (see onRealtimeNotification), so it cannot end the run's next live session.
   */
  async stopRealtime(runId: string): Promise<void> {
    const session = this.sessions.get(runId)
    // A session exists only while the child that holds its thread is up (clearSessions runs when it goes).
    const conn = this.conn
    if (!session || !conn || conn.gone) return
    session.realtime = false
    conn.stopsSent.set(session.threadId, (conn.stopsSent.get(session.threadId) ?? 0) + 1)
    await this.request(conn.rpc, 'thread/realtime/stop', { threadId: session.threadId } satisfies ThreadRealtimeStopParams)
  }

  /** Raw protocol call, also used for housekeeping (thread/list, thread/archive, model/list). */
  async call<T = unknown>(method: string, params: unknown): Promise<T> {
    const rpc = await this.connect()
    try {
      return (await this.request(rpc, method, params)) as T
    } catch (err) {
      // Another process (the Codex app) has the thread open: a typed refusal, so a reply can say what to do instead.
      if (err instanceof JsonRpcError && WRITER_HELD_RE.test(err.message)) throw new WriterHeldError(err.message)
      throw err
    }
  }

  /**
   * A JSON-RPC request; the calls a run waits on get a deadline (`ms`, else the call timeout), and a call past its
   * deadline is dropped from the client so nothing waits on it.
   */
  private request(rpc: JsonRpcClient, method: string, params: unknown, ms?: number): Promise<unknown> {
    if (ms === undefined && !TIMED_METHODS.has(method)) return rpc.request(method, params)
    const limit = ms ?? this.opts.callTimeoutMs ?? CALL_TIMEOUT_MS
    const giveUp = new AbortController()
    const message = timeoutMessage(method, limit)
    return withDeadline(rpc.request(method, params, giveUp.signal), limit, message, () => giveUp.abort(new Error(message)))
  }

  /**
   * Read-only: the thread's turns through thread/read on Orbit's own app-server. Null for an unknown thread. The
   * thread/read call has its own deadline (so its pending entry is dropped); the recovery cap (readHistoryCapped)
   * bounds the whole call, connecting included.
   */
  async readHistory(nativeRef: string): Promise<ProviderHistory | null> {
    const params: ThreadReadParams = { threadId: nativeRef, includeTurns: true }
    try {
      const rpc = await this.connect()
      const ms = this.opts.historyTimeoutMs ?? HISTORY_READ_TIMEOUT_MS
      const res = (await this.request(rpc, 'thread/read', params, ms)) as ThreadReadResponse
      const turns = res.thread.turns.map(historyTurn)
      // A thread another process runs (the Codex app, a terminal) is not loaded here, so its unfinished turn reads as
      // interrupted; its rollout says whether that turn really ended.
      const { thread } = res
      const openElsewhere =
        turns.at(-1)?.status === 'interrupted' && thread.status.type === 'notLoaded' && thread.path !== null && (await rolloutTurnOpen(thread.path))
      // The app-server keeps times in whole seconds.
      return {
        turns,
        lastActivityAt: lastActivity(res.thread),
        precision: 's',
        startedAt: isoFromSeconds(res.thread.createdAt),
        ...(res.thread.model ? { model: res.thread.model } : {}),
        ...(openElsewhere ? { openElsewhere } : {}),
      }
    } catch (err) {
      if (err instanceof JsonRpcError && NO_THREAD_RE.test(err.message)) return null
      throw err
    }
  }

  /**
   * Starts a thread, or with cfg.forkFrom forks that thread into a new one (the app-server copies its history from
   * disk and never writes the original), then sends the first message as its first turn.
   */
  async start(cfg: RunConfig, firstMessage: UserMessage): Promise<{ nativeRef: string }> {
    const settings = await this.startSettings(cfg)
    const res = cfg.forkFrom
      ? await this.call<ThreadForkResponse>('thread/fork', {
          threadId: cfg.forkFrom, cwd: cfg.folder, model: cfg.model, excludeTurns: true, ...settings,
        } satisfies ThreadForkParams)
      : await this.call<ThreadStartResponse>('thread/start', { cwd: cfg.folder, model: cfg.model, ...settings } satisfies ThreadStartParams)
    const session = this.addSession(cfg.runId, res.thread.id, codexTier(cfg.fast === true))
    this.emit(cfg.runId, { type: 'run.started', nativeRef: session.threadId })
    this.checkTier(cfg, res.serviceTier)
    await this.startTurn(session, userInput(firstMessage), cfg.effort)
    return { nativeRef: session.threadId }
  }

  /**
   * A tool-less run (cfg.tools 'none') starts or resumes under the housekeeping lockdown with the user's MCP servers
   * off (listed through the timed path, cached until config.toml changes); any other run gets its permission profile.
   */
  private async permissions(cfg: RunConfig): Promise<Pick<ThreadStartParams, 'sandbox' | 'approvalPolicy' | 'approvalsReviewer' | 'config'>> {
    if (cfg.tools !== 'none') return codexPermissions(cfg.permissionProfile, this.env)
    const rpc = await this.connect()
    return codexLockdown(await this.userServers((m, p) => this.request(rpc, m, p), codexConfigPath(this.env)))
  }

  /**
   * A new or forked thread's settings: the run's permissions and its service tier, on a thread that persists when
   * tool-less (it is resumed later). The tier is 'priority' (the tier model/list names Fast) in fast mode, else
   * 'default', always set, so neither a model's catalog default nor config.toml's service_tier decides a new thread's
   * speed (or its cost). Typed as the fields thread/start and thread/fork share, so both calls spread it as is.
   */
  private async startSettings(cfg: RunConfig): Promise<NewThreadSettings> {
    const settings = { ...(await this.permissions(cfg)), serviceTier: codexTier(cfg.fast === true) }
    return cfg.tools === 'none' ? { ...settings, ephemeral: false } : settings
  }

  /** The next turn of the run's live thread runs at this speed; with no live thread, the next resume names it. */
  setFast(runId: string, fast: boolean): void {
    const session = this.sessions.get(runId)
    if (session) session.nextTier = codexTier(fast)
  }

  /** A run that asked for fast mode on a thread Codex does not run on the priority tier hears it runs at standard speed. */
  private checkTier(cfg: RunConfig, tier: string | null): void {
    if (cfg.fast && tier !== codexTier(true)) this.emit(cfg.runId, { type: 'speed.standard', message: CODEX_FAST_DECLINED })
  }

  async send(runId: string, message: UserMessage): Promise<void> {
    const session = this.sessions.get(runId)
    if (!session) throw new Error(`No live Codex session for run ${runId}`)
    const input = userInput(message)
    const turnId = session.activeTurnId
    if (!turnId) return this.startTurn(session, input)
    const params: TurnSteerParams = { threadId: session.threadId, expectedTurnId: turnId, input }
    try {
      await this.call('turn/steer', params)
    } catch (err) {
      // The turn finished between our check and the steer, so the message starts the next turn.
      if (session.activeTurnId !== turnId && this.sessions.get(runId) === session) return this.startTurn(session, input)
      throw err
    }
  }

  /** Idempotent: a live session stands, and a resume of the run already out is waited on rather than sent again. */
  async resume(cfg: RunConfig & { nativeRef: string }): Promise<void> {
    if (this.sessions.has(cfg.runId)) return
    const pending = this.resuming.get(cfg.runId)
    if (pending) return pending
    const resumed = this.resumeThread(cfg).finally(() => this.resuming.delete(cfg.runId))
    this.resuming.set(cfg.runId, resumed)
    return resumed
  }

  private async resumeThread(cfg: RunConfig & { nativeRef: string }): Promise<void> {
    const params: ThreadResumeParams = {
      threadId: cfg.nativeRef,
      cwd: cfg.folder,
      model: cfg.model,
      excludeTurns: true,
      // Orbit's own runs name their tier (cfg.fast set); a thread another app started (a Codex app session replied to
      // from Orbit) keeps the tier it has, that app's choice, not Orbit's.
      ...(cfg.fast !== undefined ? { serviceTier: codexTier(cfg.fast) } : {}),
      ...(await this.permissions(cfg)),
    }
    const res = await this.call<ThreadResumeResponse>('thread/resume', params)
    this.checkTier(cfg, res.serviceTier)
    // A session that went live meanwhile (a start on the run) is never replaced by an empty one.
    if (!this.sessions.has(cfg.runId)) this.addSession(cfg.runId, cfg.nativeRef, cfg.fast !== undefined ? codexTier(cfg.fast) : null)
  }

  /**
   * Queues a user message on a thread another process holds (the Codex app): thread/queue/add on Orbit's own
   * app-server, which needs no writer lock. The holder runs it as an ordinary user turn at its next idle point. Resolves
   * to the message's client id. Rejects with QueueUnavailableError when this Codex has no queue.
   */
  async queueMessage(threadId: string, message: UserMessage): Promise<string> {
    const params: ThreadQueueAddParams = { threadId, input: userInput(message), clientUserMessageId: uuidV7() }
    try {
      const res = await this.call<ThreadQueueAddResponse>('thread/queue/add', params)
      return res.queuedSubmission?.clientUserMessageId ?? params.clientUserMessageId
    } catch (err) {
      if (err instanceof JsonRpcError && isMissingMethod(err)) throw new QueueUnavailableError(err.message)
      throw err
    }
  }

  /**
   * Names the thread (thread/name/set on Orbit's own app-server, with the call deadline): Codex keeps the name in its
   * own stores, and the Codex app shows it on its next read of the thread list.
   */
  async setThreadName(threadId: string, name: string): Promise<void> {
    const params: ThreadSetNameParams = { threadId, name }
    await this.call('thread/name/set', params)
  }

  /**
   * Archives the thread so it leaves the Codex app's list (a retired For You session). A thread with no rollout left
   * (archiving moves it, so one already archived, or one removed) is out of that list already, so that counts as done.
   */
  async archive(nativeRef: string): Promise<void> {
    const params: ThreadArchiveParams = { threadId: nativeRef }
    try {
      await this.call('thread/archive', params)
    } catch (err) {
      if (!(err instanceof JsonRpcError && NO_ROLLOUT_RE.test(err.message))) throw err
    }
  }

  async interrupt(runId: string): Promise<void> {
    const session = this.sessions.get(runId)
    const turnId = session?.activeTurnId
    if (!session || !turnId) return
    session.interruptedTurns.add(turnId)
    session.activeTurnId = null
    this.dropRequests(runId)
    const params: TurnInterruptParams = { threadId: session.threadId, turnId }
    // Best effort once the local turn is abandoned: the supervisor must still mark the run interrupted, so a
    // failed call is logged, not thrown (Claude does the same with an unacknowledged interrupt).
    try {
      await this.call('turn/interrupt', params)
    } catch (err) {
      console.warn(`[orbit] codex turn/interrupt for run ${runId} failed: ${(err as Error).message}`)
    }
  }

  async answer(runId: string, providerRequestId: string, answer: RequestAnswer): Promise<void> {
    const key = `${runId}:${providerRequestId}`
    if (this.answered.has(key)) return // a repeat answer is a no-op: the CLI got exactly one
    const req = this.requests.get(key)
    if (!req || req.conn.gone) throw new RequestGoneError(`No open Codex request ${providerRequestId} for run ${runId}`)
    const result = buildResponse(req, answer)
    this.requests.delete(key)
    this.answered.add(key)
    req.conn.rpc.respond(req.rpcId, result)
  }

  async stop(runId: string): Promise<void> {
    const session = this.sessions.get(runId)
    if (!session) return
    await this.interrupt(runId)
    this.dropRequests(runId)
    this.sessions.delete(runId)
    this.threadToRun.delete(session.threadId)
  }

  /** Kill the app-server child on quit. Runs are not failed: the threads live on for resume. */
  dispose(): void {
    const conn = this.conn
    if (!conn) return
    conn.gone = true
    conn.rpc.close(new Error('codex app-server stopped'))
    this.conn = null
    this.clearSessions()
    conn.child.kill()
  }

  private addSession(runId: string, threadId: string, tier: string | null): Session {
    const session: Session = {
      runId,
      threadId,
      activeTurnId: null,
      finishedTurns: new Set(),
      interruptedTurns: new Set(),
      realtime: false,
      nextTier: null,
      tier,
    }
    this.hub.forget(runId)
    this.sessions.set(runId, session)
    this.threadToRun.set(threadId, runId)
    return session
  }

  private async startTurn(session: Session, input: UserInput[], effort?: string): Promise<void> {
    const tier = session.nextTier
    const params: TurnStartParams = { threadId: session.threadId, input, ...(effort ? { effort } : {}), ...(tier ? { serviceTier: tier } : {}) }
    // Asked from now: Codex may warn that it drops the tier before turn/start answers (the warning handler reads it).
    const before = session.tier
    if (tier) session.tier = tier
    let turn: TurnStartResponse['turn']
    try {
      ;({ turn } = await this.call<TurnStartResponse>('turn/start', params))
    } catch (err) {
      // Not sent: the thread keeps its tier, and the change waits for the next turn.
      if (session.tier === tier) session.tier = before
      throw err
    }
    if (session.nextTier === tier) session.nextTier = null
    // Notifications can outrun this response; never revive a turn that already ended.
    if (!session.finishedTurns.has(turn.id) && !session.interruptedTurns.has(turn.id)) session.activeTurnId = turn.id
  }

  private dropRequests(runId: string): void {
    for (const [key, req] of this.requests) if (req.runId === runId) this.requests.delete(key)
  }

  private emit(runId: string, e: NormalizedEvent): void {
    this.hub.emit(runId, e)
  }

  private emitRealtime(runId: string, e: RealtimeEvent): void {
    for (const cb of this.realtimeListeners) cb(runId, e)
  }

  /**
   * A thread/realtime/* notification from the child `conn`, to the run whose thread it names. A requested close that
   * answers a stop Orbit sent on that child is dropped: stopRealtime already ended that session, and the one live on
   * the run by now may be the next. Only as many are dropped as stops were sent; any other failure or close ends the
   * run's live voice.
   */
  private onRealtimeNotification(conn: Connection, threadId: string, e: RealtimeEvent): void {
    // Taken before the session check, so a stop whose run left the adapter meanwhile is still answered.
    if (e.type === 'closed' && e.reason === REQUESTED_CLOSE) {
      const stops = conn.stopsSent.get(threadId) ?? 0
      if (stops > 0) {
        if (stops === 1) conn.stopsSent.delete(threadId)
        else conn.stopsSent.set(threadId, stops - 1)
        return
      }
    }
    const runId = this.threadToRun.get(threadId)
    const session = runId ? this.sessions.get(runId) : undefined
    if (!session) return
    if (e.type === 'error' || e.type === 'closed') session.realtime = false
    this.emitRealtime(session.runId, e)
  }

  private async connect(): Promise<JsonRpcClient> {
    if (!this.conn || this.conn.gone) this.conn = this.spawnConnection()
    const conn = this.conn
    try {
      await conn.ready
    } catch (err) {
      // A failed handshake (signed out, bad binary) is retried on the next call with a fresh child.
      if (this.conn === conn) this.dispose()
      if (conn.questionFlag && (await this.rejectedQuestionFlag(conn, err))) {
        if (this.questionFlag) {
          this.questionFlag = false
          console.warn(
            `[orbit] codex app-server rejected --enable ${QUESTION_FEATURE}; continuing without it, so questions work only in plan mode`,
          )
        }
        return this.connect()
      }
      throw err
    }
    return conn.rpc
  }

  /** Whether a handshake failed because this codex build does not accept the question feature flag. */
  private async rejectedQuestionFlag(conn: Connection, err: unknown): Promise<boolean> {
    const mentions = () => FLAG_REJECTED_RE.test(`${(err as Error)?.message ?? ''}\n${conn.stderrTail.join('\n')}`)
    if (mentions()) return true
    // The child is exiting: its stderr (the reason) may still be draining.
    if (!conn.rpc.closed) return false
    await Promise.race([conn.closed, new Promise((r) => setTimeout(r, EXIT_GRACE_MS))])
    return mentions()
  }

  private spawnConnection(): Connection {
    const bin = this.opts.binPath ?? codexBinPath(this.env)
    const questionFlag = this.questionFlag
    const args = questionFlag ? CODEX_APP_SERVER_ARGS : BASE_APP_SERVER_ARGS
    const child = this.opts.spawn ? this.opts.spawn(bin, args) : defaultSpawn(bin, args, this.env)
    const rpc = new JsonRpcClient(child.stdout, child.stdin, 'codex app-server')
    let markClosed = () => {}
    const gen = ++this.connGen
    const conn: Connection = {
      gen,
      tag: `${this.instanceId}.${gen}`,
      child,
      rpc,
      ready: Promise.resolve(),
      gone: false,
      questionFlag,
      stderrTail: collectStderr(child.stderr),
      closed: new Promise<void>((r) => (markClosed = r)),
      stopsSent: new Map(),
    }
    child.on('error', (err) => {
      markClosed()
      this.onChildGone(conn, `codex app-server at ${bin} failed: ${err.message}`)
    })
    // 'close' (not 'exit') fires after stderr drained, so the tail holds the crash output.
    child.on('close', (code, signal) => {
      markClosed()
      this.onChildGone(conn, `codex app-server exited (${signal ? `signal ${signal}` : `code ${code}`})`)
    })
    rpc.onNotification = (method, params) => this.onNotification(conn, { method, params } as ServerNotification)
    rpc.onServerRequest = (id, method, params) => this.onServerRequest(conn, { id, method, params } as ServerRequest)
    conn.ready = (async () => {
      await this.request(rpc, 'initialize', CODEX_INITIALIZE)
      rpc.notify('initialized')
      const account = (await this.request(rpc, 'account/read', {})) as GetAccountResponse
      if (!account.account && account.requiresOpenaiAuth) throw new Error(NOT_SIGNED_IN)
    })()
    return conn
  }

  /**
   * The child died: a run mid-turn or waiting on a request fails with the stderr tail. An idle run's session is
   * dropped silently, like Claude's: its next continue resumes the thread in a fresh child.
   */
  private onChildGone(conn: Connection, reason: string): void {
    if (conn.gone) return
    conn.gone = true
    const message = withStderr(reason, conn.stderrTail.slice(-STDERR_TAIL))
    conn.rpc.close(new Error(message))
    if (this.conn !== conn) return
    this.conn = null
    const waiting = new Set([...this.requests.values()].map((r) => r.runId))
    const active = [...this.sessions.values()].filter((s) => s.activeTurnId !== null || waiting.has(s.runId))
    const voiced = [...this.sessions.values()].filter((s) => s.realtime)
    this.clearSessions()
    for (const s of active) this.emit(s.runId, { type: 'run.failed', message })
    for (const s of voiced) this.emitRealtime(s.runId, { type: 'error', message })
  }

  private clearSessions(): void {
    this.sessions.clear()
    this.threadToRun.clear()
    this.requests.clear()
    this.fileChangePaths.clear()
    this.hub.forget()
  }

  /** The session for a thread-scoped message, or null when unknown or from an interrupted turn. */
  private route(threadId: string, turnId: string | null): Session | null {
    const runId = this.threadToRun.get(threadId)
    const session = runId ? this.sessions.get(runId) : undefined
    if (!session) return null
    if (turnId && session.interruptedTurns.has(turnId)) return null
    return session
  }

  private onNotification(conn: Connection, n: ServerNotification): void {
    switch (n.method) {
      case 'warning': {
        // Codex drops a tier the model or account does not offer, and says so here. A thread Orbit asked for priority
        // is then standard: said once, and its next turn asks for default, so it stops warning.
        const runId = n.params.threadId ? this.threadToRun.get(n.params.threadId) : undefined
        const s = runId ? this.sessions.get(runId) : undefined
        if (s && s.tier === codexTier(true) && TIER_DROPPED_RE.test(n.params.message)) {
          s.tier = codexTier(false)
          s.nextTier = codexTier(false)
          this.emit(s.runId, { type: 'speed.standard', message: CODEX_FAST_DECLINED })
        }
        return
      }
      case 'turn/started': {
        const s = this.route(n.params.threadId, n.params.turn.id)
        if (!s) return
        if (!s.finishedTurns.has(n.params.turn.id)) s.activeTurnId = n.params.turn.id
        this.emit(s.runId, { type: 'turn.started' })
        return
      }
      case 'turn/completed': {
        const { threadId, turn } = n.params
        const runId = this.threadToRun.get(threadId)
        if (runId) this.sessions.get(runId)?.finishedTurns.add(turn.id)
        const s = this.route(threadId, turn.id)
        if (!s) return
        if (s.activeTurnId === turn.id) s.activeTurnId = null
        if (turn.status === 'failed') {
          this.emit(s.runId, { type: 'run.failed', message: turn.error?.message ?? 'Codex turn failed' })
        } else {
          this.emit(s.runId, { type: 'turn.completed' })
        }
        return
      }
      case 'item/started': {
        const s = this.route(n.params.threadId, n.params.turnId)
        if (!s) return
        // A request the live voice handed to Codex: the run shows Chad's words as his message. Orbit stores the user
        // messages it sends itself, so only a delegation is emitted.
        const delegated = n.params.item.type === 'userMessage' ? delegationInput(userMessageText(n.params.item)) : null
        if (delegated !== null) {
          this.emit(s.runId, { type: 'message', role: 'user', text: delegated, final: true })
          return
        }
        if (n.params.item.type === 'fileChange') {
          this.fileChangePaths.set(`${n.params.threadId}:${n.params.item.id}`, n.params.item.changes.map((c) => c.path))
        }
        const tool = toolSummary(n.params.item)
        if (tool) this.emit(s.runId, { type: 'tool.started', ...tool })
        else this.heartbeat(s)
        return
      }
      case 'item/completed': {
        const s = this.route(n.params.threadId, n.params.turnId)
        if (!s) return
        const item = n.params.item
        if (item.type === 'fileChange') this.fileChangePaths.delete(`${n.params.threadId}:${item.id}`)
        if (item.type === 'agentMessage') {
          // phase is null for models that do not classify; treat that as a real answer.
          const final = item.phase !== 'commentary' && item.phase !== 'partial_answer'
          this.emit(s.runId, { type: 'message', role: 'assistant', text: item.text, final })
        } else {
          this.heartbeat(s)
        }
        return
      }
      case 'serverRequest/resolved': {
        const s = this.route(n.params.threadId, null)
        if (!s) return
        const providerRequestId = providerRequestIdFor(conn, n.params.requestId)
        this.requests.delete(`${s.runId}:${providerRequestId}`)
        // The server closed it, so it never asks again; the adapter's answered set still makes a repeat a no-op.
        conn.rpc.forget(n.params.requestId)
        this.emit(s.runId, { type: 'request.closed', providerRequestId })
        return
      }
      case 'thread/realtime/sdp':
        this.onRealtimeNotification(conn, n.params.threadId, { type: 'sdp', sdp: n.params.sdp })
        return
      case 'thread/realtime/transcript/delta': {
        const role = transcriptRole(n.params.role)
        if (role) this.onRealtimeNotification(conn, n.params.threadId, { type: 'transcript.delta', role, delta: n.params.delta })
        return
      }
      case 'thread/realtime/transcript/done': {
        const role = transcriptRole(n.params.role)
        if (role) this.onRealtimeNotification(conn, n.params.threadId, { type: 'transcript.done', role, text: n.params.text })
        return
      }
      case 'thread/realtime/error':
        this.onRealtimeNotification(conn, n.params.threadId, { type: 'error', message: n.params.message })
        return
      case 'thread/realtime/closed':
        this.onRealtimeNotification(conn, n.params.threadId, { type: 'closed', reason: n.params.reason })
        return
      default: {
        // Voice audio, item and started notifications are not the run working.
        if (n.method.startsWith('thread/realtime/')) return
        // Deltas, token usage and status changes prove the run is alive.
        const params = n.params as { threadId?: unknown; turnId?: unknown } | undefined
        if (typeof params?.threadId !== 'string') return
        const s = this.route(params.threadId, typeof params.turnId === 'string' ? params.turnId : null)
        if (s) this.heartbeat(s)
      }
    }
  }

  private heartbeat(s: Session): void {
    this.hub.heartbeat(s.runId)
  }

  private onServerRequest(conn: Connection, req: ServerRequest): void {
    const rpc = conn.rpc
    const isApproval = APPROVAL_METHODS.has(req.method)
    if (!isApproval && req.method !== QUESTION_METHOD) {
      rpc.respondError(req.id, -32601, `Orbit does not handle ${req.method}`)
      return
    }
    const params = req.params as unknown as Record<string, unknown>
    const threadId = String(params['threadId'])
    const s = this.route(threadId, typeof params['turnId'] === 'string' ? params['turnId'] : null)
    if (!s) {
      rpc.respondError(req.id, -32000, `No Orbit run for thread ${threadId}`)
      return
    }
    const providerRequestId = providerRequestIdFor(conn, req.id)
    // A redelivered request overwrites its own entry; request.opened is idempotent downstream.
    this.requests.set(`${s.runId}:${providerRequestId}`, { runId: s.runId, conn, rpcId: req.id, method: req.method, params })
    this.emit(s.runId, {
      type: 'request.opened',
      providerRequestId,
      kind: isApproval ? 'approval' : 'question',
      prompt: { method: req.method, params, ...this.promptExtras(req.method, threadId, params) },
    })
  }

  /** What the approval card needs that the request params lack: the paths a file change touches. */
  private promptExtras(method: string, threadId: string, params: Record<string, unknown>): { paths?: string[] } {
    if (method !== 'item/fileChange/requestApproval') return {}
    const paths = this.fileChangePaths.get(`${threadId}:${String(params['itemId'])}`)
    return paths ? { paths } : {}
  }
}

function buildResponse(req: OpenRequest, answer: RequestAnswer): unknown {
  if (req.method === QUESTION_METHOD) {
    if (answer.kind !== 'question') throw new Error(`Codex request ${String(req.rpcId)} needs answers, not a decision`)
    const answers: ToolRequestUserInputResponse['answers'] = {}
    for (const [id, value] of Object.entries(answer.answers)) answers[id] = { answers: [value] }
    return { answers } satisfies ToolRequestUserInputResponse
  }
  if (answer.kind !== 'approval') throw new Error(`Codex request ${String(req.rpcId)} needs a decision, not answers`)
  if (req.method === 'item/permissions/requestApproval') {
    const requested = (req.params['permissions'] ?? {}) as PermissionsRequestApprovalResponse['permissions']
    const permissions: PermissionsRequestApprovalResponse['permissions'] = {}
    if (answer.decision !== 'decline') {
      if (requested.network) permissions.network = requested.network
      if (requested.fileSystem) permissions.fileSystem = requested.fileSystem
    }
    const scope = answer.decision === 'acceptForSession' ? 'session' : 'turn'
    return { permissions, scope } satisfies PermissionsRequestApprovalResponse
  }
  return { decision: answer.decision } satisfies CommandExecutionRequestApprovalResponse & FileChangeRequestApprovalResponse
}

/** A user message item's text parts without the PDF lines Orbit sent ahead of the text (textWithoutPdfLines): what Chad typed. */
const userMessageText = (item: Extract<ThreadItem, { type: 'userMessage' }>): string =>
  textWithoutPdfLines(item.content.flatMap((c) => (c.type === 'text' ? [c.text] : []))).text

const HISTORY_STATUS: Record<Turn['status'], ProviderHistoryTurn['status']> = {
  completed: 'completed',
  inProgress: 'in_progress',
  interrupted: 'interrupted',
  failed: 'failed',
}

const isoFromSeconds = (s: number | null): string | null => (s === null ? null : new Date(s * 1000).toISOString())

/** The newest of the thread's updatedAt and its turns' start and end times. */
function lastActivity(thread: Thread): string | null {
  const times = [thread.updatedAt, ...thread.turns.flatMap((t) => [t.startedAt, t.completedAt])]
  const newest = Math.max(...times.filter((t): t is number => typeof t === 'number'))
  return Number.isFinite(newest) ? isoFromSeconds(newest) : null
}

/**
 * A recorded turn: its last user message (a steer adds one; null when the items are not loaded), and its last
 * answer that is not commentary.
 */
function historyTurn(turn: Turn): ProviderHistoryTurn {
  let userText: string | null = null
  let answer: string | null = null
  for (const item of turn.items) {
    if (item.type === 'userMessage') {
      userText = unwrapDelegation(userMessageText(item))
    } else if (item.type === 'agentMessage' && item.phase !== 'commentary' && item.phase !== 'partial_answer') {
      answer = item.text
    }
  }
  const status = HISTORY_STATUS[turn.status]
  return {
    userText,
    status,
    assistantFinal: status === 'completed' ? answer : null,
    endedAt: isoFromSeconds(turn.completedAt),
  }
}

function toolSummary(item: ThreadItem): { name: string; summary: string; paths?: string[] } | null {
  switch (item.type) {
    case 'commandExecution':
      return { name: 'command', summary: item.command }
    case 'fileChange':
      return { name: 'file change', summary: item.changes.map((c) => c.path).join(', '), paths: item.changes.map((c) => c.path) }
    case 'mcpToolCall':
      return { name: `${item.server}.${item.tool}`, summary: '' }
    case 'dynamicToolCall':
      return { name: item.tool, summary: '' }
    case 'webSearch':
      return { name: 'web search', summary: item.query }
    default:
      return null
  }
}

function defaultSpawn(bin: string, args: string[], env: NodeJS.ProcessEnv): ChildLike {
  assertCodexBin(bin)
  return spawnChild(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } })
}
