import { queueDelegatedReply, delegationMessage, workerStartGuard } from './sessionTools/delegation'
import { capabilityById, resolveCapability } from '../shared/capabilities'
import { CapabilityUpdates, providerCopy } from './sessionTools/capabilityUpdates'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { attachmentsTitle, withCommand, withImages, type UserMessage } from '../shared/attachments'
import type { HeldReply } from '../shared/thread'
import { errorMessage } from '../shared/errors'
import { joinParagraphs } from '../shared/text'
import { SOURCE_LABEL } from '../shared/commands'
import { PROVIDER_TRAITS } from '../shared/providerTraits'
import { assertEffort, choiceForModel, controllable, defaultEffort, DEFAULT_MODEL, effortAllowed, effortChangeable, findModel, geminiModelId, modelRoute, speedChangeable, supportsFast, switchableModels } from '../shared/models'
import { isActive, isTerminal, runLooping, stopOwed } from '../shared/status'
import { isAcpProvider, isCliProvider } from '../shared/types'
import type { AnswerResult, PermissionProfile, Provider, RecoveryRecord, Run, RunStatus } from '../shared/types'
import { continueBlock, isObserved, isOrbitDriven, OUTSIDE_PLACE, UNKNOWN_MODEL } from '../shared/outside'
import { AGENT_TERMINAL_TITLE, TERMINAL_ALREADY_HOLDS, TERMINAL_CONFIRM_MS, TERMINAL_PROMPT_WAIT_MS, TERMINAL_RECHECK_MAX_MS, TERMINAL_BUSY, TERMINAL_CODEX_APP, TERMINAL_HOLDS, TERMINAL_NOT_LOCAL, TERMINAL_NOT_STARTED } from '../shared/terminal'
import { CLOSED_WHILE_ACTIVE, runDisplayTitle, START_NEW_RUN } from '../shared/runs'
import { usableExtraFolders, validateExtraFolders } from './extraFolders'
import { FOLDERS_NOT_LOCAL } from '../shared/extraFolders'
import { isRecorded, markRecorded } from './attachments'
import { discardKeeper, listKeepers } from './keeper/client'
import { uuidV7 } from './providers/codex/adapter'
import { DOT_CONNECTION_CHANGED, sameDotDestination } from './providers/dot/adapter'
import { assertNotStopped, DeliveryCancelledError, HISTORY_READ_TIMEOUT_MS, MessageNotDispatchedError, OLD_WATCHER_STOP_MS, ProcessAwayError, processAwayMessage, providerStartingMessage, QUIT_MS, RequestChangedError, RequestGoneError, SignInBeforeStartError, STOP_UNDER_WAY, StoppedBeforeSendError, WriterHeldError, type DeliveryGuard } from './providers/types'
import type { DotDestination, NormalizedEvent, OutgoingMessage, ProviderAdapter, ProviderHistory, RequestAnswer, RunConfig, StopOutcome, TerminalLaunch } from './providers/types'
import { applyRecord, UNKNOWN_HOLD, type OrbitHold } from './outside/observe'
import { connectedWithin, readHistoryCapped, reconcileRun, type Reconciled } from './recovery'
import { serialByKey } from './serial'
import { clearDrivenJobs, markContinuedElsewhere, markDriven, unmarkDriven } from './store/external'
import { getSetting, setSetting } from './store/settings'
import {
  answerPending,
  appendEvent,
  closePendingByProviderId,
  createRun,
  expireConnectorApprovals,
  expirePending,
  expirePendingById,
  getPending,
  getRun,
  keeperStateStore,
  lastEventSeq,
  lastRecoveryRecord,
  committedExchange,
  lastUserTurn,
  markRecoveryChecked,
  deliveryBoundary,
  hasUncertainDelivery,
  openDeliveryMessage,
  openPending,
  reopenPending,
  runIdsOfSession,
  runsToReconcile,
  setNativeRef,
  setRunEffort,
  setRunFast,
  setRunModel,
  endStop,
  setRunStopping,
  stopShortfall,
  clearRunsStopping,
  restoreRun,
  setRunError,
  setRunStatus,
  drivenNow,
  touch,
  type StoredUserTurn,
} from './store/runs'
import { cancelManagedReview } from './managedRequests'
import { finishManagedTurn, type SettledTurn } from './store/managedAttempts'
import { directoryKey, realOrResolved } from './paths'
import { isMissing } from './fsErrors'
import { afterCommit, stmt, transaction } from './store/db'
import { hasCompletedTurn, retryUserMessages } from './store/retryHistory'
import { launchDirectory } from './tickets/policy'
import { unlessAborted, waitAtMost, withDeadline } from './timeout'
import { cannotGo, Outbox, shownReply, StopUnderWayError, type OutboxEntry, type SendHandle } from './outbox'

export interface StartOptions {
  model?: string
  effort?: string | null
  /** Fast mode; refused on a model that does not offer it. */
  fast?: boolean
  permissionProfile?: PermissionProfile
  /** Where it works: absolute, and it must exist (none for a provider that runs nowhere on this Mac: the dot). */
  folder?: string
  /** Folders it works in beside `folder` (absolute); validated against it (validateExtraFolders) before anything is written. */
  extraFolders?: string[]
  /** The full text the agent receives, used instead of the instruction (the run keeps the instruction). */
  firstMessage?: string
  /**
   * The session this run starts as a native fork of (its history carried into a new session id), so the original's
   * record is never written. Only a session of the run's own provider forks. Recorded on the run's first message;
   * later resumes use the run's own session.
   */
  forkFrom?: { provider: Provider; nativeRef: string }
  /** The session it was started under, as provider:native_ref, written with the run (runs.parent_ref). */
  parentRef?: string
  /**
   * Runs inside the transaction that creates the step and run, before anything starts; a throw rolls the step back
   * and rejects the start. For rows that must exist exactly when the run does.
   */
  onCreated?: (run: Run) => void
  workerSignal?: AbortSignal
  beforeFirstWrite?: DeliveryGuard
  dotDestination?: DotDestination
}

/** Whether `path` is a folder that is there now. */
export const isFolder = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false

/** A run's folder can be moved or deleted between runs; say so instead of surfacing a raw spawn ENOENT. */
export function assertFolder(folder: string): string {
  const info = statSync(folder, { bigint: true, throwIfNoEntry: false })
  if (!info?.isDirectory()) throw new Error(`Folder not found: ${folder}`)
  return directoryKey(info)
}

/**
 * Observers told about a run after its writes commit. They must only queue work (never block or throw); the
 * supervisor also guards each call so an observer can never break a run.
 */
export interface RunHooks {
  onRunStarted?(run: Run): void
  /**
   * A turn ended in any way (the run was active and no longer is): completed, failed, interrupted, or interrupted
   * by a restart. `uptoSeq` is the run's last event sequence when it ended: later events are not this turn's.
   */
  onTurnEnded?(run: Run, uptoSeq: number): void
  /** A live turn completed (once per turn; a repeated turn.completed does not fire it again). Follows onTurnEnded. */
  onTurnCompleted?(run: Run, uptoSeq: number): void
  /** The run's board card moved to a new key with its group and pin: its native ref arrived or changed. */
  onCardMoved?(run: Run): void
  /**
   * What the run's thread view shows changed on Orbit's side, not in the agent's record: a notice was recorded, or its
   * speed changed. The view reloads on it (record writes reach it through its own file watch).
   */
  onThreadChanged?(run: Run): void
  /** The run's folder was found there as it started or resumed: Orbit got into it (FolderGrants.grant). */
  onFolderReached?(run: Run): void
}

/**
 * Several observers as one: each hook is called in order, and one that throws is logged without keeping the rest
 * from being told.
 */
export function combineHooks(...hooks: RunHooks[]): RunHooks {
  const each = (name: keyof RunHooks, call: (hook: RunHooks) => void, run: Run): void => {
    for (const hook of hooks) {
      try {
        call(hook)
      } catch (err) {
        console.error(`[orbit] ${name} hook failed for run ${run.id}: ${errorMessage(err)}`)
      }
    }
  }
  return {
    onRunStarted: (run) => each('onRunStarted', (h) => h.onRunStarted?.(run), run),
    onTurnEnded: (run, uptoSeq) => each('onTurnEnded', (h) => h.onTurnEnded?.(run, uptoSeq), run),
    onTurnCompleted: (run, uptoSeq) => each('onTurnCompleted', (h) => h.onTurnCompleted?.(run, uptoSeq), run),
    onCardMoved: (run) => each('onCardMoved', (h) => h.onCardMoved?.(run), run),
    onThreadChanged: (run) => each('onThreadChanged', (h) => h.onThreadChanged?.(run), run),
    onFolderReached: (run) => each('onFolderReached', (h) => h.onFolderReached?.(run), run),
  }
}

/**
 * Hooks told only of runs whose provider's turns Orbit analyzes (PROVIDER_TRAITS): Tasks and the housekeeper's model
 * jobs never hear of the dot's, whose conversation is ChatGPT's own and each of whose messages would cost a model call.
 */
export function analyzedOnly(hooks: RunHooks): RunHooks {
  const analyzed = (run: Run) => PROVIDER_TRAITS[run.provider].analyzed
  return {
    onRunStarted: (run) => analyzed(run) && hooks.onRunStarted?.(run),
    onTurnEnded: (run, uptoSeq) => analyzed(run) && hooks.onTurnEnded?.(run, uptoSeq),
    onTurnCompleted: (run, uptoSeq) => analyzed(run) && hooks.onTurnCompleted?.(run, uptoSeq),
    onCardMoved: (run) => analyzed(run) && hooks.onCardMoved?.(run),
    onThreadChanged: (run) => analyzed(run) && hooks.onThreadChanged?.(run),
    onFolderReached: (run) => analyzed(run) && hooks.onFolderReached?.(run),
  }
}

/** A turn a status move ended, to announce once its writes commit. */
interface TurnEnd {
  runId: string
  uptoSeq: number
  completed: boolean
}

type StatusOptions = Parameters<typeof setRunStatus>[3]

export interface RunChange {
  prior?: string | null
  firstOutput?: boolean
}

/** How far back a launch checks runs an earlier launch already interrupted. */
const RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000

/** One run's check against its provider record at launch. */
interface RestartCheck {
  outcome: Reconciled
  /** The record as found; an unreadable one (a read that failed or timed out) is not a check and is retried. */
  record: RecoveryRecord
  stored: StoredUserTurn
}

/**
 * A send to a provider that runs nowhere on this Mac (remoteSendBegins). `settle()`, once per send, answers how the run
 * was before the first of the sends on their way, and that send's message, when it was the last of them; else null.
 */
interface RemoteSend {
  settle(): { was: Run; fromSeq: number } | null
}

/**
 * The setting that keeps when Orbit last quit (epoch ms), so the next launch knows when Orbit let go of the sessions
 * no keeper accounts for.
 */
export const LAST_QUIT_KEY = 'orbit.lastQuitAt'

/**
 * Orbit is quitting: its idle children stop now, and a turn still running goes on under its keeper (Claude) or Orbit's
 * Codex app-server, for the next launch to reattach. Bounds the sessions no keeper accounts for.
 */
export const markQuit = (db: DatabaseSync, at = Date.now()): void => setSetting(db, LAST_QUIT_KEY, String(at))

/** What a start, send or continue hears once a quit is under way: nothing new starts while the runs are let go. */
export const QUITTING = 'Orbit is quitting'

/**
 * A message the run recorded whose send then failed, for a provider that runs nowhere on this Mac (the dot): its log
 * says it was not sent, and its files stay with that record (isRecorded). The message is the send's failure.
 */
export class NotSentError extends Error {}

/** The recorded prompt has a single retry owner, the thread's Send again card. */
export class GeminiReplySavedError extends MessageNotDispatchedError {
  constructor(cause: MessageNotDispatchedError) {
    super(cause.message, { cause })
  }
}

/** A send refused because the run's saved extra folders no longer all hold (assertExtraFolders); the message says which. */
class ExtraFoldersRefusal extends Error {}

/**
 * Persist the dot's idempotency token and the client ID needed to match a managed Codex prompt during replay.
 */
function withRequestId(provider: Provider, message: UserMessage, guard?: DeliveryGuard): UserMessage {
  if (provider === 'codex' && guard?.onDispatch) return { ...message, requestId: uuidV7() }
  return PROVIDER_TRAITS[provider].local ? message : { ...message, requestId: message.requestId ?? randomUUID() }
}

/** A message event's `requestId` field: the id it was posted with (withRequestId), when it has one. */
const requestIdField = (message: { requestId?: string }): { requestId?: string } => (message.requestId ? { requestId: message.requestId } : {})
const composerRequestField = ({ composerRequest }: Pick<UserMessage, 'composerRequest'>) => composerRequest ? { composerRequest } : {}

export { STOP_UNDER_WAY }

/**
 * The run's error once a Stop ends (`left`: what it left), or once what it left settles; undefined leaves it. A Stop's
 * shortfall is the error of a run it `moves` to interrupted. A retry of an unfinished Stop (`prior`: the error it set)
 * replaces or clears that error and no other, whatever became of the run; one that could not tell leaves it.
 */
function stopError(prior: string | null, current: string | null, left: StopOutcome, moves: boolean): string | null | undefined {
  if (prior === null) return moves && left.shortfall ? left.shortfall : undefined
  if ((current !== null && current !== prior) || (left.unfinished === undefined && !left.shortfall)) return undefined
  return left.shortfall || null
}

/** An adapter's interrupt result as a StopOutcome: a bare string is only a shortfall. */
const stopOutcome = (r: StopOutcome | string | void): StopOutcome => (typeof r === 'string' ? { shortfall: r } : (r ?? {}))

/** A stored user message event. */
type UserEvent = Extract<NormalizedEvent, { type: 'message' }>

interface SendOptions {
  checked: boolean
  entry?: OutboxEntry
  beforeDelivery?: DeliveryGuard
  /** Last stored event when a Gemini follow-up was addressed to a running turn. */
  steerSince?: number
}

type StopGuard = { turnId: string; current(): boolean }
class StaleStopError extends Error {}

/**
 * Why a session cannot switch between OpenRouter's models and its provider's own: Codex cannot move a thread to another
 * model provider (switchableModels keeps a run on its model's route).
 */
export const ROUTE_SWITCH_REFUSED = "A session can't switch between OpenRouter's models and Codex's own: start a new session on that model"

/** Undefined leaves the tier of an imported Codex session to Codex until its speed is known. */
const configuredFast = (run: Run): boolean | undefined => run.fastKnown === false ? undefined : run.fast

/** Why a slash command cannot start a session that never started: the message that never arrived must go first. */
export const NEVER_STARTED_COMMAND = 'This session never started, so a command cannot be its first message. Send your request again first.'

/**
 * The message that starts a never-created Claude conversation (Supervisor.neverStarted): the messages that never reached
 * it, oldest first, then `message`, as one, their files together. Earlier commands are left out: nothing ran them, and
 * inside other text they would be plain words. A command goes alone, as typed (send refuses one with text before it).
 */
export function withUnsent(unsent: UserEvent[], message: UserMessage): UserMessage {
  if (message.command) return message
  const prior = unsent.filter((m) => !m.command)
  return { text: joinParagraphs(...prior.map((m) => m.text), message.text), images: [...prior.flatMap((m) => m.images ?? []), ...message.images],
    ...composerRequestField(message) }
}

/** An entry its run has not recorded yet (one on its way loses its row as the run records it): shown and counted as waiting. */
const unrecorded = (e: OutboxEntry): boolean => e.state !== 'sending' || e.row !== null

/**
 * Why a run is held, out of this Orbit's reach: the error it shows, and whether that is its provider still starting
 * (taken back once it answers) rather than another Orbit's process holding it.
 */
interface Hold {
  message: string
  starting: boolean
}

/** What a send, interrupt or answer on a held run says: the starting message, or that another Orbit holds it. */
const refusal = (hold: Hold | undefined): string => (hold?.starting ? hold.message : processAwayMessage())

/** How often a run whose process another Orbit holds is checked again, while there is any. */
export const AWAY_RECHECK_MS = 15_000

/** How often the record of a run whose held messages wait on it (the launch could not read it) is read again. */
export const RECORD_RETRY_MS = 30_000

/** How many times a launch reads such a record again on its own; after that, the next launch or Chad's send does. */
export const RECORD_RETRIES = 10

/** How long the Codex app's refusal of a send counts as it holding the thread (appHolds). */
export const APP_HELD_MS = 60_000

export interface SupervisorOptions {
  /** Settle managed board state inside the turn transaction. Publish changes only after commit. */
  onManagedTurn?: (agentId: string, runId: string, turn: SettledTurn) => void
  /** A heartbeat advanced this row's activity. Include it the next time the board refreshes. */
  onHeartbeat?: (runId: string) => void
  /** Default AWAY_RECHECK_MS; tests shorten it. */
  awayRecheckMs?: number
  /** The last send, voice hold or reconnect settled. Recheck pending deliveries. */
  onDeliveryIdle?: (runId: string) => void
  /** The outbox changed. Recheck pending quits and side-session waits. */
  heldChanged?: (runId: string) => void
  /**
   * Whether the provider can take what the last Orbit held for its runs, at launch: not hidden, and not missing. Absent:
   * every provider can.
   */
  providerShown?: (provider: Provider) => boolean
  /**
   * Settles once the launch's provider detection finished, so providerShown answers from it: until then nothing the
   * last Orbit held is sent or recorded not sent. Absent: providerShown answers already.
   */
  providersKnown?: Promise<unknown>
  /** Default RECORD_RETRY_MS; tests shorten it. */
  recordRetryMs?: number
  /** Default TERMINAL_PROMPT_WAIT_MS; tests shorten it. */
  terminalPromptWaitMs?: number
  /** Whether runs get Orbit's session tools (RunConfig.sessionTools): only while their socket listens. Default yes. */
  sessionTools?: () => boolean
  /** Bound server tools for explicit worker requirements only. */
  exposedTools?: () => readonly string[]
  routerAvailable?: () => boolean
  /** A run's Chrome by its provider (RunConfig.chrome), read as each run starts or resumes. Absent: left to the provider. */
  chrome?: (provider: Provider) => boolean | undefined
}

/**
 * At quit, once Tasks stopped its own runs: each adapter lets go of its runs its own way (Claude's busy children go
 * on under their keepers, Codex's turns in Orbit's app-server under the watcher), all at once, each by its own deadline
 * (`quitMs` from now). Codex waits first for `first` (the launch's stop of the Codex watcher a quit left), at most
 * OLD_WATCHER_STOP_MS, so its letting go never meets a watcher still stopping; Claude's keepers have nothing to do with
 * it and start at once. Never takes longer than the latest deadline; a failure is logged, never thrown.
 */
export async function letRunsGo(
  adapters: readonly { provider: 'claude' | 'codex'; dispose(deadline?: number): Promise<void> }[],
  quitMs: Readonly<Record<'claude' | 'codex', number>> = QUIT_MS,
  first?: Promise<unknown>,
): Promise<void> {
  const warn = (what: string) => (err: unknown) => console.warn(`[orbit] ${what} at quit failed: ${errorMessage(err)}`)
  // Each adapter is told when its time ends, so its own waits end in time to still act.
  const start = Date.now()
  const ready = (a: { provider: Provider }) => (first && a.provider === 'codex' ? waitAtMost(first, OLD_WATCHER_STOP_MS) : Promise.resolve())
  const all = Promise.all(adapters.map((a) => ready(a).then(() => a.dispose(start + quitMs[a.provider])).catch(warn(`letting ${a.provider} runs go`))))
  const ms = Math.max(0, ...adapters.map((a) => quitMs[a.provider]))
  await withDeadline(all, start + ms - Date.now(), `letting runs go took over ${ms} ms`).catch(warn('waiting for runs to be let go'))
}

/**
 * Owns the provider adapters, persists their events, and broadcasts run changes (the board's sessions).
 */
export class RunSupervisor {
  previewPid(run: Run) {
    return this.adapters[run.provider].previewPid?.(run.id)
  }

  /** Runs whose current turn produced a final assistant message. */
  private finalSeen = new Set<string>()
  /** Committed user turns still waiting for their first live assistant text, by run. */
  private readonly awaitingFirstOutput = new Map<string, number>()
  // A watched thread can beat the CLI's record. Keep only committed event keys, never a second transcript.
  private readonly earlyReplies = new Map<string, { user: number; answer: number; nativeRef: string | null; at: number }>()

  earlyReply(run: Run) {
    const reply = this.earlyReplies.get(run.id)
    if (!reply || reply.nativeRef !== run.nativeRef || Date.now() - reply.at >= 30_000) return
    const exchange = committedExchange(this.db, run.id, reply.user, reply.answer)
    if (exchange) return { ...exchange, answer: reply.answer, at: reply.at }
  }

  /** Observed outside runs a continue is taking over right now. */
  private takingOver = new Set<string>()
  /** Runs whose session Orbit's terminal holds (openTerminal): no send of Orbit's goes there until it lets go. */
  private readonly terminalHeld = new Set<string>()
  private sharedTerminalStarts = 0
  /**
   * Held runs whose TUI took a prompt its record does not show yet (terminalSubmitted): when, and how many reads looked
   * for it. Each counts at a quit (terminalTurnCount) until a read finds the record written since.
   */
  private readonly terminalSubmits = new Map<string, { at: number; reads: number }>()
  /** The next record read for the prompts in terminalSubmits, while one is due. */
  private terminalConfirm: NodeJS.Timeout | null = null
  /** A read for them runs now: a prompt taken meanwhile waits for the next (confirmTerminalSoon). */
  private terminalReading = false
  /** A quit is under way (closeForQuit): no run starts, and nothing more is sent to one. */
  private quitting = false
  /**
   * When Orbit last quit before this launch (epoch ms; 0 when none was recorded). A Claude child kept past the quit is
   * reattached at launch, which holds its session again or dates when it ended; every other child of Orbit's ended at
   * the quit, so a session written after it, with no process of this launch holding it, was written by another process.
   */
  private readonly lastQuitAt: number
  /**
   * Runs whose process runs on out of this Orbit's reach (another Orbit holds its keeper), by run id: the error they
   * show, and the check of it in flight, so the timer and a send never take one back twice at once. Nothing is sent to
   * one (takeBack); each is checked again every awayRecheckMs until taken back or settled.
   */
  private away = new Map<string, Hold & { check: Promise<boolean> | null }>()
  /** Providers still starting after launch waited on them: their runs are held, then taken back once they answer. */
  private starting = new Set<Provider>()
  private awayTimer: ReturnType<typeof setInterval> | null = null
  /**
   * What waits for each run, in the order typed (Outbox): a command sent while a turn runs is never steered into it,
   * and once anything waits, everything sent after it waits too. Each goes as its own turn once the turn before it
   * completes; a turn that ends any other way, or a Stop, drops them as not sent. Stored, so after a crash or quit they
   * go once Orbit is back (resumeHeld). Each run's Stop gate, sends in flight and effort changes are kept there too.
   */
  private readonly outbox: Outbox
  /**
   * Runs with what the last Orbit held for them, until the launch check settled them (resumeHeld): nothing of theirs is
   * released or dropped before, whatever turn end the check announces.
   */
  private readonly restored: Set<string>
  /** The runs the last Orbit left held messages for (restored as the launch began). */
  private readonly leftAtLaunch: Set<string>
  /**
   * Restored runs whose record the launch check could not read (a read that failed or timed out), each with its read
   * under way: what waits for them stays restored, shown waiting, until a read succeeds (this launch, every
   * recordRetryMs, or the next launch), then goes by the restart rule. Recorded not sent before, those messages would
   * stand as the run's last turn, and the next launch could no longer recover the answer its record holds.
   */
  private readonly unread = new Map<string, { check: Promise<void> | null; tries: number }>()
  private unreadTimer: ReturnType<typeof setInterval> | null = null
  /** resumeHeld ran: provider detection finished, so what the last Orbit held may go. */
  private resumed = false
  /**
   * Codex threads whose last send was refused because another app (the Codex app) held them, by when; cleared by a
   * send that lands, and stale after APP_HELD_MS (the app may have let go; a send it refuses again holds it again).
   */
  private readonly appHeld = new Map<string, number>()
  /** Per run, its sends to a provider that runs nowhere on this Mac still on their way, and how the run was before them. */
  private readonly remoteSends = new Map<string, { was: Run; fromSeq: number; count: number }>()
  /** continueRun's extra folder checks, one at a time per run in send order, so a later send's check never ends first. */
  private readonly folderChecks = serialByKey<string>()
  // A retry is exclusive in memory while its card stays durable. The outbox row or recorded prompt
  // takes ownership in the same transaction that resolves the original card.
  private readonly retrying = new Map<string, { message: UserMessage; savedMessageSeq: number }>()
  private readonly capabilityUpdates = new CapabilityUpdates()
  private readonly recoveryStop = new AbortController()
  /** Runs whose session Orbit is taking back from a process that outlived the last Orbit (reattach), until it is done. */
  private readonly reattaching = new Set<string>()

  constructor(
    private db: DatabaseSync,
    private adapters: Record<Provider, ProviderAdapter>,
    private broadcast: (runId: string, relink?: boolean, change?: RunChange) => void,
    private hooks: RunHooks = {},
    private readonly opts: SupervisorOptions = {},
  ) {
    clearRunsStopping(this.db)
    this.outbox = new Outbox(db, 'run', opts.onDeliveryIdle)
    this.restored = new Set(this.outbox.keys())
    this.leftAtLaunch = new Set(this.restored)
    const quit = Number(getSetting(this.db, LAST_QUIT_KEY))
    this.lastQuitAt = Number.isFinite(quit) && quit > 0 ? quit : 0
    for (const adapter of Object.values(adapters)) {
      adapter.onEvent((runId, e) => this.handle(runId, e))
    }
  }

  /**
   * Run once at launch, before any IPC call acts on a run. A turn Orbit left running goes on under its keeper (Claude)
   * or Orbit's Codex app-server, so each run that was active when Orbit closed is first taken back by its adapter, as is
   * every run a keeper folder names: its events continue from where the last Orbit left off, ordinary ones, with no
   * "Recovered" label. Each attempt is bounded like a history read, all in parallel. A run that cannot be taken back (its process
   * died with the machine or its keeper, an attempt failed or timed out), and each run an earlier launch interrupted
   * within RECOVERY_WINDOW_MS not yet checked, is settled from the provider's own record, read only: a turn that
   * finished while closed is recovered, a send the record cannot confirm is marked delivery uncertain, and anything else
   * is interrupted. A run whose process still runs but cannot be taken back (another Orbit holds its keeper, it speaks
   * another protocol, or it did not answer in time) is neither: it keeps its status, its error says it runs on in the
   * background, and its adapter counts it as held. A keeper folder nothing took back goes once its keeper is gone. No
   * answer or resend is ever sent to an agent here; once the runs are settled, what the last Orbit held for them goes
   * on by its own rules (resumeHeld), so a run idle now sends the first message that waited for it.
   */
  async reconcileAfterRestart(): Promise<void> {
    const runs = runsToReconcile(this.db, CLOSED_WHILE_ACTIVE, Date.now() - RECOVERY_WINDOW_MS)
    const keepers = await listKeepers().catch((err: unknown): string[] => {
      console.warn(`[orbit] could not list run keepers: ${errorMessage(err)}`)
      return []
    })
    if (this.quitting) return
    // The runs active at the quit, and every run a keeper folder names: an interrupted one an earlier launch could not
    // take back, or an idle one whose background jobs kept its child going. Each is tried once.
    const kept = new Set(keepers)
    const listed = new Set(runs.map((r) => r.id))
    const tried = [
      ...runs.filter((r) => isActive(r.status) || kept.has(r.id)),
      ...keepers.filter((id) => !listed.has(id)).flatMap((id) => getRun(this.db, id) ?? []),
    ]
    const outcomes = await Promise.all(tried.map(async (run) => ({ run, ...(await this.checkBack(run)) })))
    if (this.quitting) return
    const back = new Set(outcomes.filter((o) => o.back).map((o) => o.run.id))
    // A run whose process still runs out of reach (its keeper refused, spoke another protocol, or did not answer in
    // time) is not settled from its record: its turn goes on. It keeps its status, and its error says so (markAway).
    const away = new Map(outcomes.flatMap((o) => (o.away === null ? [] : [[o.run.id, o.away] as const])))
    // A run of a provider that runs nowhere on this Mac (the dot) went on where it runs while Orbit was closed: it is idle
    // (its sync brings what came meanwhile, and its adapter its confirmations), never read as cut short by the quit. One
    // that never reached its conversation (its start was cut short before it had a room) has nothing that went on: it
    // is settled as any start cut short.
    const elsewhere = (r: Run) => !PROVIDER_TRAITS[r.provider].local && r.nativeRef !== null
    const left = runs.filter((r) => !back.has(r.id) && !away.has(r.id) && !elsewhere(r))
    const lines = keeperStateStore(this.db)
    const [checks] = await Promise.all([
      Promise.all(left.map((run) => this.reconcileOne(run))),
      Promise.all(
        keepers
          .filter((id) => !back.has(id))
          .map((id) =>
            discardKeeper(id, (gen) => lines.forget(id, gen)).catch((err: unknown) =>
              console.warn(`[orbit] could not remove the keeper folder of run ${id}: ${errorMessage(err)}`),
            ),
          ),
      ),
    ])
    // Shutdown cancels reads. Leave the batch for the next launch, without recording a failed turn.
    if (this.quitting) return
    const checkOf = new Map(left.map((run, i) => [run.id, checks[i]!]))
    for (const [id, check] of checkOf) if (check.record === 'unreadable' && this.restored.has(id)) this.markUnread(id)
    // The away runs' errors are written with the settlements, in one transaction; the board is told once, below.
    const ends = transaction(this.db, () => {
      for (const [id, hold] of away) setRunError(this.db, id, hold.message)
      return runs.map((run) => {
        if (away.has(run.id)) return null
        if (elsewhere(run)) {
          markRecoveryChecked(this.db, run.id)
          return isActive(run.status) ? this.transition(run, 'idle') : null
        }
        const check = checkOf.get(run.id)
        if (check) return this.settleAfterRestart(run, check)
        // An interrupted run its keeper gave back: what its turn did came through as events, so no later launch reads
        // its record for it again. Its status stands, as for any late event on an ended run.
        if (!isActive(run.status)) markRecoveryChecked(this.db, run.id)
        return null
      })
    })
    // Only once their errors are committed are they held in memory and checked again.
    for (const [id, hold] of away) this.holdAway(id, hold)
    for (const id of new Set([...listed, ...kept])) this.broadcast(id)
    for (const end of ends) this.announce(end)
    // Whether each provider can take what waits is known once detection finished; the launch does not wait for it.
    const resume = (): void => this.resumeHeld()
    if (!this.opts.providersKnown) return resume()
    void this.opts.providersKnown
      .then(resume, resume)
      .catch((err: unknown) => console.error(`[orbit] could not resume what the last Orbit held: ${errorMessage(err)}`))
  }

  /**
   * At launch, once the runs are settled and provider detection finished: what the last Orbit held for each run goes on
   * waiting, in the order typed and by the same rules (resumeOne), but for a run whose record could not be read: its
   * messages wait for a read that succeeds (unread).
   */
  private resumeHeld(): void {
    this.resumed = true
    for (const runId of [...this.restored]) if (!this.unread.has(runId)) this.resumeOne(runId)
    this.armReread()
  }

  /** Reads the unread runs' records again every recordRetryMs, once resumeHeld ran, until none is left. */
  private armReread(): void {
    if (!this.resumed || this.unread.size === 0 || this.quitting || this.unreadTimer) return
    this.unreadTimer = setInterval(() => void this.rereadAll(), this.opts.recordRetryMs ?? RECORD_RETRY_MS)
    this.unreadTimer.unref?.()
    // The first read again at once: one that timed out under the launch's load may well read now.
    void this.rereadAll()
  }

  /**
   * A run settled from a record that could not be read while what the last Orbit held for it still waits (one another
   * Orbit held at launch, settled later): it waits on that record as the launch check's would (unread).
   */
  private holdUnread(runId: string): void {
    // One on its way is Chad's own send, which ends the turn the record knows: nothing waits on the record then.
    // Only what the last Orbit left: what Chad sent this launch waits on the run's turn, not its record.
    const entries = this.outbox.list(runId)
    if (!this.leftAtLaunch.has(runId) || entries.length === 0 || entries.some((e) => e.state === 'sending')) return
    this.restored.add(runId)
    this.markUnread(runId)
    this.opts.heldChanged?.(runId)
    this.armReread()
  }

  /** The run's held messages wait on its record (unread), read again up to RECORD_RETRIES times. */
  private markUnread(runId: string): void {
    this.unread.set(runId, { check: null, tries: 0 })
  }

  /**
   * What the last Orbit held for one run goes on waiting, in the order typed and by the same rules, so a run idle now
   * (its turn completed, while Orbit was closed or before) sends the first at once, one whose turn runs on (taken back,
   * or another Orbit's) once that turn completes. An entry that cannot go as it reaches the front (its provider hidden
   * or missing, a file it carries gone) is recorded as not sent instead, for Send again. All of a run's are when the run
   * is continued elsewhere, or its turn ended any other way than completing (failed, stopped, or cut short with Orbit:
   * its record cannot always tell which, so it is read as a turn that ended so live, which drops what waits), or it
   * still has a message whose delivery is uncertain (what follows it would go before it is settled). A run that is gone
   * takes nothing.
   */
  private resumeOne(runId: string): void {
    if (!this.restored.delete(runId)) return
    // Counted again by the quit guard (heldCount) once no longer waiting on its record.
    if (this.unread.delete(runId)) this.opts.heldChanged?.(runId)
    const run = getRun(this.db, runId)
    if (!run) {
      this.outbox.forget(runId)
      return
    }
    const ended = run.status === 'failed' || run.status === 'interrupted'
    if (isObserved(run) || ended || hasUncertainDelivery(this.db, runId)) this.dropWaiting(runId)
    else if (!this.away.has(runId)) this.releaseIfIdle(runId)
  }

  /**
   * Reads every unread run's record again (reread), each up to RECORD_RETRIES times; the timer stops once none is left
   * to read.
   */
  private async rereadAll(): Promise<void> {
    const due = [...this.unread].filter(([, u]) => u.tries < RECORD_RETRIES && !u.check)
    for (const [, u] of due) u.tries++
    await Promise.all(due.map(([id]) => this.reread(id)))
    if (![...this.unread.values()].some((u) => u.tries < RECORD_RETRIES) && this.unreadTimer) {
      clearInterval(this.unreadTimer)
      this.unreadTimer = null
    }
  }

  /**
   * Reads an unread run's record again; once it reads, the run is settled from it as the launch check would have (a
   * turn that finished while Orbit was closed is recovered) and what waits for it goes by the restart rule
   * (resumeOne). One read at a time per run; never rejects.
   */
  private reread(runId: string): Promise<void> {
    const unread = this.unread.get(runId)
    if (!unread) return Promise.resolve()
    unread.check ??= this.rereadOnce(runId)
      .catch((err: unknown) => console.warn(`[orbit] reading the record of run ${runId} again failed: ${errorMessage(err)}`))
      .finally(() => (unread.check = null))
    return unread.check
  }

  private async rereadOnce(runId: string): Promise<void> {
    const run = getRun(this.db, runId)
    const check = run && (await this.reconcileOne(run))
    if (check?.record === 'unreadable' || this.quitting) return
    // Settled as the next launch would settle it: only while it stands as the launch check left it.
    const now = getRun(this.db, runId)
    if (check && now?.status === 'interrupted' && !isObserved(now)) {
      const end = transaction(this.db, () => this.settleAfterRestart(now, check))
      this.broadcast(runId)
      this.announce(end)
    }
    this.resumeOne(runId)
  }

  private armAwayRecheck(): void {
    if (this.awayTimer || this.away.size === 0) return
    this.awayTimer = setInterval(() => void this.recheckAway(), this.opts.awayRecheckMs ?? AWAY_RECHECK_MS)
    this.awayTimer.unref?.()
  }

  /** Checks every run another Orbit held at the last check again; the timer stops once none is left. */
  async recheckAway(): Promise<void> {
    await Promise.all([...this.away.keys()].map((id) => this.retake(id)))
    if (this.away.size === 0 && this.awayTimer) {
      clearInterval(this.awayTimer)
      this.awayTimer = null
    }
  }

  /**
   * Checks one run another Orbit held: taken back once its keeper is free (or what that keeper left is replayed once it
   * ended), else settled from its record once nothing of it runs any more. True while it still runs out of reach. The
   * run stays away until the check's outcome is committed, so a send meanwhile waits on this check (takeBack) rather
   * than start a turn the settlement would end. Never rejects: a failure is logged, and the run is checked again later.
   */
  private retake(runId: string): Promise<boolean> {
    const held = this.away.get(runId)
    if (!held) return Promise.resolve(false)
    held.check ??= this.retakeOnce(runId)
      .catch((err: unknown) => {
        console.warn(`[orbit] checking run ${runId} held by another Orbit failed: ${errorMessage(err)}`)
        return this.away.has(runId)
      })
      .finally(() => (held.check = null))
    return held.check
  }

  private async retakeOnce(runId: string): Promise<boolean> {
    const run = getRun(this.db, runId)
    const shown = this.away.get(runId)?.message
    if (!run || shown === undefined) return false
    const { back, away } = await this.checkBack(run)
    if (this.quitting) return true
    if (away) {
      // Still held, maybe now for another reason (its provider up, another Orbit's process holding it): it says so.
      if (away.message !== shown) this.markAway(runId, away)
      else this.holdAway(runId, away)
      return true
    }
    const now = this.requireRun(runId)
    let end: TurnEnd | null = null
    if (!back && isActive(now.status)) {
      // Nothing of it runs any more and nothing replayed ended its turn: its record says what became of it.
      const check = await this.reconcileOne(now)
      if (this.quitting) return true
      if (check.record === 'unreadable') this.holdUnread(runId)
      end = transaction(this.db, () => this.settleAfterRestart(this.requireRun(runId), check))
    } else if (now.error === shown) {
      setRunError(this.db, runId, null)
    }
    this.away.delete(runId)
    this.broadcast(runId)
    this.announce(end)
    // What waited for it while another Orbit held it goes now if it is idle.
    if (!end) this.releaseIfIdle(runId)
    return false
  }

  /**
   * Before anything is sent to a run or recorded for it (a send, an interrupt, an answer): a run another Orbit holds is
   * checked again (retake), and while it still runs out of reach the action is refused with ProcessAwayError, the run
   * and its requests left as they were. With `leftover` (a send, which resumes the run), a run not known to be away
   * whose adapter can meet a process of it out of reach is checked too (checkBack): a process that outlived the last
   * Orbit is taken back first, or what it left replayed, so the resume after the message never finds it held by another
   * Orbit once the message is recorded. While another Orbit holds it, it is marked away (markAway) and the send refused,
   * nothing recorded. A run just checked again is not checked a second time.
   */
  private async takeBack(run: Run, leftover = false): Promise<void> {
    if (this.away.has(run.id)) {
      const stillAway = await this.retake(run.id)
      this.assertOpen()
      if (stillAway) throw new ProcessAwayError(refusal(this.away.get(run.id)))
      return
    }
    if (!leftover || !this.adapters[run.provider].unreachable) return
    const { away } = await this.checkBack(run)
    if (!away) return
    this.markAway(run.id, away)
    throw new ProcessAwayError(refusal(away))
  }

  /**
   * The run's process runs on out of reach (another Orbit holds it): its error says so and the board is told, nothing
   * is sent to it, and it is checked again every awayRecheckMs until taken back (retakeOnce clears that error) or
   * settled.
   */
  private markAway(runId: string, hold: Hold): void {
    const run = getRun(this.db, runId)
    if (!run) return
    // Only the error: the run's status, end time and open requests stand, since its process runs on elsewhere.
    setRunError(this.db, runId, hold.message)
    this.holdAway(runId, hold)
    this.broadcast(runId)
  }

  /** Holds a run whose away error is written: refused until taken back, and checked again every awayRecheckMs. */
  private holdAway(runId: string, hold: Hold): void {
    // A check of it already in flight stays the one: the run is never taken back twice at once.
    const held = this.away.get(runId)
    if (held) Object.assign(held, hold)
    else this.away.set(runId, { ...hold, check: null })
    if (!this.quitting) this.armAwayRecheck()
    // Its provider answered before the hold was made (providerUp found it still starting): taken back now.
    const provider = getRun(this.db, runId)?.provider
    if (hold.starting && provider && !this.starting.has(provider) && !held?.check) void this.retake(runId)
  }

  /**
   * Takes the run back from a process of it that outlived the last Orbit (reattach), and when that took nothing back,
   * why it still runs out of this Orbit's reach (stillRunning): `away` is null once nothing of it does.
   */
  private async checkBack(run: Run): Promise<{ back: boolean; away: Hold | null }> {
    const { back, why, starting } = await this.reattach(run)
    if (starting) return { back, away: { message: providerStartingMessage(SOURCE_LABEL[run.provider]), starting: true } }
    const message = back ? null : await this.stillRunning(run, why)
    return { back, away: message === null ? null : { message, starting: false } }
  }

  /**
   * Whether the run's adapter took it back from a process that outlived the last Orbit, and when not, why (a failed
   * or timed out attempt). Not back for an adapter with no such processes, a run with no session id or observed
   * elsewhere, and an attempt that failed or timed out. A timed out attempt is aborted, so the adapter undoes it rather
   * than take the run back after it was reconciled. A replay that leaves the run active with no process holding it
   * (its turn never ended where the replay could see it) is not back either: the run is settled from its record.
   */
  private async reattach(run: Run): Promise<{ back: boolean; why?: string; starting?: true }> {
    const adapter = this.adapters[run.provider]
    if (!adapter.reattach || !run.nativeRef || isObserved(run)) return { back: false }
    const message = `Reattach timed out after ${HISTORY_READ_TIMEOUT_MS} ms`
    const abort = new AbortController()
    const signal = AbortSignal.any([abort.signal, this.recoveryStop.signal])
    this.reattaching.add(run.id)
    try {
      // A provider is only given the extra folders that pass the check now (usableExtraFolders): all of them, as saved,
      // when they still do, so a kept child launched with them is not read as stale.
      const usable = run.extraFoldersSet && !run.extraFoldersError ? { extraFolders: await usableExtraFolders(run.folder, run.extraFolders) } : {}
      const cfg = { ...this.configFor(run), ...usable, nativeRef: run.nativeRef }
      // A run whose provider is still starting is held, never settled from its record (providerUp); the deadline below
      // times only the reattach itself.
      if (!(await this.providerUp(run.provider))) return { back: false, starting: true }
      const deadline = Date.now() + HISTORY_READ_TIMEOUT_MS
      const result = await withDeadline(
        Promise.resolve().then(() => {
          signal.throwIfAborted()
          return adapter.reattach!(cfg, signal, deadline)
        }),
        HISTORY_READ_TIMEOUT_MS,
        message,
        () => abort.abort(new Error(message)),
      )
      if (result === 'replayed' && isActive(this.requireRun(run.id).status) && !adapter.hold?.(run.id).live) return { back: false }
      // A speed or effort picked while the session was being taken back reaches it, as after a start or resume.
      if (result !== 'none') await this.syncLaunch(run.id, cfg)
      return { back: result !== 'none' }
    } catch (err) {
      console.warn(`[orbit] could not reattach run ${run.id}: ${errorMessage(err)}`)
      return { back: false, why: errorMessage(err) }
    } finally {
      this.reattaching.delete(run.id)
      this.opts.onDeliveryIdle?.(run.id)
    }
  }

  /**
   * Whether the provider is connected within HISTORY_READ_TIMEOUT_MS (one with no connection always is); a start that
   * failed rejects. Its start has no time limit (it can wait many seconds behind an endpoint-security agent), but launch
   * holds every IPC call until runs are settled, so it waits only that long: a provider still starting then is noted, at
   * once false for every later check, and its held runs are taken back as soon as it answers.
   */
  private async providerUp(provider: Provider): Promise<boolean> {
    this.recoveryStop.signal.throwIfAborted()
    if (this.starting.has(provider)) return false
    const adapter = this.adapters[provider]
    if (await connectedWithin(adapter, HISTORY_READ_TIMEOUT_MS)) return true
    if (!this.starting.has(provider)) {
      this.starting.add(provider)
      const answered = () => {
        this.starting.delete(provider)
        for (const [id, held] of this.away) {
          if (!held.starting || getRun(this.db, id)?.provider !== provider) continue
          // After a check already under way, which may have found it still starting.
          const again = () => void this.retake(id)
          if (held.check) held.check.then(again, again)
          else again()
        }
      }
      adapter.connected!().then(answered, answered)
    }
    return false
  }

  /** Why a run not taken back still runs out of this Orbit's reach (the adapter's unreachable), or null. Bounded. */
  private async stillRunning(run: Run, why?: string): Promise<string | null> {
    const adapter = this.adapters[run.provider]
    if (!adapter.unreachable || !run.nativeRef || isObserved(run)) return null
    try {
      return await withDeadline(Promise.resolve().then(() => adapter.unreachable!(run.id, why)), HISTORY_READ_TIMEOUT_MS, 'checking for a process out of reach timed out')
    } catch (err) {
      console.warn(`[orbit] could not check whether run ${run.id} still runs: ${errorMessage(err)}`)
      return null
    }
  }

  /** A quit is under way: from now on a start, send or continue is refused with QUITTING. */
  closeForQuit(): void {
    this.quitting = true
    this.awaitingFirstOutput.clear()
    this.earlyReplies.clear()
    this.recoveryStop.abort(new Error(QUITTING))
    if (this.awayTimer) clearInterval(this.awayTimer)
    this.awayTimer = null
    if (this.unreadTimer) clearInterval(this.unreadTimer)
    this.unreadTimer = null
    if (this.terminalConfirm) clearTimeout(this.terminalConfirm)
    this.terminalConfirm = null
  }

  private assertOpen(): void {
    if (this.quitting) throw new Error(QUITTING)
  }

  private assertSendOpen(signal: AbortSignal): void {
    this.assertOpen()
    if (signal.aborted) throw new StopUnderWayError()
  }

  /**
   * What became of the run's last turn, per its provider record. A run with no session id has no record. A read
   * that fails or times out is interrupted, and only a definitive read (a record, or definitely none) is a check.
   */
  private async reconcileOne(run: Run): Promise<RestartCheck> {
    let history: ProviderHistory | null = null
    if (run.nativeRef) {
      try {
        // A provider still starting (providerUp, shared with the reattach) leaves it unreadable now, read next launch.
        if (!(await this.providerUp(run.provider))) throw new Error(providerStartingMessage(SOURCE_LABEL[run.provider]))
        history = await this.readHistory(run.provider, run.nativeRef)
      } catch (err) {
        if (!this.quitting) console.warn(`[orbit] history read failed for run ${run.id}: ${errorMessage(err)}`)
        return { outcome: { kind: 'interrupted' }, record: 'unreadable', stored: lastUserTurn(this.db, run.id) }
      }
    }
    const stored = lastUserTurn(this.db, run.id)
    return { outcome: reconcileRun(stored, history), record: history ? 'found' : 'missing', stored }
  }

  /** Applies one reconcile outcome; returns the turn to announce (a recovered turn announces as completed). */
  private settleAfterRestart(run: Run, { outcome, record, stored }: RestartCheck): TurnEnd | null {
    // An unreadable record leaves the run unchecked, so the next launch within the window reads it again.
    if (record !== 'unreadable') markRecoveryChecked(this.db, run.id)
    // The log notes a record that is missing or unreadable, once per change; a run with no note had it found.
    if (record !== (lastRecoveryRecord(this.db, run.id) ?? 'found')) appendEvent(this.db, run.id, { type: 'recovery.record', record })
    if (outcome.kind === 'recovered') {
      // Read from the record at launch, not seen live: replayed, as observe.ts marks the answers it imports.
      appendEvent(this.db, run.id, { type: 'message', role: 'assistant', text: outcome.assistantFinal, final: true, recovered: true, replayed: true })
      this.transition(run, 'idle', { error: null, hasOutput: true, allowTerminal: true })
      // The turn those requests belonged to is over, and the CLI that held them is gone: they can never be answered.
      expirePending(this.db, run.id)
      // A recovered Gemini transcript has text but no stop reason to confirm success.
      finishManagedTurn(this.db, run.id, 'completed', this.opts.onManagedTurn,
        run.provider === 'codex' ? outcome : { unconfirmed: run.provider === 'gemini' })
      return { runId: run.id, uptoSeq: lastEventSeq(this.db, run.id), completed: true }
    }
    if (outcome.kind === 'delivery_uncertain') {
      // The run's first message is sent again as a fresh start; a later one needs the session holding the turns
      // before it, so with no record it cannot be sent again at all.
      const resend = stored.requiresFreshInputs || (!stored.isFirst && record === 'missing') ? 'none' : stored.isFirst ? 'fresh' : undefined
      // An uncertain delivery is of the stored last user message, so there is one.
      this.recordUncertain(run.id, outcome.text, { resend, messageSeq: stored.lastUserSeq! })
    }
    // A temporary read failure can be recovered on a later launch. Keep the dispatched prompt eligible until then.
    if (outcome.kind === 'interrupted' && outcome.failed)
      finishManagedTurn(this.db, run.id, 'failed', this.opts.onManagedTurn, {
        ...(run.provider === 'codex' && outcome),
        message: 'The provider recorded a failed turn while Orbit was closed.',
      })
    else finishManagedTurn(this.db, run.id, 'interrupted', this.opts.onManagedTurn, {}, record === 'unreadable')
    // A run an earlier launch already interrupted keeps its status and error; its turn end was announced then.
    return this.transition(run, 'interrupted', { error: CLOSED_WHILE_ACTIVE }, false)
  }

  /**
   * Orbit's own hold on the run's session. Held while a process of Orbit's has it. Otherwise releasedAt is when Orbit's
   * last process for it ended this launch (for a child reattached at launch, when it ended under its keeper), else when
   * Orbit last quit (a child no keeper kept ended then), else 0 when no quit was recorded (a first launch, or after a
   * crash): then only the run's last event bounds what reads as written elsewhere.
   * An adapter that cannot tell gives UNKNOWN_HOLD (held), so a session it drives never reads as continued elsewhere.
   */
  orbitHold(runId: string): OrbitHold {
    const run = getRun(this.db, runId)
    const hold = run ? this.adapters[run.provider].hold?.(runId) : undefined
    if (!hold) return UNKNOWN_HOLD
    return { held: hold.live, releasedAt: hold.goneAt ?? this.lastQuitAt }
  }

  /** Another process holds the run's session now: Orbit's idle process for it is stopped once its own jobs end. */
  releaseWhenIdle(runId: string): void {
    const run = getRun(this.db, runId)
    if (run) this.adapters[run.provider].releaseWhenIdle?.(runId)
  }

  /**
   * Whether Orbit drives provider session `nativeRef`: a run of it has a turn running, or its adapter holdsLive one that
   * has not ended (a stopped run's requests open no pending, so the outside approval box still shows them).
   */
  drivesSession(provider: Provider, nativeRef: string): boolean {
    const adapter = this.adapters[provider]
    if (drivenNow(this.db, provider, nativeRef)) return true
    return runIdsOfSession(this.db, provider, nativeRef).some((id) => adapter.holdsLive?.(id) && !isTerminal(getRun(this.db, id)!.status))
  }

  /** Keep subscriptions from the terminal's initial join through relay registration, and across resume/send. */
  codexLaunchPending(runId: string, caller?: AbortSignal): boolean {
    return this.sharedTerminalStarts > 0 || this.reattaching.has(runId) || this.outbox.sending(runId, caller)
  }

  /**
   * Whether the run's agent runs under Orbit now: a process of its adapter's runs it (ProviderAdapter.runsAgent), idle
   * or mid-turn, Orbit's terminal holds its session (the TUI there is the run's agent), or the launch holds it as still
   * running out of this Orbit's reach until it can take it back (away). Orbit's session tools answer only such a run:
   * its relay is a child of that process, so a run that ended has no caller of its own left.
   */
  agentLive(runId: string): boolean {
    return this.terminalHeld.has(runId) || this.away.has(runId) || Object.values(this.adapters).some((a) => a.runsAgent?.(runId) === true)
  }

  /** Whether Orbit's terminal holds the run's session (openTerminal): nothing of Orbit's is sent there until it ends. */
  terminalHolds(runId: string): boolean {
    return this.terminalHeld.has(runId)
  }

  /**
   * Why the run's extra folders cannot change now, as far as the runs know, else null. 'sending': a message is on its way
   * to its session (a send, Send again, a voice hold or a start, each from its send signal until the provider has it or
   * it ends), so it goes with the list it was checked with. 'reconnecting': Orbit is taking its session back after a
   * restart (reattach), with the list read as that began. Checked again by the folder setter after its own reads, with
   * no wait between that check and the save, so no change lands while either is under way.
   */
  folderChangeBusy(runId: string): 'sending' | 'reconnecting' | null {
    if (this.outbox.sending(runId)) return 'sending'
    return this.reattaching.has(runId) ? 'reconnecting' : null
  }

  /**
   * How many turns a quit would stop in Orbit's terminals: a TUI holding its run's session (terminalHeld) ends with
   * Orbit. One whose session Orbit reads (observed: filed, as Orbit files Claude's at markContinuedElsewhere) counts
   * while its record shows a turn in progress (the run's status follows it; its process is the TUI, live while it holds
   * the session, so no staleness applies), or while a prompt it took is not in its record yet (terminalSubmitted). Any
   * other held one (a session Orbit does not read, so it cannot see its turns) counts always. A TUI sharing the session
   * (Codex's) is never held: its turns run in Orbit's app-server, past a quit.
   */
  terminalTurnCount(): number {
    let n = 0
    for (const runId of this.terminalHeld) {
      const run = getRun(this.db, runId)
      if (run && (!isObserved(run) || isActive(run.status) || this.terminalSubmits.has(runId))) n++
    }
    return n
  }

  /** Whether the TUI holding the run's session took a prompt whose turn its record does not show yet (terminalSubmitted). */
  terminalTurnPending(runId: string): boolean {
    return this.terminalSubmits.has(runId)
  }

  /**
   * The TUI holding the run's session took a prompt (Enter): the turn it starts may not be in its record yet (Claude
   * writes it once its prompt hooks ran, which can take seconds here). The run counts at a quit until a read finds that
   * turn (confirmTerminalTurns).
   */
  terminalSubmitted(runId: string): void {
    if (!this.terminalHeld.has(runId) || this.quitting) return
    this.terminalSubmits.set(runId, { at: Date.now(), reads: 0 })
    // Read soon for it, unless a read runs now: that one schedules the next as it ends.
    if (this.terminalReading) return
    if (this.terminalConfirm) clearTimeout(this.terminalConfirm)
    this.terminalConfirm = null
    this.confirmTerminalSoon()
  }

  /** Schedules the next read for the waiting prompts: TERMINAL_CONFIRM_MS, doubling with each read, at most TERMINAL_RECHECK_MAX_MS. */
  private confirmTerminalSoon(): void {
    if (this.terminalConfirm || this.terminalReading || this.terminalSubmits.size === 0 || this.quitting) return
    const reads = Math.min(...[...this.terminalSubmits.values()].map((p) => p.reads))
    this.terminalConfirm = setTimeout(
      () => {
        this.terminalConfirm = null
        this.terminalReading = true
        void this.confirmTerminalTurns().finally(() => {
          this.terminalReading = false
          this.confirmTerminalSoon()
        })
      },
      Math.min(TERMINAL_CONFIRM_MS * 2 ** reads, TERMINAL_RECHECK_MAX_MS),
    )
    this.terminalConfirm.unref?.()
  }

  /**
   * Reads the record of each run with a waiting prompt and applies it (the turn it started reads running). A prompt is
   * done waiting once the record's last turn began at or after it, to its precision (a line the turn before wrote late
   * is no sign of it). An Enter that started no turn (an empty line, a local command such as /status) never shows: a
   * record read and still without one TERMINAL_PROMPT_WAIT_MS after it, well past any prompt hook's delay, lets it go.
   * Until then, or while reads fail, the run still counts, never taken for idle, and is read again
   * (confirmTerminalSoon). A quit waiting for idle then looks again (heldChanged).
   */
  private async confirmTerminalTurns(): Promise<void> {
    await Promise.all(
      [...this.terminalSubmits].map(async ([runId, prompt]) => {
        prompt.reads++
        try {
          const run = getRun(this.db, runId)
          // Ended, or a session Orbit does not read (counted whatever it does): nothing to wait for.
          if (!run?.nativeRef || !this.terminalHeld.has(runId) || !isObserved(run)) return void this.terminalSubmits.delete(runId)
          const history = await this.readHistory(run.provider, run.nativeRef)
          if (this.quitting || !this.terminalHeld.has(runId)) return
          if (transaction(this.db, () => applyRecord(this.db, runId, history))) {
            this.broadcast(runId)
            this.notify('onThreadChanged', run)
          }
          const since = history?.precision === 's' ? Math.floor(prompt.at / 1000) * 1000 : prompt.at
          const began = history?.turns.at(-1)?.startedAt
          const shown = began != null && Date.parse(began) >= since
          const noTurn = Date.now() - prompt.at >= (this.opts.terminalPromptWaitMs ?? TERMINAL_PROMPT_WAIT_MS)
          // A newer prompt (one taken during the read) waits for a read of its own.
          if ((shown || noTurn) && this.terminalSubmits.get(runId) === prompt) this.terminalSubmits.delete(runId)
        } catch (err) {
          console.warn(`[orbit] reading run ${runId}'s record after a terminal prompt failed: ${errorMessage(err)}`)
        } finally {
          this.opts.heldChanged?.(runId)
        }
      }),
    )
  }

  /**
   * What Orbit's terminal runs to open the provider's own TUI on the run's session. A provider whose TUI shares the
   * session (Codex) joins it as it is, unless the Codex app holds the thread (its own server would write it too). For one
   * where only one process may write at a time (Claude, Gemini), the terminal takes the session: refused while Orbit runs
   * a turn there, has a message waiting or on its way, or is taking it over, or while another process may be writing it
   * (continueBlock); then held (Orbit sends nothing there, terminalHolds) and Orbit's own process steps aside. A run
   * Orbit files as a session (Claude's) reads as continued in a terminal from now (markContinuedElsewhere), so its
   * status follows the TUI's turns; the thread view reads the session's record either way. The terminal gives it back
   * with releaseTerminal. Once `signal` aborts (Chad cancelled the start), it rejects with the signal's reason and lets
   * the session go as a refusal does: at once while it reads or launches, once Orbit's process has the session back while
   * it steps aside. A Codex thread joined before the cancel stays joined, as a reply would leave it.
   */
  async openTerminal(runId: string, signal?: AbortSignal): Promise<TerminalLaunch> {
    signal?.throwIfAborted()
    this.assertOpen()
    const run = this.requireRun(runId)
    await this.assertExtraFolders(run)
    const adapter = this.adapters[run.provider]
    if (!isCliProvider(run.provider)) throw new Error(TERMINAL_NOT_LOCAL)
    if (!adapter.terminalLaunch) throw new Error(`${AGENT_TERMINAL_TITLE[run.provider]} has no terminal Orbit can open on a session`)
    if (!run.nativeRef) throw new Error(TERMINAL_NOT_STARTED)
    if (adapter.terminalShares && this.appHolds(run.nativeRef)) throw new Error(TERMINAL_CODEX_APP)
    // A filed session whose record never named its model runs on the provider's default, as a takeover does.
    const model = run.model === UNKNOWN_MODEL ? DEFAULT_MODEL[run.provider].model : run.model
    const cfg = { ...this.configFor(run), model, nativeRef: run.nativeRef }
    if (adapter.terminalShares) {
      // Orbit joins the thread first (a run it drives), so it hears the TUI's turns and approvals as they come.
      // Only the wait is cancelled, never the resume: a send in the meantime joins the same one.
      this.sharedTerminalStarts++
      try {
        if (!isObserved(run)) await unlessAborted(adapter.resume(cfg, undefined, () => this.checkResumeFolder(cfg)), signal)
        return await this.terminalLaunch(adapter, cfg, signal)
      } finally {
        this.sharedTerminalStarts--
      }
    }
    if (this.terminalHeld.has(runId)) throw new Error(TERMINAL_ALREADY_HOLDS)
    // Held from the first check, so a send or a second open meanwhile is refused; dropped again on any refusal.
    this.terminalHeld.add(runId)
    let launch: TerminalLaunch
    try {
      if (isObserved(run)) {
        // Judged on the record as it is now, read afresh as a takeover reads it: the watcher's last read may predate a
        // turn another client just started.
        let history: ProviderHistory | null
        try {
          history = await this.readHistory(run.provider, run.nativeRef, signal)
        } catch (err) {
          if (signal?.aborted) throw signal.reason
          throw new Error(`Orbit could not read this session's record: ${errorMessage(err)}`)
        }
        const block = transaction(this.db, () => {
          applyRecord(this.db, runId, history)
          return continueBlock(this.requireRun(runId), Date.now())
        })
        if (block) throw new Error(block.message)
      }
      // A turn, a Stop, a message waiting, a send on its way or a takeover under way would each write the session beside
      // the TUI.
      const now = this.requireRun(runId)
      if (
        (!isObserved(now) && isActive(now.status)) ||
        this.outbox.stopping(runId) ||
        this.outbox.list(runId).length > 0 ||
        this.outbox.sending(runId) ||
        this.takingOver.has(runId)
      ) {
        throw new Error(TERMINAL_BUSY)
      }
      // Awaited whole even once cancelled: the adapter gives the session back before the hold is dropped below, so a send or
      // a new terminal never meets it half way.
      await adapter.stepAside?.(runId, signal)
      signal?.throwIfAborted()
      // Built from the run as just read (a model its record names now), not as it was before the read.
      const model = now.model === UNKNOWN_MODEL ? DEFAULT_MODEL[now.provider].model : now.model
      launch = await this.terminalLaunch(adapter, { ...this.configFor(now), model, nativeRef: run.nativeRef }, signal)
    } catch (err) {
      this.terminalHeld.delete(runId)
      throw err
    }
    if (markContinuedElsewhere(this.db, runId, Date.now(), 'terminal')) this.broadcast(runId)
    this.notify('onThreadChanged', run)
    return launch
  }

  /**
   * Orbit's terminal let go of the run's session (its TUI exited, or never started). Orbit drives it again at once,
   * through the same takeover a reply makes, with what the TUI wrote read in first, but without its quiet wait
   * (continueBlock): the TUI was the only writer and has ended.
   */
  async releaseTerminal(runId: string): Promise<void> {
    const run = getRun(this.db, runId)
    if (run?.nativeRef) this.adapters[run.provider].terminalEnded?.(run.nativeRef)
    this.terminalSubmits.delete(runId)
    if (!this.terminalHeld.delete(runId)) return
    // A quit ends every terminal: the session stays as the TUI left it, read again at the next launch.
    if (this.quitting || !run) return
    try {
      if (isObserved(run)) await this.takeOver(run, { quietWait: false })
    } catch (err) {
      console.warn(`[orbit] taking run ${runId} back after its terminal ended failed: ${errorMessage(err)}`)
    }
    const now = getRun(this.db, runId)
    if (now) this.notify('onThreadChanged', now)
  }

  /**
   * The adapter's TUI launch, its wait ended at once by `signal` (Codex's waits on its app-server with no limit). One that
   * comes back after the cancel is ended there and then, with what it set up (`end`, terminalEnded): no terminal runs it.
   */
  private async terminalLaunch(adapter: ProviderAdapter, cfg: RunConfig & { nativeRef: string }, signal: AbortSignal | undefined): Promise<TerminalLaunch> {
    const launching = adapter.terminalLaunch!(cfg)
    try {
      const launch = await unlessAborted(launching, signal)
      this.checkResumeFolder(cfg)
      return launch
    } catch (err) {
      if (signal?.aborted) {
        launching.then(
          (launch) => {
            launch.end?.()
            adapter.terminalEnded?.(cfg.nativeRef)
          },
          () => {},
        )
      }
      throw err
    }
  }

  /**
   * The provider's own record of a session, read only and bounded like a restart check. Sends nothing.
   */
  readHistory(provider: Provider, nativeRef: string, signal?: AbortSignal, through?: string | number): Promise<ProviderHistory | null> {
    const stop = signal ? AbortSignal.any([signal, this.recoveryStop.signal]) : this.recoveryStop.signal
    return readHistoryCapped(this.adapters[provider], nativeRef, stop, through)
  }

  /**
   * Starts a run (a session from the board's composer or a thread view): `opts.folder` is required, absolute and
   * existing, checked before anything is written (unless its provider runs nowhere on this Mac, so has none: the dot).
   * The message's text is the run's instruction; its images (already saved, acceptMessage) go with the first message.
   * A failed start is recorded on the run. A confirmed pre-dispatch refusal also rejects so the composer keeps its draft.
   */
  async startRun(provider: Provider, message: UserMessage, opts: StartOptions = {}): Promise<Run> {
    this.assertOpen()
    this.checkMessage(provider, message)
    const instruction = message.text
    if (PROVIDER_TRAITS[provider].local) {
      if (!opts.folder) throw new Error('A session needs a folder to work in')
      if (!isAbsolute(opts.folder)) throw new Error(`The folder must be an absolute path: ${opts.folder}`)
      assertFolder(opts.folder)
    }
    if (provider === 'copilot') {
      if (opts.extraFolders?.length) throw new Error('Copilot sessions use one folder')
      if (opts.forkFrom) throw new Error('Copilot CLI does not support forks in Orbit')
    }
    if (opts.forkFrom && opts.forkFrom.provider !== provider) throw new Error('A session forks only into its own provider')
    if (opts.extraFolders?.length && !PROVIDER_TRAITS[provider].local) throw new Error(FOLDERS_NOT_LOCAL)
    const extraFolders = opts.extraFolders?.length ? await validateExtraFolders(opts.folder ?? null, opts.extraFolders) : []
    // A quit begun while the folders were read refuses the start, as one begun before: nothing is written.
    this.assertOpen()
    const defaults = DEFAULT_MODEL[provider]
    const model = opts.model ?? defaults.model
    if (opts.fast && !supportsFast(model, provider)) throw new Error(`Fast mode is not available on ${model}`)
    assertEffort(model, opts.effort, provider)
    // A model its provider cannot start now (OpenRouter's with no key) is refused before the run is written.
    await this.adapters[provider].checkModel?.(model)
    this.assertOpen()
    if (opts.dotDestination && !sameDotDestination(this.dotDestination(), opts.dotDestination)) throw new Error(DOT_CONNECTION_CHANGED)
    const guard = opts.beforeFirstWrite
    guard?.()
    const firstMessage = withRequestId(provider, { ...message, text: opts.firstMessage ?? instruction }, guard)
    const run = transaction(this.db, () => {
      const created = createRun(this.db, {
        instruction,
        untitled: attachmentsTitle(message.images),
        provider,
        model,
        effort: opts.effort === undefined ? defaultEffort(model, provider) : opts.effort,
        fast: opts.fast === true,
        permissionProfile: provider === 'copilot' ? 'auto' : opts.permissionProfile ?? 'auto',
        folder: opts.folder ?? '',
        extraFolders,
        parentRef: opts.parentRef ?? null,
      })
      opts.onCreated?.(created)
      return created
    })
    // The first user message is what the agent receives: the instruction, or the prepared first message, with the
    // message's images.
    const seq = appendEvent(this.db, run.id, {
      type: 'message',
      role: 'user',
      text: firstMessage.text,
      final: true,
      ...withImages(message.images),
      ...(guard?.requiresFreshInputs && { requiresFreshInputs: true }),
      ...(opts.forkFrom ? { forkedFrom: opts.forkFrom.nativeRef } : {}),
      ...withCommand(message),
      ...composerRequestField(message),
      ...requestIdField(firstMessage),
    })
    this.expectFirstOutput(run.id, seq)
    this.broadcast(run.id)
    this.notify('onRunStarted', run)
    // The adapter emits run.started while start() is pending, so native_ref is stored before start resolves; the
    // explicit write in launch covers adapters that do not.
    const cfg = { ...this.configFor(run), ...(opts.forkFrom ? { forkFrom: opts.forkFrom.nativeRef } : {}),
      ...(opts.dotDestination && { dotDestination: opts.dotDestination }) }
    const workerGuard = workerStartGuard(this.db, run, this.opts, opts.workerSignal)
    const beforeWrite = guard ? () => {
      workerGuard?.()
      guard(true)
      guard.onDispatch?.(run.id, seq)
    } : workerGuard
    const beforeCreate = guard && (() => {
      guard()
      guard.onNativeCreate?.()
    })
    await this.launch(run, cfg, firstMessage, seq, beforeWrite, beforeCreate, guard)
    return getRun(this.db, run.id)!
  }

  /**
   * Starts the run's session with its first message (recorded already, as event `seq`), as startRun and startFresh do. A first message
   * that calls a command is on its way like a direct one (sendEntry): what is sent while the run starts waits behind
   * it, and goes once the run is idle (a failed start, or one a Stop came to, drops it).
   */
  private async launch(run: Run, cfg: RunConfig, message: UserMessage, seq: number, beforeWrite?: () => void, beforeCreate?: () => void, delivery?: DeliveryGuard): Promise<void> {
    let relink = false
    let prior: string | null = null
    const entry = message.command ? this.outbox.push(run.id, message, { stored: false }) : undefined
    const handle = this.outbox.sendSignal(run.id, entry)
    let ended: TurnEnd | null = null
    let creating = true
    const signal = delivery?.startSignal ? AbortSignal.any([handle.signal, delivery.startSignal]) : handle.signal
    try {
      const guard = await this.enterFolder(run, 'launch', signal, () => {
        beforeCreate?.()
        // Codex preparation can finish after Stop and even after Send again has bound a new session.
        if (!creating || signal.aborted) throw new StoppedBeforeSendError()
      })
      const wire = providerCopy(run, message)
      const outgoing = cfg.sessionTools ? delegationMessage(this.db, run, wire, seq, this.opts) : wire
      const start = (prompt: UserMessage) => {
        const setup = isAcpProvider(run.provider) && delivery?.startSignal
        const request = guard || beforeWrite
          ? { ...prompt, beforeWrite, beforeCreate: guard, ...(setup && { startSignal: setup }) }
          : prompt
        return this.adapters[run.provider].start(cfg, request, signal)
      }
      const { nativeRef } = await (cfg.sessionTools ? this.capabilityUpdates.deliver(this.db, run, outgoing, 'launch', start) : start(outgoing))
      await this.syncLaunch(run.id, cfg)
      prior = this.requireRun(run.id).nativeRef
      relink = prior !== nativeRef
      if (setNativeRef(this.db, run.id, nativeRef)) this.notify('onCardMoved', run)
      const now = this.requireRun(run.id)
      if (now.status === 'starting') this.transition(now, 'running')
    } catch (err) {
      ended = this.startFailed(run.id, message.text, seq, err, !!delivery?.requiresFreshInputs || !!delivery?.startSignal?.aborted)
      if (beforeWrite || err instanceof MessageNotDispatchedError) {
        if (entry) {
          this.outbox.remove(run.id, entry)
          this.opts.heldChanged?.(run.id)
        }
        if (relink) this.broadcast(run.id, true, { prior })
        else this.broadcast(run.id, false)
        this.announce(ended)
        throw markRecorded(err)
      }
    } finally {
      creating = false
      handle.done()
    }
    if (relink) this.broadcast(run.id, true, { prior })
    else this.broadcast(run.id, false)
    this.announce(ended)
    if (!entry) return
    this.outbox.remove(run.id, entry)
    this.opts.heldChanged?.(run.id)
    if (handle.stopped) this.dropWaiting(run.id)
    else this.releaseIfIdle(run.id)
  }

  /**
   * A run's start (startRun, startFresh) did not go: the run fails, except when a Stop kept its first message (`text`,
   * as recorded, event `seq`) from the session. Then nothing reached it, and the log says so with an uncertain delivery that Send
   * again starts fresh; the Stop settles the run, or, when none is under way, the run is interrupted here.
   */
  private startFailed(runId: string, text: string, seq: number, err: unknown, requiresFreshInputs: boolean): TurnEnd | null {
    if (requiresFreshInputs) this.recordUncertain(runId, text, { resend: 'none', messageSeq: seq })
    else if (err instanceof SignInBeforeStartError && !this.requireRun(runId).nativeRef) {
      this.recordUncertain(runId, text, { resend: 'fresh', messageSeq: seq })
    } else if (err instanceof MessageNotDispatchedError) {
      this.recordUncertain(runId, text, { resend: this.requireRun(runId).nativeRef ? undefined : 'none', messageSeq: seq })
    }
    if (!(err instanceof StoppedBeforeSendError)) return this.fail(this.requireRun(runId), err)
    if (!requiresFreshInputs) this.recordUncertain(runId, text, { resend: 'fresh', messageSeq: seq })
    const now = this.requireRun(runId)
    return !this.outbox.stopping(runId) && isActive(now.status) ? this.transition(now, 'interrupted') : null
  }

  /** Throws when `provider` cannot run the command `message` calls as given (ProviderAdapter.checkMessage). */
  checkMessage(provider: Provider, message: UserMessage): void {
    this.adapters[provider].checkMessage?.(message)
  }

  dotDestination(): DotDestination | null {
    return this.adapters.dot.dotDestination?.() ?? null
  }

  /**
   * Sends a message to an existing run, its images already saved (acceptMessage): text and images are recorded on the
   * user message, so Send again after a restart sends the same images. Recorded refusals include a writer hold (the
   * caller can use the owning app's queue), a Stop, and preparation failures that kept the prompt from dispatch.
   */
  async continueRun(runId: string, message: OutgoingMessage, beforeDelivery?: DeliveryGuard): Promise<void> {
    this.assertOpen()
    // Nothing goes into a run while its Stop is under way: it would reach the child Stop is about to end, or wait behind
    // a command only to be dropped once the Stop resolves.
    this.outbox.assertOpen(runId)
    // Refused before anything else happens, what waits included.
    const target = this.requireRun(runId)
    this.checkMessage(target.provider, message)
    const { command } = message
    // Bind an intended steer before the first asynchronous check. A command or a held message belongs
    // to a future turn and must not inherit this boundary.
    const steerSince = isAcpProvider(target.provider) && !command && !beforeDelivery && isActive(target.status)
      && !isObserved(target) && !this.unread.has(runId) ? lastEventSeq(this.db, runId) : undefined
    // Refused now, visibly, even when it would only queue behind a turn or command (released, it is checked again). On
    // its way from here, so a Stop begun during the check, even one done by its end, refuses it; checked in send order,
    // and the run read again after, so what follows starts from the run as it is then.
    const handle = this.outbox.sendSignal(runId)
    let run: Run
    try {
      // What waited for it on its unread record goes by the restart rule first, read or not: his message ends the turn
      // the record knows. Count this send while it waits for detection and the read, too.
      if (this.unread.has(runId)) {
        await this.opts.providersKnown?.catch(() => {})
        this.assertSendOpen(handle.signal)
        await this.reread(runId)
        this.assertSendOpen(handle.signal)
        this.resumeOne(runId)
      }
      await this.folderChecks(runId, () => this.assertExtraFolders(this.requireRun(runId)))
      this.assertSendOpen(handle.signal)
      run = this.requireRun(runId)
      if (beforeDelivery) {
        if (command || isActive(run.status) || this.outbox.list(runId).length) throw new Error('A delegated correction cannot be queued. Wait for the worker to finish.')
        beforeDelivery()
      }
    } catch (err) {
      handle.done()
      throw err
    }
    // An observed run's turns are not Orbit's to wait on (its takeover refuses mid-turn as for any message), and what
    // waited for it cannot go there now.
    if (isObserved(run)) {
      this.dropWaiting(runId)
      return this.send(runId, message, handle, { checked: true, beforeDelivery })
    }
    const separate = command || (isActive(run.status) && queueDelegatedReply(this.db, run))
    if (!separate && this.outbox.list(runId).length === 0) return this.send(runId, message, handle, { checked: true, beforeDelivery, steerSince })
    handle.done()
    // A command never steers into a running turn: it waits for the turn to end. Once anything waits (or is on its way),
    // everything sent after it, text too, waits behind it in the order typed.
    if (this.outbox.list(runId).length > 0 || (separate && isActive(run.status))) {
      this.queueMessage(runId, message)
      this.opts.heldChanged?.(runId)
      this.notify('onThreadChanged', run)
      return
    }
    // On its way like a released one, so a message sent before the run reads running waits behind it. Refused, those
    // behind it are dropped (after a Stop, once that resolves).
    try {
      await this.sendEntry(runId, this.queueMessage(runId, message), false)
    } catch (err) {
      this.dropWaiting(runId)
      throw err
    }
  }

  private queueMessage(runId: string, message: OutgoingMessage) {
    if (this.retrying.get(runId)?.message !== message) return this.outbox.push(runId, message)
    return transaction(this.db, () => {
      this.transferRetry(runId, message)
      return this.outbox.push(runId, message)
    })
  }

  private transferRetry(runId: string, message: UserMessage) {
    const claim = this.retrying.get(runId)
    if (claim?.message === message) {
      appendEvent(this.db, runId, { type: 'delivery.resolved', savedMessageSeq: claim.savedMessageSeq })
    }
  }

  /**
   * Whether another app holds the Codex thread: Orbit's last send to it was refused for that (WriterHeldError) within
   * APP_HELD_MS, and none has landed since. The `/` menu offers no commands there.
   */
  appHolds(nativeRef: string): boolean {
    const at = this.appHeld.get(nativeRef)
    if (at === undefined) return false
    if (Date.now() - at < APP_HELD_MS) return true
    this.appHeld.delete(nativeRef)
    return false
  }

  /** The sparse ownership state a board read needs, including expired app holds. */
  boardHolders(): { terminals: Set<string>; codex: Set<string> } {
    const codex = new Set<string>()
    for (const ref of this.appHeld.keys()) if (this.appHolds(ref)) codex.add(ref)
    return { terminals: new Set(this.terminalHeld), codex }
  }

  /** Only a composer reply waiting for this turn to end should release its side-session waits. */
  hasQueuedComposerReply(runId: string): boolean {
    return this.outbox.list(runId).some(({ state, message }) => state === 'waiting' && !!message.composerRequest)
  }

  /**
   * What waits for the run, as its thread view shows it, in order: the message on its way (until the run records it),
   * then those waiting behind a command, each its own entry.
   */
  heldFor(runId: string): HeldReply[] {
    return this.outbox.list(runId).filter(unrecorded).map(shownReply)
  }

  /**
   * How many messages wait behind a command, or are on their way (the quit guard counts them: kept across a quit, they
   * would go only once Orbit is back). Only a count: it writes nothing and tells no one, so the quit guard, which asks
   * for it when told (heldChanged), is never called back from inside it. What waits for a run that is gone or continued
   * elsewhere (observed) is not counted: it can no longer go through Orbit, and the event that made it so drops it
   * (continuedElsewhere).
   */
  heldCount(): number {
    const waiting = (runId: string): Run | null => {
      const run = getRun(this.db, runId)
      return run && !isObserved(run) ? run : null
    }
    // One on its way counts until the session has it. Once its run records it, it is the run's turn, which the quit
    // guard counts already for a provider whose runs end with Orbit; one whose runs outlive Orbit (reattach) has none of
    // its turns counted, so its message still preparing (its skills, the roots lock) counts here.
    let n = 0
    // What waits on a record that cannot be read goes only once it reads (unread): a quit keeps it, and no turn ending
    // here moves it on.
    for (const runId of this.outbox.keys()) {
      const run = this.unread.has(runId) ? null : waiting(runId)
      if (run) n += this.outbox.list(runId).filter((e) => unrecorded(e) || this.adapters[run.provider].reattach).length
    }
    return n
  }

  /** Keep a connector restart from cutting off work between turns, including cancellation of a scheduled loop. */
  get hasPendingOperations(): boolean {
    return this.outbox.hasPendingOperations
  }

  /**
   * The run's session was continued in another app (the watcher read it so): it is observed from now, and what waits
   * behind a command for it can no longer go through Orbit, so it is dropped as not sent.
   */
  continuedElsewhere(runId: string): void {
    this.awaitingFirstOutput.delete(runId)
    this.dropWaiting(runId)
  }

  /**
   * Sends an outbox entry as its own turn: on its way (`sending`) until it settles, so what is sent meanwhile waits
   * behind it, and shown waiting until the run records it. `released`: it went from waiting, and nobody awaits it, so
   * refused before the run recorded it (a Stop, or any failure) it stays first, and drops in order with the rest; once
   * recorded, the run says itself it was not sent. A direct one (continueRun) rejects, and its caller drops the rest.
   * Once it settled, an idle run sends the next, unless a Stop came to it: then what waits drops (dropWaiting).
   */
  private async sendEntry(runId: string, entry: OutboxEntry, released: boolean): Promise<void> {
    const handle = this.outbox.sendSignal(runId, entry)
    let failed: { err: unknown } | null = null
    try {
      await this.send(runId, entry.message, handle, { checked: !released, entry })
    } catch (err) {
      failed = { err }
    }
    if (released && failed && unrecorded(entry)) this.outbox.update(entry, { error: null })
    else this.outbox.remove(runId, entry)
    this.opts.heldChanged?.(runId)
    if (failed && !released) throw failed.err
    // Kept by a quit, not refused: it waits, stored, for the next launch.
    if (failed && this.quitting && unrecorded(entry)) return
    // Refused by a Stop that then failed, before the run recorded it: it waits again, first, and goes as ever.
    if (failed?.err instanceof StopUnderWayError && !handle.stopped) return this.releaseIfIdle(runId)
    if (failed && !(failed.err instanceof StopUnderWayError || failed.err instanceof StoppedBeforeSendError)) {
      console.warn(`[orbit] a message waiting behind a command for run ${runId} was not sent: ${errorMessage(failed.err)}`)
    }
    if (failed?.err instanceof ExtraFoldersRefusal) {
      // Its thread says why it was not sent, as the refusal of a message typed now does.
      this.dropWaiting(runId)
      return this.noteOnRun(runId, failed.err.message)
    }
    if (failed || handle.stopped) return this.dropWaiting(runId)
    this.releaseIfIdle(runId)
  }

  /**
   * continueRun's send, once it is not held: records the message and resumes the session to deliver it. `handle`, the
   * send's (sendEntry's for an outbox entry, else its own), aborts when a Stop begins: before the message is recorded
   * that refuses it (StopUnderWayError), after it StoppedBeforeSendError. `entry`'s row goes as the run records it.
   * `checked`: continueRun checked the run's extra folders just now (a direct send), so deliver does not again.
   */
  private async send(runId: string, message: OutgoingMessage, handle: SendHandle, options: SendOptions): Promise<void> {
    // A Stop begun after this send began, even one already done, keeps it from the session.
    try {
      await this.deliver(runId, message, handle.signal, options)
    } finally {
      handle.done()
    }
  }

  private async deliver(runId: string, message: OutgoingMessage, signal: AbortSignal, options: SendOptions): Promise<void> {
    const { checked, entry, beforeDelivery } = options
    let { steerSince } = options
    // The TUI in Orbit's terminal is the session's one writer while it runs.
    if (this.terminalHeld.has(runId)) throw new Error(TERMINAL_HOLDS)
    // Model and effort picks made before this send reach the session first (settled either way: a refused pick fails
    // no send).
    await this.outbox.settled(runId)
    let run = this.requireRun(runId)
    // Before anything is taken over or recorded: a saved extra folder that is gone or no longer passes refuses the send.
    if (!checked) await this.assertExtraFolders(run)
    const takenOver = isObserved(run) ? await this.takeOver(run) : null
    if (takenOver) run = takenOver.run
    const adapter = this.adapters[run.provider]
    // A takeover that fails before the adapter is touched wrote nothing to the session: it goes back to being observed.
    const undoTakeover = () => {
      if (!takenOver) return
      transaction(this.db, () => {
        unmarkDriven(this.db, runId)
        setRunModel(this.db, runId, takenOver.model)
        setRunEffort(this.db, runId, takenOver.run.effort)
        setRunFast(this.db, runId, takenOver.run.fast, takenOver.run.fastKnown)
      })
    }
    let unsent: UserEvent[] | null
    try {
      this.assertResumable(run)
      await this.takeBack(run, true)
      // A quit that began while the check ran refuses the send, as one before it would have; so does a Stop. One released
      // from behind a command is the Stop's to drop with the rest, in order, once it resolves (sendEntry).
      this.assertSendOpen(signal)
      beforeDelivery?.()
      if (message.dotDestination && !sameDotDestination(this.dotDestination(), message.dotDestination)) throw new Error(DOT_CONNECTION_CHANGED)
      // Taking the run back can replay a turn end. Read it again before checking for a never-created conversation.
      run = this.requireRun(runId)
      if (isAcpProvider(run.provider) && isActive(run.status)) steerSince ??= lastEventSeq(this.db, runId)
      unsent = await this.neverStarted(run)
      // A null result resumes the existing session, so it needs the same quit and Stop checks as a fresh start.
      this.assertSendOpen(signal)
      if (unsent) {
        if (beforeDelivery?.existingSessionOnly) throw new Error('This session never started.')
        // A command must lead its message, so it cannot carry the text that never arrived.
        if (message.command && unsent.some((m) => !m.command)) throw new Error(NEVER_STARTED_COMMAND)
        beforeDelivery?.()
      }
    } catch (err) {
      undoTakeover()
      this.broadcast(runId)
      throw err
    }
    if (unsent) {
      return this.startFresh(run, withUnsent(unsent, message), unsent[0]?.forkedFrom, entry, beforeDelivery && (() => beforeDelivery(true)))
    }
    const steer = isActive(run.status)
    if (steer && beforeDelivery) throw new Error('The worker started another turn. Wait for it to finish.')
    const posted = withRequestId(run.provider, message, beforeDelivery)
    // Sent while a turn runs, it is steered or queued into that turn rather than starting one (the card's step stays).
    // An entry's row goes in the same commit: a crash never leaves it both recorded and waiting to go again.
    const recordedSeq = transaction(this.db, () => {
      if (!entry) this.transferRetry(runId, message)
      const seq = appendEvent(this.db, runId, {
        type: 'message',
        role: 'user',
        text: message.text,
        final: true,
        ...withImages(message.images),
        ...(beforeDelivery?.requiresFreshInputs && { requiresFreshInputs: true }),
        ...(steer ? { steer: true as const } : {}),
        ...withCommand(message),
        ...composerRequestField(message),
        ...requestIdField(posted),
      })
      if (entry) this.outbox.recorded(entry)
      return seq
    })
    // The turn can fail before recording this message, during resume, or in the adapter's own preparation.
    // Never reopen the failed run just to refuse the steer. Leave the saved reply with the failed turn.
    const assertSteerCurrent = () => {
      if (steerSince !== undefined && stmt(this.db, `SELECT 1 FROM events
        WHERE run_id = ? AND type = 'run.failed' AND seq > ? LIMIT 1`).get(runId, steerSince)) {
        throw new MessageNotDispatchedError(`${run.provider === 'copilot' ? 'Copilot' : 'Gemini'} could not send this message because the preceding turn failed during preparation.`)
      }
    }
    if (!steer) this.expectFirstOutput(runId, recordedSeq)
    let remote: RemoteSend | null = null
    let touched = false
    let dispatched = false
    try {
      // Begun inside the try, so a failure from here on (even reopening the run) settles it.
      remote = PROVIDER_TRAITS[run.provider].local ? null : this.remoteSendBegins(run, recordedSeq)
      // Continuing reopens a failed or interrupted run.
      assertSteerCurrent()
      this.transition(run, 'running', { error: null, allowTerminal: true })
      this.broadcast(runId)
      const beforeResume = await this.enterFolder(run, 'resume', signal, beforeDelivery?.beforeResume)
      touched = true
      // A session taken back from another process: a child of Orbit's still holding it never saw what was written
      // there, so it is stopped and the resume reads the session afresh (a takeover waits for its jobs to end).
      if (takenOver && adapter.hold?.(runId).live) await adapter.stop(runId)
      // Always resume first: resume() is idempotent (adapters no-op on a live session), and after a relaunch or a
      // dead child an idle run has no live session in the adapter even though the database says idle.
      if (run.nativeRef) {
        const cfg = { ...this.configFor(run), nativeRef: run.nativeRef, ...(message.dotDestination && { dotDestination: message.dotDestination }) }
        const resumeSignal = beforeDelivery?.resumeSignal ? AbortSignal.any([signal, beforeDelivery.resumeSignal]) : signal
        await adapter.resume(cfg, resumeSignal, beforeResume)
        await this.syncLaunch(run.id, cfg)
      }
      // A Stop begun while the session was resumed (under way or done by now): the message must not reach the session.
      assertNotStopped(signal)
      beforeDelivery?.()
      const tools = isCliProvider(run.provider) && (this.opts.sessionTools?.() ?? true)
      const send = (prompt: UserMessage) => {
        assertSteerCurrent()
        const prepare = () => delegationMessage(this.db, run, prompt, recordedSeq, this.opts)
        if (steer && run.provider === 'codex' && tools) return adapter.send(runId, prompt, signal, prepare)
        const outgoing = !steer && tools ? prepare() : prompt
        const beforeWrite = () => {
          beforeDelivery?.(true)
          beforeDelivery?.onDispatch?.(runId, recordedSeq)
          dispatched = true
        }
        // An ACP steer may join a live turn. Observe the dispatch without installing the idle-only guard.
        if (steer && isAcpProvider(run.provider)) return adapter.send(runId, { ...outgoing, onSteerDispatch: beforeWrite }, signal)
        const guarded = beforeDelivery || isAcpProvider(run.provider) ? { ...outgoing, beforeWrite, beforeCreate: beforeResume }
          : run.provider === 'claude' ? { ...outgoing, beforeCreate: beforeResume } : outgoing
        return adapter.send(runId, message.dotDestination ? { ...guarded, dotDestination: message.dotDestination } : guarded, signal)
      }
      const wire = providerCopy(run, posted)
      await (tools ? this.capabilityUpdates.deliver(this.db, run, wire, 'send', send) : send(wire))
      if (run.nativeRef) this.appHeld.delete(run.nativeRef)
      remote?.settle()
    } catch (err) {
      if (this.awaitingFirstOutput.get(runId) === recordedSeq) this.awaitingFirstOutput.delete(runId)
      if (beforeDelivery && !dispatched && !signal.aborted && !(err instanceof WriterHeldError)) {
        transaction(this.db, () => {
          restoreRun(this.db, runId, run, { unmovedSince: recordedSeq })
          this.recordUncertain(runId, message.text, { messageSeq: recordedSeq, resend: 'none' })
          // A withdrawn approval proves this turn was withheld. Keep its unsent marker without asking for a resend decision.
          if (err instanceof DeliveryCancelledError) appendEvent(this.db, runId, { type: 'delivery.resolved' })
        })
        undoTakeover()
        this.broadcast(runId)
        throw markRecorded(err)
      }
      // Every refusal from here comes after the run recorded the message: the log says it was not sent, Send again can
      // send it, and its files stay with that record (isRecorded).
      try {
        const withheld = isAcpProvider(run.provider) && !beforeDelivery && !dispatched &&
          !(err instanceof StoppedBeforeSendError || err instanceof MessageNotDispatchedError)
        this.sendRefused(withheld ? new MessageNotDispatchedError(errorMessage(err), { cause: err }) : err,
          { run, message, recordedSeq, remote, entry, undoTakeover }, beforeDelivery)
      } catch (refused) {
        throw markRecorded(refused)
      }
      if (!touched) undoTakeover()
      const ended = this.fail(this.requireRun(runId), err)
      this.broadcast(runId)
      this.announce(ended)
      // Once resume was attempted the session may live on (a Codex thread/resume persists; a timed-out turn may still
      // run): the run stays driven, so the watcher never observes beside it. A Claude child is stopped, best effort,
      // after the failure is recorded so a stop's own events never replace the error. A Codex thread keeps its
      // mapping: a turn that started despite a timed-out turn/start still records its output into this run.
      if (touched && takenOver && run.provider === 'claude') await adapter.stop(runId).catch(() => {})
      if (beforeDelivery) throw markRecorded(err)
    }
  }

  /**
   * A recorded send (deliver's message, event `recordedSeq`) that failed: throws the refusal its caller hears when the
   * failure is one, having settled the run for it; returns when the failure is the run's to record (deliver fails it).
   */
  private sendRefused(
    err: unknown,
    { run, message, recordedSeq, remote, entry, undoTakeover }: {
      run: Run
      message: OutgoingMessage
      recordedSeq: number
      remote: RemoteSend | null
      entry: OutboxEntry | undefined
      undoTakeover: () => void
    },
    guard?: DeliveryGuard,
  ): void {
    const unsent = { messageSeq: recordedSeq, ...(guard?.requiresFreshInputs ? { resend: 'none' as const } : {}) }
    // Refused for a Stop (here, or by the adapter while it prepared the session): nothing reached the session, and the
    // Stop settles the run's state itself. The log says the message was not sent (StoppedBeforeSendError).
    if (err instanceof StoppedBeforeSendError) {
      remote?.settle()
      this.recordUncertain(run.id, message.text, unsent)
      this.broadcast(run.id)
      throw err
    }
    if (err instanceof MessageNotDispatchedError && !remote) {
      const save = run.provider === 'gemini' && !guard && err.message !== QUITTING && unsent.resend !== 'none'
      transaction(this.db, () => {
        restoreRun(this.db, run.id, run, { unmovedSince: recordedSeq })
        this.recordUncertain(run.id, message.text, { ...unsent, ...(save && { savedForRetry: true as const }) })
      })
      this.broadcast(run.id)
      if (save) {
        throw new GeminiReplySavedError(err)
      }
      throw err
    }
    // Another process holds the session (the Codex app has the thread open), so the resume was refused and nothing
    // reached it: the run goes back to how it was, observed again if it was taken over, and the caller says why.
    if (err instanceof WriterHeldError) {
      if (run.provider === 'codex' && run.nativeRef) this.appHeld.set(run.nativeRef, Date.now())
      // Recorded above, it goes no further: a command (or a message released from behind one) would reach the model
      // as text through the app's queue, so the log says it was not sent, ahead of anything dropped behind it. Any
      // other goes on to the app's queue, or its sender marks it (messageSeq).
      if (entry || message.command) this.recordUncertain(run.id, message.text, unsent)
      else err.messageSeq = recordedSeq
      undoTakeover()
      restoreRun(this.db, run.id, run)
      this.broadcast(run.id)
      throw err
    }
    // A provider that runs nowhere on this Mac (the dot) keeps its conversation where it runs: a send that did not go
    // ends nothing there. Once no other send to it is on its way, the run goes back to how it was before the first of
    // them unless something the dot did since moved it (its confirmations and turns still reach it); the log says the
    // message was not sent, and the caller says why (NotSentError).
    if (remote) {
      const before = remote.settle()
      transaction(this.db, () => {
        if (before) restoreRun(this.db, run.id, before.was, { unmovedSince: before.fromSeq })
        this.recordUncertain(run.id, message.text, message.dotDestination && err instanceof MessageNotDispatchedError
          ? { ...unsent, resend: 'none' } : unsent)
      })
      this.broadcast(run.id)
      throw new NotSentError(errorMessage(err), { cause: err })
    }
  }

  /**
   * Makes a filed outside session Orbit's to drive, before the first continue resumes it. The record is read fresh
   * (read only) and applied, and the takeover is refused unless its last turn completed and nothing was written in
   * the last 2 minutes and no background job it started still runs (continueBlock), so Orbit never writes beside the
   * official app or terminal mid-turn (`quietWait` false skips that check: Orbit's own terminal, the only writer, just
   * ended). Then the
   * run is marked driven (an 'external.driven' event records the model; the provider's default when the outside
   * model is unknown). One takeover at a time per run: a second concurrent call is refused. Resolves to the run as
   * driven and the model it had before, so a continue that fails before resuming can undo the takeover.
   */
  private async takeOver(run: Run, { quietWait = true }: { quietWait?: boolean } = {}): Promise<{ run: Run; model: string }> {
    if (this.takingOver.has(run.id)) throw new Error('Orbit is already taking this session over')
    this.takingOver.add(run.id)
    try {
      let history: ProviderHistory | null
      try {
        history = await this.readHistory(run.provider, run.nativeRef!)
      } catch (err) {
        throw new Error(`Orbit could not read this session's record: ${errorMessage(err)}`)
      }
      const outcome = transaction(this.db, () => {
        applyRecord(this.db, run.id, history)
        const fresh = this.requireRun(run.id)
        const block = quietWait ? continueBlock(fresh, Date.now()) : null
        if (block) return { block, model: fresh.model }
        // Without the wait, the writer is known gone (Orbit's terminal ended): a turn its record leaves open never ends.
        if (!quietWait && isActive(fresh.status)) setRunStatus(this.db, fresh.id, 'idle')
        const defaultModel = fresh.model === UNKNOWN_MODEL
        const model = defaultModel ? DEFAULT_MODEL[fresh.provider].model : fresh.model
        if (!markDriven(this.db, fresh.id, Date.now())) throw new Error('Orbit is already taking this session over')
        if (defaultModel) setRunModel(this.db, fresh.id, model)
        appendEvent(this.db, fresh.id, { type: 'external.driven', model, defaultModel })
        return { block: null, model: fresh.model }
      })
      this.broadcast(run.id)
      if (outcome.block) throw new Error(outcome.block.message)
      return { run: this.requireRun(run.id), model: outcome.model }
    } finally {
      this.takingOver.delete(run.id)
    }
  }

  /**
   * Chad's choice on the run's open uncertain delivery: 'resend' sends its message again once (the one it names, which a
   * later message that went does not replace), whole as stored (text, images and command) and posted with the
   * id it first went with (so a dot post that did land is not posted twice), resuming the session, or starting the run
   * fresh when no session holds it; 'dismiss' only records the choice. `deliverySeq`, the delivery event the choice was
   * made on: when another is open now, nothing happens. A saved retry stays on disk until the outbox or a new
   * prompt owns it. Concurrent calls see its in-memory claim and are a no-op ({ ok: false }).
   */
  async resolveDelivery(runId: string, action: 'resend' | 'dismiss', deliverySeq?: number): Promise<{ ok: boolean }> {
    // The delivery the choice was made on, while it is still open.
    const chosen = () => {
      if (this.retrying.has(runId)) return null
      const open = openDeliveryMessage(this.db, runId)
      return open === null || (deliverySeq !== undefined && open.seq !== deliverySeq) ? null : open
    }
    if (action === 'resend') {
      this.assertOpen()
      this.outbox.assertOpen(runId)
      // Nothing open to send (stale, or sent already): a no-op before any check, so it never meets a refusal.
      const open = chosen()
      if (open === null) return { ok: false }
      const run = this.requireRun(runId)
      if (open.event.resend === 'none') throw new Error(START_NEW_RUN)
      if (open.event.resend !== 'fresh') this.assertResumable(run)
    }
    // A resend is on its way from here to its end, as continueRun's send: a Stop begun during the check, even one done
    // by its end, refuses it, and the run's folders cannot change until it is sent (folderChangeBusy).
    const handle = action === 'resend' ? this.outbox.sendSignal(runId) : null
    try {
      if (handle) {
        // A resend goes only with the run's extra folders all still there (assertExtraFolders), checked before the
        // delivery is claimed, so a refused one stays open to be sent again once the folders are fixed.
        await this.assertExtraFolders(this.requireRun(runId))
        this.assertOpen()
        if (handle.signal.aborted) throw new StopUnderWayError()
      }
      // Read after the check; claimed below in one transaction, the open delivery read again there.
      const run = this.requireRun(runId)
      // Claim synchronously: the read, the checks and the append share one transaction and no await sits between them.
      // A send that cannot start throws before the append, leaving the delivery open so it can still be dismissed.
      const open = transaction(this.db, () => {
        const open = chosen()
        if (open === null) return null
        const { resend } = open.event
        if (action === 'resend' && resend === 'none') throw new Error(START_NEW_RUN)
        if (action === 'resend' && resend !== 'fresh') this.assertResumable(run)
        const savedMessageSeq = open.event.savedForRetry ? open.event.messageSeq : undefined
        const resolvedSeq = action === 'resend' && savedMessageSeq !== undefined ? undefined
          : appendEvent(this.db, runId, { type: 'delivery.resolved', savedMessageSeq })
        // The message it is about goes again (a delivery is always of a recorded message).
        return { resend, sent: open.message!, event: open.event, seq: open.seq, savedMessageSeq, resolvedSeq }
      })
      if (open === null) return { ok: false }
      const message: UserMessage = { text: open.sent.text, images: open.sent.images ?? [], ...withCommand(open.sent),
        ...composerRequestField(open.sent), ...requestIdField(open.sent) }
      if (action === 'dismiss') this.broadcast(run.id)
      else {
        if (open.savedMessageSeq !== undefined) this.retrying.set(runId, { message, savedMessageSeq: open.savedMessageSeq })
        try {
          if (open.resend === 'fresh') await this.startFresh(run, message, open.sent.forkedFrom)
          else await this.continueRun(runId, message)
        } catch (err) {
          // A Gemini draft can already have handed recovery to this card. If the retry was refused before
          // recording a new prompt, reopen the original delivery unless a newer prompt or choice superseded it.
          if (run.provider === 'gemini' && !isRecorded(err)) {
            const reopened = transaction(this.db, () => {
              if (open.resolvedSeq !== undefined && deliveryBoundary(this.db, runId).latest > open.resolvedSeq) return false
              if (open.event.savedForRetry && stmt(this.db, 'SELECT 1 FROM saved_replies WHERE run_id = ? AND seq = ?').get(runId, open.seq)) {
                this.transferRetry(runId, message)
              }
              appendEvent(this.db, runId, open.event)
              return true
            })
            if (reopened) this.broadcast(runId)
          }
          throw err
        } finally {
          if (open.savedMessageSeq !== undefined) this.retrying.delete(runId)
        }
      }
      return { ok: true }
    } finally {
      handle?.done()
    }
  }

  /**
   * Starts an existing run anew with `message` as its first message: a new provider session (a new Claude session id,
   * a new Codex thread) whose id replaces the run's. For a send no provider session ever received. A fork's first
   * message (`forkedFrom`, the session it forked) forks that session again, never a blank thread. `entry`, the outbox
   * entry the message came from, if any.
   */
  private async startFresh(
    run: Run,
    message: UserMessage,
    forkedFrom: string | undefined,
    entry?: OutboxEntry,
    beforeWrite?: () => void,
  ): Promise<void> {
    const posted = withRequestId(run.provider, message)
    // An outbox entry's row goes in the same commit as the message, as deliver records one.
    const seq = transaction(this.db, () => {
      const seq = appendEvent(this.db, run.id, {
        type: 'message',
        role: 'user',
        text: message.text,
        final: true,
        ...withImages(message.images),
        ...(forkedFrom ? { forkedFrom } : {}),
        ...(beforeWrite ? { automaticCorrection: true as const } : {}),
        ...withCommand(message),
        ...composerRequestField(message),
        ...requestIdField(posted),
      })
      if (entry) this.outbox.recorded(entry)
      return seq
    })
    this.expectFirstOutput(run.id, seq)
    this.transition(run, 'starting', { error: null, allowTerminal: true })
    this.broadcast(run.id)
    const { nativeRef: _old, ...base } = this.configFor(run)
    await this.launch(run, forkedFrom ? { ...base, forkFrom: forkedFrom } : base, posted, seq, beforeWrite)
  }

  /** Refuses a send to `runId` while Orbit closes or the run's Stop is under way. */
  private assertSendable(runId: string): void {
    this.assertOpen()
    this.outbox.assertOpen(runId)
  }

  /**
   * Holds a run's session in Orbit's own provider process for live voice, sending nothing: resumes it (a no-op when it
   * is live there already). Rejects with WriterHeldError when another app holds it, and with ProcessAwayError when
   * another Orbit holds its process.
   */
  async holdForVoice(runId: string, nativeRef: string): Promise<void> {
    this.assertOpen()
    // Not while the run's Stop is under way, nor across one that begins while the session resumes.
    this.outbox.assertOpen(runId)
    const handle = this.outbox.sendSignal(runId)
    try {
      // Its session is resumed with the run's extra folders: one gone, or no longer passing, refuses voice as a send.
      await this.assertExtraFolders(this.requireRun(runId))
      this.assertOpen()
      assertNotStopped(handle.signal)
      const run = this.requireRun(runId)
      const cfg = { ...this.configFor(run), nativeRef }
      await this.adapters[run.provider].resume(cfg, handle.signal, () => this.checkResumeFolder(cfg))
      // A model, speed or effort picked while it resumed reaches it inside the hold.
      await this.syncLaunch(run.id, cfg)
      // A Stop that began meanwhile: refused, whether or not the adapter's resume read the signal.
      assertNotStopped(handle.signal)
    } catch (err) {
      // Another Orbit holds the run's process: nothing was sent, and the run is checked again until taken back.
      if (err instanceof ProcessAwayError) this.markAway(runId, { message: err.message, starting: false })
      throw err
    } finally {
      handle.done()
    }
  }

  /**
   * What never reached the session of a failed run of Orbit's whose provider never created it (ProviderAdapter.hasRecord:
   * a Claude `--resume` of it fails with "No conversation found"): the message its last start carried and every user
   * message after it, oldest first. Null for any other run: one with a turn that completed had its session (a record
   * missing now was cleaned up since), and one that completed or a Stop interrupted has it or an uncertain delivery.
   * Null too when the check fails (logged). The send-time twin of settleAfterRestart's fresh resend of a first message.
   */
  private async neverStarted(run: Run): Promise<UserEvent[] | null> {
    const adapter = this.adapters[run.provider]
    if (!adapter.hasRecord || !run.nativeRef || run.status !== 'failed' || isObserved(run)) return null
    if (hasCompletedTurn(this.db, run.id)) return null
    try {
      if (await adapter.hasRecord(run.nativeRef)) return null
    } catch (err) {
      console.warn(`[orbit] could not tell whether run ${run.id}'s session exists; resuming it: ${errorMessage(err)}`)
      return null
    }
    const current = this.requireRun(run.id)
    if (current.status !== 'failed' || current.nativeRef !== run.nativeRef || hasCompletedTurn(this.db, run.id)) return null
    return retryUserMessages(this.db, run.id)
  }

  private assertResumable(run: Run): void {
    if (isTerminal(run.status) && !run.nativeRef) throw new Error(`Run ${run.id} has no native session to resume`)
  }

  /** Delivers an answer to the CLI exactly once. A repeat, or a request that can no longer be answered, is a no-op. */
  async answer(pendingId: string, answer: RequestAnswer, guard?: { generation: string; current(): boolean }): Promise<AnswerResult> {
    const pending = getPending(this.db, pendingId)
    if (!pending) return { ok: false, reason: 'not_found' }
    if (pending.state === 'expired') return { ok: false, reason: 'expired' }
    await this.takeBack(this.requireRun(pending.runId))
    if (guard && !guard.current()) return { ok: false, reason: 'expired' }
    // Claim first: a second or concurrent call sees a non-open row and is a no-op.
    if (!answerPending(this.db, pendingId)) {
      return { ok: false, reason: getPending(this.db, pendingId)?.state === 'expired' ? 'expired' : 'already_answered' }
    }
    const run = this.requireRun(pending.runId)
    // An outside session's requests are answered in the app that holds them, never by Orbit.
    if (isObserved(run)) {
      expirePendingById(this.db, pendingId)
      this.broadcast(run.id)
      return { ok: false, reason: 'expired' }
    }
    try {
      const adapter = this.adapters[run.provider]
      if (guard) await adapter.answer(run.id, pending.providerRequestId, answer, guard.generation)
      else await adapter.answer(run.id, pending.providerRequestId, answer)
    } catch (err) {
      // A replacement request may already have reopened this row while the keeper replied.
      if (getPending(this.db, pendingId)?.state === 'open') return { ok: false, reason: 'expired' }
      if (guard && err instanceof RequestChangedError) {
        reopenPending(this.db, pendingId)
        this.broadcast(run.id)
        return { ok: false, reason: 'expired' }
      }
      // The provider closed the request itself: it can never be answered, so offering it again would only fail.
      if (err instanceof RequestGoneError) {
        expirePendingById(this.db, pendingId)
        this.broadcast(run.id)
        return { ok: false, reason: 'expired' }
      }
      reopenPending(this.db, pendingId)
      this.broadcast(run.id)
      throw err
    }
    this.broadcast(run.id)
    return { ok: true }
  }

  /**
   * Chad's Stop. One per run at a time: a second Stop while one is under way waits for it (a Claude run with a loop
   * waits for the turn that cancels it), and no message is sent to the run meanwhile (continueRun refuses).
   */
  interrupt(runId: string): Promise<void> {
    return this.requestStop(runId)
  }

  currentStopTurn(runId: string, nativeRef: string): string | undefined {
    const run = getRun(this.db, runId)
    if (!run || run.nativeRef !== nativeRef) return
    const adapter = this.adapters[run.provider]
    if (adapter.interruptCurrentTurn) return adapter.currentStopTurn?.(runId, nativeRef)
  }

  async interruptCurrentTurn(runId: string, turnId: string, current: () => boolean): Promise<boolean> {
    if (this.outbox.stopOf(runId) || !current()) return false
    try {
      await this.requestStop(runId, { turnId, current })
      return true
    } catch (err) {
      if (err instanceof StaleStopError) return false
      throw err
    }
  }

  private requestStop(runId: string, guard?: StopGuard): Promise<void> {
    const under = this.outbox.stopOf(runId)
    if (under) return under
    // The TUI in Orbit's terminal is the session's writer: a Stop's cancel child would write beside it. Stop it there.
    if (this.terminalHeld.has(runId)) return Promise.reject(new Error(TERMINAL_HOLDS))
    // The gate closes before anything else runs, aborting every send on its way to the run (Outbox.closeGate). stopRun
    // opens it once its interrupt settles; this covers a Stop that ends before it gets that far.
    const stop: Promise<void> = Promise.resolve()
      .then(() => this.stopRun(runId, stop, guard))
      .then(
        () => this.outbox.openGate(runId, stop),
        (err: unknown) => {
          // A Stop that failed before it reached the adapter (an outside session's, say) stands for nothing it caught.
          this.outbox.openGate(runId, stop, true)
          this.releaseIfIdle(runId)
          throw err
        },
      )
    this.outbox.closeGate(runId, stop)
    return stop
  }

  private async stopRun(runId: string, stop: Promise<void>, guard?: StopGuard): Promise<void> {
    const run = this.requireRun(runId)
    if (guard && !guard.current()) throw new StaleStopError()
    // A loop its record shows scheduled is Stop's to cancel whatever became of the run (it fires on in its process, and a
    // resumed session restores it), and so is what an earlier Stop could not confirm stopped (Run.stopUnfinished: a loop
    // or a goal still there). Otherwise there is nothing to interrupt on a run that already ended, and failed or
    // completed is never overwritten.
    const now = Date.now()
    const looping = runLooping(run, now)
    const owed = stopOwed(run, now)
    if ((run.status === 'failed' || run.status === 'completed') && !owed) return
    // Orbit holds no process for an outside session; only the app or terminal running it can stop it.
    if (isObserved(run)) throw new Error(`This session runs outside Orbit. Stop it in ${OUTSIDE_PLACE[run.outside.startedIn]}`)
    // Stop stops what waits behind a command too: one on its way was refused as the gate closed, and they are all
    // dropped (as uncertain deliveries, in order) once the interrupt resolves. A Stop that fails lets them go on.
    const failed = (err: unknown): unknown => {
      this.outbox.openGate(runId, stop, true)
      this.releaseIfIdle(runId)
      return err
    }
    try {
      await this.takeBack(run)
    } catch (err) {
      throw failed(err)
    }
    if (guard) return this.stopCurrentTurn(runId, stop, guard)
    // Stopping shows while the adapter works: a Claude run with a loop waits for the turn that cancels it.
    setRunStopping(this.db, runId, true)
    this.broadcast(runId)
    this.notify('onThreadChanged', run)
    // A loop on record, or what an earlier Stop left, is the adapter's to end whether or not a process of Orbit's holds
    // the session now.
    const loopCfg = owed && run.nativeRef ? { ...this.configFor(run), nativeRef: run.nativeRef } : undefined
    let outcome: StopOutcome | undefined
    let turnEnd: TurnEnd | null = null
    try {
      outcome = stopOutcome(await this.adapters[run.provider].interrupt(runId, loopCfg))
      this.outbox.openGate(runId, stop)
    } catch (err) {
      throw failed(err)
    } finally {
      // What the adapter's processes wrote for this Stop (a child that cancels a loop, a tick firing there) was Orbit's:
      // in the same step as the Stop ends, so no read of the record judges those writes in between (applyOwnRecord).
      turnEnd = this.endStop(runId, loopCfg !== undefined, looping, outcome)
      this.broadcast(runId)
      this.notify('onThreadChanged', run)
    }
    this.announce(turnEnd)
    this.dropWaiting(runId)
  }

  private async stopCurrentTurn(runId: string, stop: Promise<void>, guard: StopGuard): Promise<void> {
    const run = this.requireRun(runId)
    const adapter = this.adapters[run.provider]
    const live = () => !!run.nativeRef && guard.current() &&
      adapter.currentStopTurn?.(runId, run.nativeRef) === guard.turnId
    if (!run.nativeRef || !live() || !adapter.interruptCurrentTurn) throw new StaleStopError()
    const lastStart = () => stmt(this.db, `SELECT max(seq) AS seq FROM events WHERE run_id = ? AND type = 'turn.started'
      AND json_extract(payload, '$.historical') IS NULL`).get(runId)?.seq
    let marked = false
    let succeeded = false
    let start: ReturnType<typeof lastStart>
    try {
      const stopping = adapter.interruptCurrentTurn(runId, run.nativeRef, guard.turnId, () => {
        if (!live()) throw new StaleStopError()
        start = lastStart()
        setRunStopping(this.db, runId, true)
        marked = true
      })
      if (marked) {
        this.broadcast(runId)
        this.notify('onThreadChanged', run)
      }
      if (!await stopping) throw new StaleStopError()
      succeeded = true
    } finally {
      if (marked) {
        const same = succeeded && lastStart() === start
        if (succeeded) this.outbox.openGate(runId, stop)
        const running = same && this.requireRun(runId).status === 'running'
        this.announce(this.endStop(runId, false, false, running ? {} : undefined))
        this.broadcast(runId)
        this.notify('onThreadChanged', run)
        if (same) this.dropWaiting(runId)
        else if (succeeded) this.releaseIfIdle(runId)
      }
    }
  }

  /**
   * Ends a run's Stop in one step (endStop). One that settled (`outcome`) records what it left, which keeps Stop offered
   * until a Stop confirms it, and interrupts the run: a run that failed or finished while the adapter call was pending
   * keeps that outcome (setRunStatus refuses), and interrupting an idle run ends no turn (its last already ended). A
   * loop Stop acted on moves the run whatever its state. What Stop fell short of is the error (stopError).
   */
  private endStop(runId: string, orbitWrote: boolean, looping: boolean, outcome?: StopOutcome): TurnEnd | null {
    return transaction(this.db, () => {
      if (!outcome) {
        endStop(this.db, runId, { orbitWrote })
        return null
      }
      const now = this.requireRun(runId)
      const error = stopError(stopShortfall(this.db, runId), now.error, outcome, looping || !isTerminal(now.status))
      endStop(this.db, runId, { orbitWrote, ...outcome, error })
      return this.transition(now, 'interrupted', looping ? { allowTerminal: true } : {})
    })
  }

  /**
   * Turns fast mode on or off for a run mid-session: stored, and its next message runs at it (the adapter relaunches a
   * Claude process or sets the next Codex turn's tier). Turning it on is refused on a model without fast mode; a fast
   * run can always turn it off, even once the catalog no longer lists its model with fast mode (speedChangeable). Both
   * are refused while Orbit only observes the session.
   */
  setFast(runId: string, fast: boolean): void {
    const run = this.requireRun(runId)
    if (!speedChangeable(run, fast)) throw new Error(`Fast mode is not available on ${run.model}`)
    if (configuredFast(run) === fast) return
    this.storeSettings(run, { fast, fastKnown: true })
    this.adapters[run.provider].setFast?.(runId, fast)
  }

  /**
   * Sets the effort of a run's next messages mid-session: stored, then told to the adapter (Codex sends it with every
   * turn from the next, Claude relaunches its process once that is safe, Gemini sets the live session's thought_level).
   * Stored first, as setFast, so a session being started or resumed meanwhile reads it (syncLaunch). A CLI that refuses
   * it rejects, and the run goes back to its effort before. Orbit must drive the session on a catalog model that
   * takes the requested effort.
   */
  setEffort(runId: string, effort: string, beforeChange?: () => () => void): Promise<void> {
    // One model or effort change at a time per run (a pick, or the post-start sync), in the order asked
    // (Outbox.inOrder), so a refused one goes back to the settings in force when it began, never to another still on its
    // way. At once when none is under way, so a pick is stored before anything else runs (a start or resume reads it). A
    // send waits for those asked before it, so it runs at the last pick.
    return this.outbox.inOrder(runId, async () => this.changeEffort(runId, effort, beforeChange?.()))
  }

  /**
   * Switches a run's next messages to another model of its provider (switchableModels), mid-session: its model, and the
   * effort and speed that follow it (choiceForModel: a level the new model does not take goes to the model's own
   * default, Fast drops on a model without it), are stored first, as setEffort, so a session being started or resumed
   * meanwhile reads them (syncLaunch); then the adapter hears the model (Claude relaunches its process once that is safe,
   * Codex names it from the next turn, Gemini sets the live session's model), and the speed and effort it changed. The
   * model and its effort are one change: a CLI that refuses either rejects, and the run goes back to the model, effort
   * and speed it had, in the store and in the session, so it never runs a model at a level the model does not take. In
   * order with effort picks (Outbox.inOrder). Refused on a run Orbit does not control (controllable) and on a model
   * outside its provider's.
   */
  setModel(runId: string, model: string, beforeChange?: () => () => void): Promise<void> {
    return this.outbox.inOrder(runId, async () => this.changeModel(runId, model, beforeChange?.()))
  }

  private async changeEffort(runId: string, effort: string, beforeWrite?: () => void): Promise<void> {
    const run = this.requireRun(runId)
    if (!effortChangeable(run)) throw new Error(`Effort is not available on ${run.model}`)
    assertEffort(run.model, effort, run.provider)
    const model = run.provider === 'gemini' ? geminiModelId(run.model) : run.model
    const renamed = model !== run.model
    if (run.effort === effort && !renamed) return
    // Commit the base ID with a newly picked effort in a legacy Max run, so resuming honors the new level.
    this.storeSettings(run, { effort, ...(renamed ? { model } : {}) })
    try {
      await this.adapters[run.provider].setEffort?.(run.id, effort, beforeWrite)
    } catch (err) {
      const current = getRun(this.db, run.id)
      if (current?.effort === effort && current.model === model) {
        this.storeSettings(run, { effort: run.effort, ...(renamed ? { model: run.model } : {}) })
      }
      throw err
    }
  }

  private async changeModel(runId: string, model: string, beforeWrite?: () => void): Promise<void> {
    const run = this.requireRun(runId)
    if (!switchableModels(run).includes(model)) {
      const target = findModel(model, run.provider)
      throw new Error(
        isObserved(run) ? 'Switching model is not available while the session continues outside Orbit'
        : !controllable(run) ? `Switching model is not available on ${run.model}`
        : target && target.route !== modelRoute(run.model, run.provider) ? ROUTE_SWITCH_REFUSED
        : `${model} is not a ${run.provider} model`,
      )
    }
    if (run.model === model) return
    const next = choiceForModel(model, run.fast, run, run.provider)
    this.storeSettings(run, next)
    const adapter = this.adapters[run.provider]
    let modelTold = false
    try {
      await adapter.setModel?.(runId, model, beforeWrite)
      modelTold = true
      if (next.fast !== run.fast) adapter.setFast?.(runId, next.fast)
      if (next.effort !== run.effort) await adapter.setEffort?.(runId, next.effort, beforeWrite)
    } catch (err) {
      if (modelTold) await this.revertSwitch(run, next, next.fast !== run.fast)
      else this.undoSwitch(run, next)
      throw err
    }
  }

  /**
   * A switch from `before` to `next` whose effort the session refused after taking the model: the store goes back
   * (undoSwitch), and when it did, the session hears the model it goes back to, and, when it was told the switch's
   * speed (`speedTold`), the run's speed as stored once the model is back, so a Fast toggle made meanwhile stands. Its
   * effort never left `before`'s. A refusal of the model on the way back is logged.
   */
  private async revertSwitch(before: Run, next: Pick<Run, 'model' | 'effort' | 'fast'>, speedTold: boolean): Promise<void> {
    if (!this.undoSwitch(before, next)) return
    const adapter = this.adapters[before.provider]
    try {
      await adapter.setModel?.(before.id, before.model)
    } catch (err) {
      console.warn(`[orbit] run ${before.id} could not go back to model ${before.model}: ${errorMessage(err)}`)
    }
    const now = getRun(this.db, before.id)
    if (speedTold && now) adapter.setFast?.(before.id, now.fast)
  }

  /**
   * Puts back what a refused model switch to `next` stored (changeModel, syncLaunch): the run's model, effort and speed
   * before it (`run`), each only while it still holds the switch's value, so a change made meanwhile (a Fast toggle,
   * which does not wait in Outbox.inOrder) stays. Returns the run as it then is, or null when its model had moved on
   * already and nothing was put back.
   */
  private undoSwitch(run: Run, next: Pick<Run, 'model' | 'effort' | 'fast'>): Run | null {
    const now = getRun(this.db, run.id)
    if (now?.model !== next.model) return null
    this.storeSettings(run, {
      model: run.model,
      ...(now.effort === next.effort ? { effort: run.effort } : {}),
      ...(now.fast === next.fast ? { fast: run.fast } : {}),
    })
    return getRun(this.db, run.id)
  }

  /** Stores the run's model, effort or speed (those given, together) and tells the board and its thread view. */
  private storeSettings(run: Run, settings: Partial<Pick<Run, 'model' | 'effort' | 'fast' | 'fastKnown'>>): void {
    transaction(this.db, () => {
      if (settings.model !== undefined) setRunModel(this.db, run.id, settings.model)
      if (settings.effort !== undefined) setRunEffort(this.db, run.id, settings.effort)
      if (settings.fast !== undefined) setRunFast(this.db, run.id, settings.fast, settings.fastKnown)
    })
    this.broadcast(run.id)
    this.notify('onThreadChanged', run)
  }

  /**
   * A model, speed or effort Chad changed while the run's session was being started or resumed (setModel, setFast and
   * setEffort found no session to tell) reaches it now: the session was made from the config read before. A model or
   * effort the CLI refuses here does not fail the run, whose turn already runs: the run goes back to the one its
   * session has, so the pickers show what the CLI runs, and the refusal is logged. Extra folders never change meanwhile:
   * the setter refuses while a message is on its way or the session is taken back (folderChangeBusy).
   */
  private async syncLaunch(runId: string, cfg: RunConfig): Promise<void> {
    const run = getRun(this.db, runId)
    if (!run || !isOrbitDriven(run)) return
    const adapter = this.adapters[run.provider]
    const launchedFast = cfg.fast ?? adapter.reportedFast?.(runId)
    if (run.model !== cfg.model) {
      // In order with picks, the model first: the speed and effort it brought apply to it.
      let wanted: Run | undefined
      try {
        await this.outbox.inOrder(runId, async () => {
          wanted = getRun(this.db, runId) ?? undefined
          if (wanted && isOrbitDriven(wanted) && wanted.model !== cfg.model) await adapter.setModel?.(runId, wanted.model)
        })
      } catch (err) {
        // The session stays as launched: the run goes back to the launch's model, effort and speed (undoSwitch), and
        // nothing else is told.
        console.warn(`[orbit] run ${runId} stays on model ${cfg.model}: ${errorMessage(err)}`)
        if (wanted) this.undoSwitch({ ...run, model: cfg.model, effort: cfg.effort ?? null, fast: cfg.fast ?? wanted.fast }, wanted)
        if (cfg.fast === undefined) this.syncFast(runId, cfg.model, launchedFast)
        return
      }
    }
    this.syncFast(runId, cfg.model, launchedFast)
    // In order with picks: read in its turn, since one may have landed since.
    await this.outbox.inOrder(runId, async () => {
      // Null too: a switch to a model whose default effort is none takes the session off the level it launched at.
      const wanted = getRun(this.db, runId)
      if (!wanted || !isOrbitDriven(wanted)) return
      const launched = { ...run, model: cfg.model, effort: cfg.effort ?? null, fast: cfg.fast ?? wanted.fast }
      if (wanted.effort === launched.effort) return
      try {
        await adapter.setEffort?.(runId, wanted.effort)
      } catch (err) {
        console.warn(`[orbit] run ${runId} stays at effort ${cfg.effort ?? 'default'}: ${errorMessage(err)}`)
        // A model switched to meanwhile that does not take the launched effort goes back with it, in the store and the
        // session (changeModel's rule): a run never stays on a model at a level the model does not take.
        if (wanted.model === launched.model || effortAllowed(wanted.model, launched.effort, wanted.provider)) this.storeSettings(run, { effort: launched.effort })
        else await this.revertSwitch(launched, wanted, wanted.fast !== launched.fast)
      }
    })
  }

  /** Learns an inherited speed only while the stored speed is unknown, so a pick during resume takes precedence. */
  private syncFast(runId: string, launchedModel: string, launchedFast: boolean | undefined): void {
    const run = getRun(this.db, runId)
    if (!run || !isOrbitDriven(run)) return
    let wanted = configuredFast(run)
    if (wanted === undefined) {
      if (launchedFast === undefined) return
      // A switch made while resuming can only carry Fast to a model that offers it.
      wanted = launchedFast && (run.model === launchedModel || supportsFast(run.model, run.provider))
      this.storeSettings(run, { fast: wanted, fastKnown: true })
    }
    if (wanted !== launchedFast) this.adapters[run.provider].setFast?.(runId, wanted)
  }

  /** The installed CLI's version for the provider; null when its adapter does not track one or it does not read. */
  cliVersion(provider: Provider): Promise<string | null> {
    return this.adapters[provider].cliVersion?.() ?? Promise.resolve(null)
  }

  async connectorSnapshot(runId: string, provider: Provider, signal?: AbortSignal) {
    if (signal?.aborted || !this.agentLive(runId)) return undefined
    const hints = await this.adapters[provider].connectorSnapshot?.(runId, signal)
    return this.agentLive(runId) ? hints : undefined
  }

  /** Preflight for a side session's selected provider. Chrome's setting can establish a denial, not access. */
  checkSideCapabilities(provider: Provider, capabilities: readonly string[]): string {
    const listed: string[] = []
    const uncertain: string[] = []
    let exposed: readonly string[] | undefined
    for (const name of capabilities) {
      const entry = capabilityById(name)
      if (entry?.owner === 'Orbit tool') {
        exposed ??= this.opts.sessionTools?.() === false ? [] : this.opts.exposedTools?.()
      }
      const state = entry && resolveCapability(entry, { provider, exposed })
      if (state && !state.supported) throw new Error(`${provider} does not support the requested Orbit capability ${name}.`)
      if (state?.exposure === 'absent') throw new Error(`${name} is not available from Orbit in this launch. Check the session tools.`)
      if (name === 'chrome' && this.opts.chrome?.(provider) === false) {
        throw new Error(`This task requires Chrome, which is turned off for ${provider} in Orbit. Check the provider's Chrome setting before starting the task.`)
      }
      if (state?.exposure === 'listed') listed.push(name)
      else uncertain.push(name)
    }
    return (listed.length ? ` Orbit tools listed: ${listed.join(', ')}. Permissions still apply.` : '') +
      (uncertain.length ? ` Orbit could not verify access to the requested capabilities (${uncertain.join(', ')}).` : '')
  }

  async checkSideLaunch(provider: Provider, commands: readonly string[], capabilities: readonly string[]): Promise<string> {
    const requirements = this.checkSideCapabilities(provider, capabilities)
    const adapter = this.adapters[provider]
    if (commands.length && !adapter.checkLaunch) throw new Error('Cannot check required commands for this provider.')
    await adapter.checkLaunch?.(commands)
    return (commands.length ? ` Commands found: ${commands.join(', ')}.` : '') + requirements
  }

  /**
   * Refuses a run whose saved extra folders no longer all hold (the spec: gone, or no longer passing the checks), or do
   * not read (Run.extraFoldersError). A gone one is refused with its own copy, any other failure with the validator's
   * message (validateExtraFolders). Replies delivered into another app's live process (deliveredLive, sessions.ts) are
   * not checked: Orbit's extra folders do not apply to a process it did not launch.
   */
  private async assertExtraFolders(run: Run): Promise<void> {
    if (run.extraFoldersError) throw new ExtraFoldersRefusal(run.extraFoldersError)
    if (run.extraFolders.length === 0) return
    try {
      await validateExtraFolders(run.folder, run.extraFolders)
    } catch (err) {
      throw new ExtraFoldersRefusal(errorMessage(err))
    }
  }

  /** Records `message` as a notice on the run's thread (runNotices), and tells an open view. */
  private noteOnRun(runId: string, message: string): void {
    const run = getRun(this.db, runId)
    if (!run) return
    appendEvent(this.db, runId, { type: 'notice', message })
    this.notify('onThreadChanged', run)
  }

  /**
   * Run `run`'s extra folders changed to `folders` (setRunExtraFolders): its adapter applies them to a live session, and
   * the board and its thread view are told, so the card's and header's count show the list saved.
   */
  extraFoldersChanged(run: Run, folders: string[]): void {
    this.adapters[run.provider].foldersChanged?.(run.id, folders)
    this.broadcast(run.id)
    this.notify('onThreadChanged', run)
  }

  /** A run's config, as it starts, resumes or is reattached. */
  private configFor(run: Run): RunConfig {
    const base: RunConfig = {
      runId: run.id,
      folder: run.folder,
      model: run.model,
      ...(run.effort ? { effort: run.effort } : {}),
      permissionProfile: run.permissionProfile,
      ...(run.nativeRef ? { nativeRef: run.nativeRef } : {}),
      title: runDisplayTitle(run),
    }
    const chrome = this.opts.chrome?.(run.provider)
    const fast = isOrbitDriven(run) ? configuredFast(run) : undefined
    return {
      ...base,
      // Named whenever Orbit has decided them, even as none, so a provider takes away folders a session held before.
      ...(run.extraFoldersSet ? { extraFolders: run.extraFolders } : {}),
      // Name a known speed both ways, so switching to Standard sticks across a resume.
      ...(fast === undefined ? {} : { fast }),
      ...((this.opts.sessionTools?.() ?? true) ? { sessionTools: true as const } : {}),
      ...(chrome === undefined ? {} : { chrome }),
    }
  }


  private requireRun(runId: string): Run {
    const run = getRun(this.db, runId)
    if (!run) throw new Error(`Unknown run ${runId}`)
    return run
  }

  /** Fails the run unless it already ended (it then keeps its outcome). Returns the turn this ended, if any. */
  private fail(run: Run, err: unknown): TurnEnd | null {
    return this.transition(run, 'failed', { error: errorMessage(err) })
  }

  /**
   * Every status move goes through here. Returns the turn it ended for announce, after the writes commit.
   * Provider ends and restart reconciliation settle managed history separately using their own evidence.
   */
  private transition(run: Run, status: RunStatus, opts: StatusOptions = {}, settleManaged = true): TurnEnd | null {
    const moved = transaction(this.db, () => {
      const changed = setRunStatus(this.db, run.id, status, opts)
      // A successful Stop between turns also invalidates a review, even without a TurnEnd.
      if (changed && !isActive(status)) afterCommit(this.db, () => {
        this.awaitingFirstOutput.delete(run.id)
        cancelManagedReview(this.db, run.id)
      })
      if (settleManaged && changed && isActive(run.status) && (status === 'failed' || status === 'interrupted'))
        finishManagedTurn(this.db, run.id, status, this.opts.onManagedTurn, { message: opts.error })
      return changed
    })
    if (!isActive(status)) this.finalSeen.delete(run.id)
    // A turn starting in Orbit: the jobs its record showed between turns are read again once it ends, never shown stale.
    else if (moved && !isActive(run.status)) clearDrivenJobs(this.db, run.id)
    if (!moved || !isActive(run.status) || isActive(status)) return null
    return { runId: run.id, uptoSeq: lastEventSeq(this.db, run.id), completed: status === 'idle' }
  }

  /** After the writes committed: tells the hooks the turn ended, and when it completed, the completion too. */
  private announce(end: TurnEnd | null): void {
    const run = end && getRun(this.db, end.runId)
    if (!end || !run) return
    // The turn held messages waited on: completed, the next goes; stopped or failed, none does. Before the hooks, so a
    // quit waiting for idle counts them as they are now.
    if (end.completed) this.releaseNext(run.id)
    else this.dropWaiting(run.id)
    this.notify('onTurnEnded', run, end.uptoSeq)
    if (end.completed) this.notify('onTurnCompleted', run, end.uptoSeq)
  }

  /**
   * What waits for the run goes on as its turn stands now: the next goes when it is idle (or done), it waits while a turn
   * runs, and it drops when the run failed or was interrupted (as when that turn ended).
   */
  private releaseIfIdle(runId: string): void {
    const run = getRun(this.db, runId)
    if (!run || isActive(run.status)) return
    if (run.status === 'failed' || run.status === 'interrupted') this.dropWaiting(runId)
    else this.releaseNext(runId, run)
  }

  /**
   * Sends the first message waiting for the run as its own turn (sendEntry), unless one is on its way already (it sends
   * the next once it settles with the run idle again) or the run's Stop is under way (which drops what waits once it
   * resolves). What waits for a run that is gone is forgotten, and for one continued elsewhere dropped.
   */
  private releaseNext(runId: string, run = getRun(this.db, runId)): void {
    if (this.outbox.stopping(runId) || this.restored.has(runId) || this.quitting) return
    if (!run || isObserved(run)) return this.dropWaiting(runId)
    const shown = this.opts.providerShown?.(run.provider) ?? true
    // One that cannot go (a file it carries is gone, its provider hidden or missing) is recorded not sent as it reaches the front.
    let next = this.outbox.list(runId)[0]
    while (next?.state === 'waiting' && cannotGo(next.message, shown) !== null) {
      this.dropEntries(run, [next])
      next = this.outbox.list(runId)[0]
    }
    if (next?.state !== 'waiting') return
    void this.sendEntry(runId, next, true).catch((err: unknown) => console.warn(`[orbit] releasing a held message for run ${runId} failed: ${errorMessage(err)}`))
  }

  /**
   * Drops what waits for the run: each is recorded as Chad's message with an uncertain delivery after it, so the run's
   * log shows it was not sent and Send again sends the last. Not while the run's Stop is under way (it drops them once
   * its interrupt resolves), nor while the entry on its way is one a Stop caught (it settles first, then drops the rest,
   * so they drop in order). What waits for a run that is gone is only forgotten.
   */
  private dropWaiting(runId: string): void {
    if (this.outbox.stopping(runId) || this.restored.has(runId) || this.quitting || this.outbox.list(runId)[0]?.send?.stopped) return
    const run = getRun(this.db, runId)
    if (!run) {
      if (this.outbox.forget(runId)) this.opts.heldChanged?.(runId)
      return
    }
    this.dropEntries(run, this.outbox.list(runId).filter((e) => e.state !== 'sending'))
  }

  /** Records each entry as Chad's message the run never sent (dropWaiting), in order, and takes it out of the outbox. */
  private dropEntries(run: Run, entries: readonly OutboxEntry[]): void {
    if (entries.length === 0) return
    transaction(this.db, () => {
      for (const entry of [...entries]) {
        const { message } = entry
        const seq = appendEvent(this.db, run.id, { type: 'message', role: 'user', text: message.text, final: true, ...withImages(message.images), ...withCommand(message) })
        this.recordUncertain(run.id, message.text, { messageSeq: seq })
        this.outbox.remove(run.id, entry)
      }
    })
    this.opts.heldChanged?.(run.id)
    this.notify('onThreadChanged', run)
    this.broadcast(run.id)
  }

  /**
   * What a Stop could not stop ended by other means (stop.settled: a goal paused, cleared or completed): Stop is no
   * longer offered for it, and the error that Stop set goes. A Stop under way settles the run itself.
   */
  private stopSettled(runId: string): void {
    const run = getRun(this.db, runId)
    if (!run?.stopUnfinished || this.outbox.stopping(runId)) return
    endStop(this.db, runId, { unfinished: false, error: stopError(stopShortfall(this.db, runId), run.error, { unfinished: false }, false) })
    this.broadcast(runId)
    this.notify('onThreadChanged', run)
  }

  /**
   * Records that `text` may not have reached the run's session: its log says it was not sent, and Send again can send it.
   * `messageSeq`, the recorded message it is about, which Send again sends (with the id it was first posted with, if any).
   */
  private recordUncertain(runId: string, text: string, delivery: { resend?: 'fresh' | 'none'; messageSeq: number; savedForRetry?: true }): void {
    appendEvent(this.db, runId, { type: 'delivery.uncertain', text, ...delivery })
  }

  private expectFirstOutput(runId: string, seq: number): void {
    afterCommit(this.db, () => {
      this.earlyReplies.delete(runId)
      if (!this.quitting) this.awaitingFirstOutput.set(runId, seq)
    })
  }

  /**
   * A send to a provider that runs nowhere on this Mac (the dot) begins, `run` as it was before it and `seq` its recorded
   * message. Sends that overlap share one record of how the run was before the first of them, so a failure restores that,
   * never the running state an earlier send set. `settle()`, once per send (later calls do nothing), answers that record
   * when it was the last send on its way, else null.
   */
  private remoteSendBegins(run: Run, seq: number): RemoteSend {
    const open = this.remoteSends.get(run.id) ?? { was: run, fromSeq: seq, count: 0 }
    open.count++
    this.remoteSends.set(run.id, open)
    let settled = false
    return {
      settle: () => {
        if (settled) return null
        settled = true
        if (--open.count > 0) return null
        this.remoteSends.delete(run.id)
        return { was: open.was, fromSeq: open.fromSeq }
      },
    }
  }

  private handle(runId: string, e: NormalizedEvent): void {
    // The hottest event: a touch needs only the id (an unknown or observed run updates no row), so it skips the run read.
    if (e.type === 'heartbeat') {
      if (touch(this.db, runId)) afterCommit(this.db, () => this.opts.onHeartbeat?.(runId))
      return
    }
    if (e.type === 'stop.settled') return this.stopSettled(runId)
    const run = getRun(this.db, runId)
    // A session continued elsewhere is observed from its record: a child of Orbit's still holding it (released once its
    // own jobs end) writes nothing to the run, so its turns are not recorded twice nor its status moved beside the
    // record (touch skips it too).
    if (!run || isObserved(run)) {
      afterCommit(this.db, () => this.awaitingFirstOutput.delete(runId))
      return
    }
    if (e.type === 'request.connectorReset') {
      if (expireConnectorApprovals(this.db, runId)) afterCommit(this.db, () => this.broadcast(runId))
      return
    }
    // One event's writes (event row, last_event_at, status, requests) land together in one commit.
    // applyRecorded() runs inside the transaction (run.failed fails the run there), so hooks fire only after the commit. An
    // event emitted inside a caller's transaction (a kept line's commit, with its handled-line cursor) joins it, so the
    // broadcast and the hooks wait for that commit, and are never told of writes it rolls back.
    // A run.started's ref is stored whatever the run's status.
    const { cardMoved, seq, ended } = transaction(this.db, () => {
      const cardMoved = e.type === 'run.started' && setNativeRef(this.db, runId, e.nativeRef)
      const seq = appendEvent(this.db, runId, e)
      const ended = this.applyRecorded(run, e)
      // A replay can report several ends. An earlier unmatched end can move the session's status without settling this prompt.
      if (e.type === 'turn.completed') {
        finishManagedTurn(this.db, runId, e.interrupted || run.stopping ? 'interrupted' : 'completed', this.opts.onManagedTurn, e)
      } else if (e.type === 'run.failed') {
        finishManagedTurn(this.db, runId, 'failed', this.opts.onManagedTurn, e)
      }
      return { cardMoved, seq, ended }
    })
    const liveMessage = e.type === 'message' && !e.historical && !e.replayed && !e.recovered ? e : null
    afterCommit(this.db, () => {
      // A new native ref can change parent links on other cards. Only this run wakes waiters.
      const relink = e.type === 'run.started' && run.nativeRef !== e.nativeRef
      if (relink || liveMessage?.role === 'user') this.earlyReplies.delete(runId)
      if (liveMessage?.role === 'user' && !liveMessage.steer && !this.quitting && !run.stopping) this.awaitingFirstOutput.set(runId, seq)
      const user = liveMessage?.role === 'assistant' ? this.awaitingFirstOutput.get(runId) : undefined
      const firstOutput = user !== undefined && !run.stopping && !isTerminal(run.status) &&
        !!liveMessage?.text.trim() && this.awaitingFirstOutput.delete(runId)
      if (firstOutput && PROVIDER_TRAITS[run.provider].local) {
        this.earlyReplies.set(runId, { user, answer: seq, nativeRef: run.nativeRef, at: Date.now() })
        if (this.earlyReplies.size > 64) this.earlyReplies.delete(this.earlyReplies.keys().next().value!)
      }
      if (relink) this.broadcast(runId, true, { prior: run.nativeRef })
      else if (firstOutput) this.broadcast(runId, undefined, { firstOutput: true })
      else this.broadcast(runId)
      if (cardMoved) this.notify('onCardMoved', run)
      this.announce(ended)
    })
  }

  // A respawn elsewhere loses standing access even if the original folder later returns.
  // Never infer a missing binding for a pre-upgrade keeper.
  private checkResumeFolder({ runId, folder }: Pick<RunConfig, 'runId' | 'folder'>, directory?: string): void {
    const original = launchDirectory(this.db, runId)
    if (!original) return
    if (!directory) {
      try { directory = assertFolder(folder) } catch { /* No verifiable folder. */ }
    }
    if (directory !== original) stmt(this.db, 'UPDATE tracker_run_folders SET directory = NULL WHERE run_id = ?').run(runId)
  }

  /**
   * assertFolder for a run starting or resuming, then onFolderReached: Orbit got into its folder. A provider that runs
   * nowhere on this Mac (the dot) has no folder to enter.
   */
  private async enterFolder(run: Run, mode: 'launch' | 'resume', signal: AbortSignal, guard?: () => void): Promise<(() => void) | undefined> {
    if (!PROVIDER_TRAITS[run.provider].local) return guard
    const assertPreparing = () => {
      assertNotStopped(signal)
      if (this.quitting) throw new MessageNotDispatchedError(QUITTING)
    }
    assertPreparing()
    const preparation = AbortSignal.any([signal, this.recoveryStop.signal])
    const checked = Promise.all([
      stat(run.folder, { bigint: true }).catch((err: unknown) => { if (!isMissing(err)) throw err }),
      realOrResolved(run.folder),
    ])
    const [info, real] = await unlessAborted(checked, preparation).catch((err: unknown) => {
      assertPreparing()
      throw err
    })
    assertPreparing()
    if (!info?.isDirectory()) throw new Error(`Folder not found: ${run.folder}`)
    const directory = directoryKey(info)
    // Remember aliases on entry. Retention must never crawl project directories at launch to resolve links.
    if (real !== run.folder) {
      stmt(this.db, `UPDATE side_workspaces SET pinned = 1
        WHERE retired = 0 AND run_id != ? AND (folder = ? OR instr(?, folder || '/') = 1)`).run(run.id, real, real)
    }
    this.notify('onFolderReached', run)
    // Recheck after asynchronous provider preparation, immediately before a native session starts.
    return () => {
      if (assertFolder(run.folder) !== directory) throw new Error('The project folder changed during launch.')
      guard?.()
      if (mode === 'launch') {
        // Send again can create a different native session for the same run.
        stmt(this.db, 'INSERT OR REPLACE INTO tracker_run_folders (run_id, directory) VALUES (?, ?)').run(run.id, directory)
      } else {
        this.checkResumeFolder({ runId: run.id, folder: run.folder }, directory)
      }
    }
  }

  /** Tells a hook, after the writes committed; a hook that throws is logged and never reaches the run. */
  private notify(hook: keyof RunHooks, run: Run, uptoSeq = 0): void {
    try {
      this.hooks[hook]?.(run, uptoSeq)
    } catch (err) {
      console.error(`[orbit] ${hook} hook failed for run ${run.id}: ${errorMessage(err)}`)
    }
  }

  /** Applies an event just stored in the same transaction. Returns the turn it ended, if it did. */
  private applyRecorded(run: Run, e: NormalizedEvent): TurnEnd | null {
    const runId = run.id
    // What a child the run has moved on from said: part of the log, but neither the current turn's nor its status.
    if ((e.type === 'message' || e.type === 'tool.started') && e.historical) return null
    // Whatever the status: the run is recorded at the speed it really has, so a resume stops asking for fast mode.
    if (e.type === 'speed.standard' && !e.temporary) setRunFast(this.db, runId, false)
    // Its thread shows the notice (runNotices): an open view reloads.
    if (e.type === 'speed.standard' || e.type === 'notice') this.notify('onThreadChanged', run)
    // A user message the agent reports (a request live voice handed to Codex; Orbit stores the ones it sends itself)
    // reopens an ended run, as continueRun does. The turn.started before it on the ended run was only recorded.
    if (e.type === 'message' && e.role === 'user' && isTerminal(run.status)) {
      this.transition(run, 'running', { error: null, allowTerminal: true })
      return null
    }
    // Late events never override failed, completed or interrupted; they are only recorded. The events that move the
    // status here are store/runs's MOVING_EVENTS (and the agent's messages), which restoreRun's unmoved check reads:
    // keep the two in step.
    if (!isTerminal(run.status)) {
      switch (e.type) {
        case 'run.failed':
          return this.transition(run, 'failed', { error: e.message }, false)
        case 'run.started':
          this.transition(run, 'running')
          break
        case 'turn.started':
          this.transition(run, 'running')
          break
        case 'message':
          if (e.role === 'assistant') {
            if (e.final) this.finalSeen.add(runId)
            if (run.status !== 'running') this.transition(run, 'running')
          }
          break
        case 'tool.started':
          if (run.status !== 'running') this.transition(run, 'running')
          break
        case 'request.opened':
          openPending(this.db, runId, e)
          break
        case 'request.closed':
          closePendingByProviderId(this.db, runId, e.providerRequestId)
          break
        case 'turn.completed':
          // Only a live turn completes: a repeated turn.completed on an idle run spends no second model call. A
          // replayed end whose final answer was stored before it (hadFinal) has output like a live one.
          return this.transition(run, 'idle', { hasOutput: this.finalSeen.has(runId) || e.hadFinal === true })
      }
    }
    return null
  }
}
