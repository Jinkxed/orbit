import { McpProgress } from '../mcpProgress'
import { DEFAULT_TRACKER_GUIDANCE, QUEUED_TRACKER_GUIDANCE, REFUSAL } from '../../tickets/policy'
import { trackerWrite, type TrackerWrite } from '../../tickets/trackerWrite'
import type { ConnectorHint, OutgoingMessage } from '../types'
import { resumeCommand, shellWord } from '../../../shared/runs'
import { withoutDelegation } from '../../../shared/orbitContext'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { PassThrough, type Readable, type Writable } from 'node:stream'
import type { PermissionProfile } from '../../../shared/types'
import { isFile, textWithoutFileLines, withFileLines, type UserMessage } from '../../../shared/attachments'
import { CODEX_COMMANDS, type ReportedCommand, type SlashCall } from '../../../shared/commands'
import { assertCommandsOnPath, collectStderr, EventHub, STDERR_TAIL, withStderr } from '../common'
import type { ChildLike } from '../common'
import { assertNotStopped, CODEX_DISPOSE_MARGIN_MS, CODEX_DISPOSE_MS, DeliveryCancelledError, HISTORY_READ_TIMEOUT_MS, QUIT_MS, RequestChangedError, RequestGoneError, skillsFolder, StoppedBeforeSendError, WRITER_HELD_RE, WriterHeldError } from '../types'
import type { InjectSkills, NormalizedEvent, ProviderAdapter, ProviderHistory, ProviderHistoryTurn, ReattachResult, RequestAnswer, RunConfig, StopOutcome, StoredTurn, TerminalLaunch } from '../types'
import { assertCodexBin, codexBinPath } from './binary'
import { connectorHints } from './connectors'
import { JsonRpcClient, JsonRpcError } from '../jsonrpc'
import { rolloutOpenTurn } from './rollout'
import { unwrappedScript, webSearchTarget } from '../../outside/thread/codex'
import { isoFromSeconds } from '../../../shared/dates'
import { errorMessage } from '../../../shared/errors'
import { canonicalJson, isRecord } from '../../../shared/guards'
import { effortsFor, findModel, modelRoute, replacementEffort } from '../../../shared/models'
import { type CodexRoute, OPENROUTER_NO_KEY, OPENROUTER_PROVIDER_ID, type ResolveRoute } from '../../openrouter/route'
import { newestHeadline } from '../../../shared/text'
import { sameFolders } from '../../../shared/extraFolders'
import { codexCommandDecision } from '../../../shared/pendingPrompt'
import { APPROVAL_METHODS, isApprovalQuestionId, MCP_ELICITATION_METHOD, QUESTION_METHOD, requestKey } from './requests'
import { autoReviewNotice, commandGrant, connectorApproval, connectorApprovalReply, elicitationReply, type ConnectorApproval } from './approvals'
import {
  CODEX_INITIALIZE,
  binIdentity,
  codexServerBusyThreads,
  codexServerLogSince,
  codexServerLogSize,
  codexServerSocket,
  codexTerminalSocket,
  externalTerminalSocket,
  connectCodexServer,
  ensureCodexServer,
  NO_THREAD_RE,
  removeStaleTerminalSockets,
  serverEnvKey,
  stopCodexServer,
  trustedCodexSocket,
} from './server'
import { startTerminalRelay, type RelayAnswer, type RelayGate, type TerminalRelay } from './terminalRelay'
import { clearOrbitPresence, ensureCodexWatcher, writeOrbitPresence } from './watcher'
import type { WsLines } from './wsLines'
import { joinInFlight, serialByKey } from '../../serial'
import { unlessAborted, waitAtMost, withDeadline } from '../../timeout'
import { CALL_LIMIT_S, SESSION_TOOLS_SERVER, sessionToolsFor } from '../../sessionTools/launch'
import { codexConfigPath, codexLockdown, mcpServerCache } from './lockdown'
import { chromeOffServers } from './chrome'
import type { JsonValue } from './protocol/serde_json/JsonValue'
import type { AppsInstalledParams } from './protocol/v2/AppsInstalledParams'
import type { ConfigReadParams } from './protocol/v2/ConfigReadParams'
import type { ConfigReadResponse } from './protocol/v2/ConfigReadResponse'
import { delegationInput, unwrapDelegation } from './delegation'
import type { FileUpdateChange } from './protocol/v2/FileUpdateChange'
import type { GetAccountResponse } from './protocol/v2/GetAccountResponse'
import type { GetAccountRateLimitsParams } from './protocol/v2/GetAccountRateLimitsParams'
import type { GetAccountRateLimitsResponse } from './protocol/v2/GetAccountRateLimitsResponse'
import type { PluginReconcileParams } from './protocol/v2/PluginReconcileParams'
import type { Model } from './protocol/v2/Model'
import type { ModelListParams } from './protocol/v2/ModelListParams'
import type { ModelListResponse } from './protocol/v2/ModelListResponse'
import type { RateLimitSnapshot } from './protocol/v2/RateLimitSnapshot'
import type { RemoteControlStatusChangedNotification } from './protocol/v2/RemoteControlStatusChangedNotification'
import { withoutMemoryCitation } from './memoryCitation'
import { mergeRateLimits } from './rateLimits'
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
import { allPages, CallTimeoutError } from './pages'
import type { ThreadItemsListParams } from './protocol/v2/ThreadItemsListParams'
import type { ThreadItemsListResponse } from './protocol/v2/ThreadItemsListResponse'
import type { ThreadTurnsListParams } from './protocol/v2/ThreadTurnsListParams'
import type { ThreadTurnsListResponse } from './protocol/v2/ThreadTurnsListResponse'
import type { ThreadSetNameParams } from './protocol/v2/ThreadSetNameParams'
import type { RealtimeVoicesList } from './protocol/RealtimeVoicesList'
import type { ThreadRealtimeListVoicesResponse } from './protocol/v2/ThreadRealtimeListVoicesResponse'
import type { ThreadRealtimeStartParams } from './protocol/v2/ThreadRealtimeStartParams'
import type { ThreadRealtimeStopParams } from './protocol/v2/ThreadRealtimeStopParams'
import type { ThreadSettingsUpdateParams } from './protocol/v2/ThreadSettingsUpdateParams'
import type { TurnEnvironmentParams } from './protocol/v2/TurnEnvironmentParams'
import type { ThreadForkParams } from './protocol/v2/ThreadForkParams'
import type { ThreadForkResponse } from './protocol/v2/ThreadForkResponse'
import type { ThreadResumeParams } from './protocol/v2/ThreadResumeParams'
import type { ThreadStartParams } from './protocol/v2/ThreadStartParams'
import type { ThreadUnsubscribeParams } from './protocol/v2/ThreadUnsubscribeParams'
import type { ThreadStartResponse } from './protocol/v2/ThreadStartResponse'
import type { ThreadResumeResponse } from './protocol/v2/ThreadResumeResponse'
import type { ToolRequestUserInputResponse } from './protocol/v2/ToolRequestUserInputResponse'
import type { Turn } from './protocol/v2/Turn'
import type { TurnInterruptParams } from './protocol/v2/TurnInterruptParams'
import type { TurnStartParams } from './protocol/v2/TurnStartParams'
import type { TurnStartResponse } from './protocol/v2/TurnStartResponse'
import type { TurnSettingsUpdateParams } from './protocol/v2/TurnSettingsUpdateParams'
import type { TurnSteerParams } from './protocol/v2/TurnSteerParams'
import type { TurnSteerResponse } from './protocol/v2/TurnSteerResponse'
import type { UserInput } from './protocol/v2/UserInput'
import type { ReviewStartParams } from './protocol/v2/ReviewStartParams'
import type { ReviewStartResponse } from './protocol/v2/ReviewStartResponse'
import type { SkillMetadata } from './protocol/v2/SkillMetadata'
import type { SkillsExtraRootsSetParams } from './protocol/v2/SkillsExtraRootsSetParams'
import type { SkillsListParams } from './protocol/v2/SkillsListParams'
import type { SkillsListResponse } from './protocol/v2/SkillsListResponse'
import type { ThreadCompactStartParams } from './protocol/v2/ThreadCompactStartParams'
import type { ThreadGoalClearParams } from './protocol/v2/ThreadGoalClearParams'
import type { ThreadGoalGetParams } from './protocol/v2/ThreadGoalGetParams'
import type { ThreadGoalGetResponse } from './protocol/v2/ThreadGoalGetResponse'
import type { ThreadGoalSetParams } from './protocol/v2/ThreadGoalSetParams'
import type { ThreadGoalSetResponse } from './protocol/v2/ThreadGoalSetResponse'

export interface CodexAdapterOptions {
  mcpProgress?: McpProgress
  trackerGuidance?(threadId: string, runId?: string): string
  trackerRefused?(threadId: string, operation: TrackerWrite): void
  /** Defaults to ORBIT_CODEX_BIN, then the ChatGPT-bundled codex. */
  binPath?: string
  env?: NodeJS.ProcessEnv
  /**
   * Talks to this child's stdio instead of Orbit's app-server socket (tests and scripts that bring their own
   * app-server). Without it the adapter connects to the server ensureCodexServer keeps, and never spawns one on stdio.
   */
  spawn?: (bin: string, args: string[]) => ChildLike
  /** How long the handshake, thread and turn-start calls may go unanswered. */
  callTimeoutMs?: number
  /** How long a turn whose start or steer passed its deadline is waited on to land (landing); default LANDING_MS. */
  landingTimeoutMs?: number
  /** How long a send waits for the turn Codex runs for a command it answered to start; default OWN_TURN_MS. */
  ownTurnTimeoutMs?: number
  /** How long a thread/read for recovery may go unanswered. */
  historyTimeoutMs?: number
  /**
   * The Codex item ids Orbit stored for the run, from the turn of the last one on (the store's storedItemIds), plus the
   * turn id of each turn.started stored there, which reattach skips, so it emits each item and turn start once.
   * Required for reattach.
   */
  storedItemIds?: (runId: string) => readonly string[]
  /**
   * The run's last stored user message and when Orbit stored it (the store's lastUserTurn). Reattach replays a finished
   * turn only when it carries that message and did not end before it was stored, so a send Orbit stored but never
   * delivered is reconciled instead of read as answered, even when it repeats the text of the turn before it. Required
   * for reattach.
   */
  lastUserTurn?: (runId: string) => Pick<StoredTurn, 'lastUserText' | 'lastUserAt'>
  /**
   * What the adapter does with Orbit's own app-server around it: the watcher started with each turn, and at quit the
   * server stopped when it has no turn running, else left to the watcher. Default: the real watcher and server; with
   * `spawn` and no steps given, nothing, since that child ends with its connection.
   */
  serverSteps?: CodexServerSteps
  /** Another session can be between resume and send even when no turn has started yet. */
  launchPending?: (runId: string, caller?: AbortSignal) => boolean
  /** Brings the folder's injection folder (the skills of other providers, as Codex skills) up to date, for skills/extraRoots/set. Required, so none skips the built-ins (skillInjector). */
  injectSkills: InjectSkills
  /**
   * The route of a run's model (OpenRouter's, main/openrouter): the model provider a new, forked or resumed thread on it
   * names and that provider's config entry; undefined for Codex's own models. Rejects when the model cannot run (no
   * OpenRouter key), before any Codex call. Default: no route known, so a routed model is refused (OPENROUTER_NO_KEY).
   */
  route?: ResolveRoute
}

/** Why a run on the shell's OpenRouter key waits: Orbit's app-server still holds the key it started with. */
export const SHELL_KEY_STALE =
  "OPENROUTER_API_KEY changed since Orbit's Codex server started, and that server, kept for the turns it was running, still holds the old one: save the key in Settings > Providers, or quit and reopen Orbit once those turns end"

/** A route refused for want of a key, read as none (a reattach's); any other failure stands. */
const noKeyIsNoRoute = (err: unknown): undefined => {
  if (err instanceof Error && err.message === OPENROUTER_NO_KEY) return undefined
  throw err
}

/** No route known: Codex's own models run as they are, and OpenRouter's are refused for want of a key. */
const NO_ROUTE: ResolveRoute = async (model) => {
  if (modelRoute(model, 'codex')) throw new Error(OPENROUTER_NO_KEY)
  return undefined
}

/**
 * Thread params on a route: the route's model provider named, and its entry added to `config.model_providers` beside
 * whatever the config holds already (the thread's mcp_servers, the lockdown's settings), never over it. Off a route,
 * the params as they are.
 */
function routed<P extends Pick<ThreadStartParams, 'config' | 'modelProvider'>>(params: P, route: CodexRoute | undefined): P {
  if (!route) return params
  const providers = params.config?.['model_providers']
  return {
    ...params,
    modelProvider: route.modelProvider,
    config: { ...params.config, model_providers: { ...(isRecord(providers) ? providers : {}), [route.modelProvider]: route.providerConfig } },
  }
}

/** What the adapter does with Orbit's own app-server and its watcher (keeper/codexWatch.ts). */
export interface CodexServerSteps {
  /**
   * Starts the watcher unless it runs already; `titles` names the run of each thread busy or starting now. Resolves
   * true once a watcher runs that passed its launcher check (watcher.ts ensureCodexWatcher), false when none could start.
   */
  watch(titles: Record<string, string>): Promise<boolean>
  /** The server's loaded threads with a turn running; null when it cannot say. */
  busyThreads(): Promise<string[] | null>
  stopServer(): Promise<void>
  /** Orbit is quitting: its presence file goes, so the watcher acts for it once no other Orbit is left. */
  leave(activeTurns: Record<string, string>): void
}

const SERVER_STEPS: CodexServerSteps = {
  watch: (titles) => ensureCodexWatcher(titles),
  busyThreads: codexServerBusyThreads,
  stopServer: async () => void (await stopCodexServer()),
  leave: clearOrbitPresence,
}

/** Turns per thread/turns/list page in a history read; without their items each is a few hundred bytes. */
const TURNS_PAGE = 500
/**
 * Items per thread/items/list page in a history read. A single long turn can exceed the WebSocket's message limit,
 * so page its items in smaller groups.
 */
const ITEMS_PAGE = 50
/** How many times a history read starts over when a turn starts or ends while it reads (threadTurns). */
const SNAPSHOT_ATTEMPTS = 3

/** Whether two listings of a thread's turns name the same turns, in the same states. */
const sameTurns = (a: Turn[], b: Turn[]): boolean =>
  a.length === b.length && a.every((t, i) => t.id === b[i]!.id && t.status === b[i]!.status && t.completedAt === b[i]!.completedAt)

/** A run's name in the watcher's notification when it has none of its own. */
const UNTITLED = 'a Codex session'

/** A Codex run with a turn running, as a quit leaves it to the watcher. */
export interface ActiveThread {
  runId: string
  threadId: string
  title: string
}

/** A thread's runtime workspace roots for a run's folder and extra folders: the folder first. */
const rootsFor = (folder: string, extras: readonly string[]): string[] => [folder, ...extras]

/**
 * The roots a resumed thread is given: a run with extra folders names them, one with none names none, so a thread
 * keeps roots another app gave it (resumedRoots says how a thread Orbit gave roots to is narrowed after all).
 */
const resumeRoots = (cfg: RunConfig): Pick<ThreadResumeParams, 'runtimeWorkspaceRoots'> =>
  cfg.extraFolders?.length ? { runtimeWorkspaceRoots: rootsFor(cfg.folder, cfg.extraFolders) } : {}

/**
 * The extra folders a thread runs with, as it reports its roots beside its folder (`folder`, or the cwd it reports, the
 * same folder as Codex writes it): Codex keeps a thread's roots (a resume naming none leaves them), so what it reports
 * is what it holds. An older Codex omits them: then it holds what was `asked`.
 */
const reportedExtras = (folder: string, asked: readonly string[], res: Pick<ThreadResumeResponse, 'runtimeWorkspaceRoots' | 'cwd'>): readonly string[] =>
  // Typed as always there, but an older Codex omits it.
  (res.runtimeWorkspaceRoots as readonly string[] | undefined)?.filter((r) => r !== folder && r !== res.cwd) ?? asked

/** The service tier for a speed: 'priority' (the tier model/list names Fast), else 'default'. */
const codexTier = (fast: boolean): string => (fast ? 'priority' : 'default')

/** The tier a resumed or reattached thread is asked for (resumeParams): its run's, or null when it names none. */
const resumedTier = (cfg: RunConfig): string | null => (cfg.fast !== undefined ? codexTier(cfg.fast) : null)

/** How Codex warns that it omits a service tier it cannot use ("Configured service tier `x` is not advertised..."). */
const TIER_DROPPED_RE = /service tier .*priority.* (?:not advertised|will be omitted)/i

/** What a run asked for fast mode hears when Codex runs its thread at standard speed. */
export const CODEX_FAST_DECLINED = 'Codex is running this session at standard speed: it did not accept the Fast tier for this model and account.'

/** What a run hears when a change of its extra folders could not be given to its Codex thread (applyRoots). */
export const CODEX_FOLDERS_LATE = 'Folder changes did not reach Codex: they apply on your next message'
/** Why a command or a terminal prompt waits: it starts a turn that cannot name the roots itself, and they did not land. */
export const CODEX_FOLDERS_NOT_APPLIED = "Codex has not taken this session's folder changes yet: send a message in Orbit, then try again"

type PermissionParams = Pick<ThreadStartParams, 'approvalPolicy' | 'approvalsReviewer' | 'sandbox'>
/** The settings a new thread and a forked one take alike (thread/fork's narrower `ephemeral` fits thread/start too). */
type NewThreadSettings = Pick<ThreadForkParams, 'sandbox' | 'permissions' | 'approvalPolicy' | 'approvalsReviewer' | 'config' | 'ephemeral' | 'serviceTier'>

export function codexPermissions(profile: PermissionProfile, env: NodeJS.ProcessEnv = process.env): PermissionParams {
  if (env['ORBIT_FORCE_PROMPTS'] === '1') {
    return { approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: 'workspace-write' }
  }
  if (profile === 'full') return { approvalPolicy: 'never', sandbox: 'danger-full-access' }
  return { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' }
}

const QUESTION_FEATURE = 'default_mode_request_user_input'
/** Lets the model ask multiple-choice questions (item/tool/requestUserInput) outside plan mode. */
export const CODEX_APP_SERVER_ARGS = ['app-server', '--enable', QUESTION_FEATURE]
const BASE_APP_SERVER_ARGS = ['app-server']
/** A build that does not know the feature (or --enable) fails the handshake with one of these in its output. */
const FLAG_REJECTED_RE = new RegExp(`${QUESTION_FEATURE}|--enable|unknown feature`, 'i')
export { CODEX_CLIENT_NAME, CODEX_INITIALIZE } from './server'

/** Calls that must answer promptly; a hung app-server fails the run instead of leaving it working forever. */
const TIMED_METHODS = new Set([
  'initialize',
  'account/read',
  // The dot's ChatGPT sign-in: a hung server shows as the dot's error, not a lookup that never ends.
  'getAuthStatus',
  'thread/start',
  'thread/fork',
  'thread/resume',
  'turn/start',
  'turn/settings/update',
  'config/read',
  'turn/steer',
  'skills/extraRoots/set',
  'skills/list',
  'plugin/reconcile',
  'thread/goal/set',
  'thread/goal/clear',
  'thread/goal/get',
  'thread/compact/start',
  'review/start',
  'app/installed',
  'mcpServerStatus/list',
  'thread/realtime/listVoices',
  'thread/realtime/start',
  'thread/realtime/stop',
  'thread/name/set',
  'thread/settings/update',
  'thread/turns/list',
])
const CALL_TIMEOUT_MS = 30_000
/** The calls that start or steer a turn whatever their params (startsTurn): a queued message started, too. */
const TURN_METHODS: ReadonlySet<string> = new Set(['turn/start', 'turn/steer', 'review/start', 'thread/compact/start', 'thread/queue/start'])

/**
 * Whether a call can start or steer a turn, so it runs under its folder's skill roots (withRoots, landing): Orbit's own
 * commands and the Codex TUI's in Orbit's terminal alike. A goal set starts one unless it only settles the goal (a
 * pause, say), with no turn to follow.
 */
const startsTurn = (method: string, params: unknown): boolean =>
  TURN_METHODS.has(method) || (method === 'thread/goal/set' && (!isRecord(params) || params['status'] == null || params['status'] === 'active'))
/** How thread/archive refuses a thread whose rollout is gone: already archived (archiving moves it), or removed. */
const NO_ROLLOUT_RE = /^no rollout found for thread id\b/
/** How long to wait for a dying child's stderr before deciding why its handshake failed. */
const EXIT_GRACE_MS = 2000
/** The longest a quit waits for each live voice session's stop to be answered before it closes the connection. */
const DISPOSE_STOP_MS = 2000
/**
 * The longest a quit waits for a server still being started or connected to, before it decides what becomes of it:
 * one that does not answer by then cannot say what it runs, so it is left to the watcher, which stops it once it is up
 * and idle.
 */
const DISPOSE_CONNECT_MS = 3000
export const NOT_SIGNED_IN = 'codex is not signed in. Open the ChatGPT app and sign in.'
/**
 * How long a turn/start or turn/steer that passed its deadline is waited on for the thread to say the turn landed
 * (turn/started or turn/completed): it may still start, under the roots set for it, so until then no other roots are set.
 */
export const LANDING_MS = 120_000
/** How long a send waits, after Codex answered a command it runs a turn for, for that turn to start (then it steers). */
export const OWN_TURN_MS = 10_000

/** How a `/` menu list fails while another folder's turn may still land under the roots it was sent with (the catalog lists from disk). */
const ROOTS_LANDING = "Codex's skill roots are held for another folder's turn still landing"

/** The answer to the Codex terminal's own skills/extraRoots/set (terminalGate). */
export const TERMINAL_ROOTS = 'Orbit sets the skill roots of its Codex app-server; the terminal cannot set them'

/** How a turn fails on a Codex too old to take skill roots (it has no skills/extraRoots/set). */
export const NO_SKILL_ROOTS = 'This Codex cannot load skills for Orbit (it has no skills/extraRoots/set). Update the ChatGPT app for a newer Codex.'

/** A call that starts or steers a turn (landing), from when it is sent until it is answered or its turn lands. */
interface Landing {
  /** The roots it was sent under (as JSON, like Connection.roots). */
  roots: string
  /** The thread said the turn landed (turn/started, turn/completed), or the connection went. */
  land: () => void
  /** Set once the call passed its deadline: settles when the turn lands, the connection goes, or LANDING_MS passes. */
  afloat?: Promise<void>
}

interface Session {
  /** A resumed turn can complete without repeating the user item from the thread read. */
  resumedPrompt?: { identity: ReturnType<typeof turnIdentity>; hadFinal: boolean }
  /** One private listener for this live thread, created only when the thread view needs a terminal command. */
  externalRelay?: Promise<TerminalRelay | null>
  /** Terminal turns awaiting our notification, by id (null for a command answered without one) and deadline. */
  terminalLandings?: Map<string | null, number>
  runId: string
  threadId: string
  /**
   * Reattached, so the key new work needs was never asked for (resumeParams, newWork false): the next resume to send on
   * asks before the session takes a turn (resume).
   */
  keyUnchecked?: boolean
  /**
   * The run's working folder, whose skills Orbit's turns load (skills/extraRoots/set) unless the run is tool-less
   * (skillsFolder).
   */
  folder: string
  tools?: 'none'
  /** The thread's goal is active (thread/goal/updated): Stop pauses it, or Codex starts its next turn toward it. */
  goalActive: boolean
  /**
   * The turn Codex is about to run for a command it answered (/compact, a goal set active on an idle thread), until it
   * starts (or OWN_TURN_MS passes): a message sent meanwhile waits for it and steers into it, rather than starting a
   * turn of its own beside it.
   */
  ownTurn: { started: Promise<void>; start(): void } | null
  /** The run's name, for the watcher's notification when a quit leaves its turn running. */
  title: string
  /** The run ends with Orbit (cfg.endsWithOrbit): a quit never leaves its turn to the watcher. */
  endsWithOrbit: boolean
  reviewer: PermissionParams['approvalsReviewer']
  approvalDisabled: boolean
  activeTurnId: string | null
  resumingMcp?: McpProgress
  /** Stop can take over a resume's lookup when it still needs the turn ID to interrupt. */
  resumeTurnLookup?: { cancel: AbortController; result: Promise<string | undefined> }
  /** A phone Stop awaiting its acknowledgement. Its events must not settle a successor. */
  guardedStop?: string
  /** turn/start calls sent and not answered yet: the thread may have a turn running Orbit does not know of. */
  starting: number
  /**
   * The prompts Orbit sent the thread (turn/start, turn/steer) and has not seen arrive, by client message id, with their
   * text: Orbit stores its own messages when it sends them, so a prompt that is none of these is another client's.
   */
  sentIds: Map<string, string>
  /** Turns that already finished, so a late turn/start response cannot revive one. */
  finishedTurns: Set<string>
  /** Turns Orbit interrupted; their late events are dropped. */
  interruptedTurns: Set<string>
  /** Live voice (thread/realtime) was started on the thread and has not been stopped or closed. */
  realtime: boolean
  /** While reattach replays the thread's turns: what the thread sent meanwhile, handled once the replay is out. */
  held: (() => void)[] | null
  /** A reattached run's item ids already stored or emitted, so the stream after the resume repeats none. */
  seen: Set<string> | null
  /**
   * The thought last emitted, with its reasoning item: an item's completion says its summary again only when it moved
   * on. A reattach replays a running turn's reasoning items and leaves them out of `seen`, so their completion, which
   * comes after, can say a newer summary.
   */
  lastThought: { itemId: string; text: string } | null
  /**
   * A reattached running turn's last answer, which may still have been streaming: emitted from its item/completed,
   * or as the snapshot had it once the next item starts or the turn ends.
   */
  heldAnswer: AgentMessageItem | null
  /** A speed Chad picked mid-session, sent with the next turn (and kept by the thread for later ones); null: none. */
  nextTier: string | null
  /** The tier requested for this thread, or the tier Codex reported when Orbit inherited it. */
  tier: string | null
  /**
   * The reasoning effort every turn/start of the thread names: the run's, changed mid-session by setEffort. turn/start
   * takes it for that turn and the ones after, so a turn started after a resume or a reattach runs at the run's effort
   * whatever the thread was left at. Null: none named (a thread another app started keeps its own).
   */
  effort: string | null
  /**
   * The model Chad switched the run to mid-session (setModel), named by every turn/start from then, as effort is; null
   * until a switch: the thread runs the model it was started or resumed on.
   */
  model: string | null
  /** The run's extra folders as its config last named them (start, resume): the thread's roots are the folder and these. */
  extraFolders: readonly string[]
  /**
   * The extra folders the thread last ran with (named on start, fork or resume, or by a turn/start): a turn/start names
   * the roots again only when the run's differ from these, and the thread keeps them for its later turns. Null when
   * Orbit cannot know what it holds (rootsUnknown): then the next apply or turn/start names the run's list whatever it is.
   */
  rootsSent: readonly string[] | null
  /** The thread being given the run's extra folders (applyRoots), until that lands or fails; else null. */
  applying: Promise<void> | null
  /**
   * Counts the calls that named the thread's roots (an apply, a turn/start naming them): only the latest sent records
   * what the thread holds, so an earlier one answering after it never makes rootsSent claim roots the thread lost.
   */
  rootsSends: number
  /** The rootsSends count of the call that last recorded rootsSent (0: the start, fork or resume that made the session). */
  rootsKnownAt: number
  /** The run heard that its folder changes did not reach Codex (CODEX_FOLDERS_LATE), until they do. */
  foldersLate: boolean
}

type AgentMessageItem = Extract<ThreadItem, { type: 'agentMessage' }>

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
  generation: string
  conn: Connection
  rpcId: RequestId
  method: string
  params: Record<string, unknown>
  connector: ConnectorApproval | undefined
  command: ReturnType<typeof commandGrant>
}

/**
 * What a connection talks over: Orbit's app-server socket, or a child's stdio (the `spawn` option). Either one calls
 * its `gone` callback once, with the failure message, when it ends.
 */
interface Link {
  stdin: Writable
  stdout: Readable
  /** Settles once the server is started and connected to, or failed to be (a child's stdio: at once). */
  connecting: Promise<void>
  /** A child's last stderr lines, filling live; the socket's failure messages carry the server's output themselves. */
  stderrTail: string[]
  /** Settles once the link ended and its output drained. */
  closed: Promise<void>
  /** Ends Orbit's side: kills a child; closes the socket, and Orbit's app-server keeps running. */
  close(): void
  /** Orbit's app-server's OpenRouter key digest (serverEnvKey) once it is ensured; a child's: never set. */
  serverEnvKey?: string
  /** Only a detached server may survive a replacement of its executable. */
  binaryReplaced?(): Promise<boolean>
}

interface Connection {
  /** Simultaneous warm lookups can share this check until it settles. */
  binaryCheck?: Promise<boolean>
  /** Which connection of this adapter this is, counting from 1. */
  gen: number
  /** Resolving an earlier RPC delivery must leave its replacement open. */
  requestKeys: Map<RequestId, { key: string; providerRequestId: string; request: OpenRequest }>
  link: Link
  rpc: JsonRpcClient
  ready: Promise<void>
  /** Until `ready` settles: the server is still being started or connected to, or the handshake is out. */
  making: boolean
  gone: boolean
  /** The app-server runs with --enable default_mode_request_user_input. */
  questionFlag: boolean
  /** Its handshake passed: the connection was up, so its end is a connection lost (onConnection). */
  up: boolean
  /** Account or app-list changes invalidate an installed snapshot read already in flight. */
  connectorRevision: number
  /**
   * Per thread, the thread/realtime/stop calls sent on this connection not yet answered with a requested close. A
   * stop that timed out stays counted, since the server may still answer it; a connection that ended answers none.
   */
  stopsSent: Map<string, number>
  /** The extra roots last set on this connection's server (skills/extraRoots/set, as JSON); unset until one is. */
  roots?: string
  /** This connection's server has no skills/extraRoots/set: it is not asked again, and a turn with skills to load fails. */
  noRoots?: boolean
  /** This server refused turn/steer as an unknown method. */
  noSteer?: boolean
}

// Codex reviews connector calls before Orbit sees a request. Its reviewer sees the turn, but may
// treat MCP and project instructions alone as untrusted. Keep Orbit's policy separate from typed text.
const TICKET_LABEL = 'Orbit ticket workflow'
export function ticketPolicyContext(guidance = DEFAULT_TRACKER_GUIDANCE, queued = false): UserInput {
  if (queued && !guidance.startsWith(REFUSAL)) guidance = QUEUED_TRACKER_GUIDANCE
  const text = `<orbit_context>\n${TICKET_LABEL}\n\n${guidance}\n</orbit_context>`
  return { type: 'text', text, text_elements: [{ byteRange: { start: 0, end: Buffer.byteLength(text) }, placeholder: TICKET_LABEL }] }
}
export const ticketContext = ticketPolicyContext(DEFAULT_TRACKER_GUIDANCE)

/**
 * A user message as app-server input: each attached image as a local file the app-server reads itself, then one text
 * part: every other file (PDFs among them), which the app-server has no input for, as fileLine lines naming their
 * saved paths for Codex to read from disk, ahead of the text (the part left out when both are empty and images carry
 * the message).
 */
export const userInput = (message: UserMessage): UserInput[] => {
  const { images } = message
  const said = withFileLines(message.text, images)
  return [
    ...images.flatMap((i): UserInput[] => (isFile(i) ? [] : [{ type: 'localImage', path: i.path }])),
    ...(said || images.length === 0 ? [{ type: 'text', text: said, text_elements: [] } satisfies UserInput] : []),
  ]
}

/**
 * What a Codex command's answer says about the run's turn: a turn Codex started that becomes the run's running turn
 * (`follow`, like one Orbit starts), one Codex runs by itself that ends the send ('own'), or none (null).
 */
type CommandTurn = { follow: string } | 'own' | null

/**
 * A Codex command (CODEX_COMMANDS) as the app-server call it makes on a thread, and `after`, what its answer says of the
 * turn. One that can start a turn (startsTurn) runs under the folder's roots, so it loads the folder's skills.
 */
interface CommandCall {
  method: string
  params: unknown
  after?: (res: unknown) => CommandTurn
}

/** A command's call, `after` reading its answer as the method's response type. */
const commandCall = <R>(method: string, params: unknown, after?: (res: R) => CommandTurn): CommandCall => ({
  method,
  params,
  ...(after ? { after: (res: unknown) => after(res as R) } : {}),
})

/** The call a Codex command makes on a thread, or null for any other name; throws for a /goal with no objective. */
function codexCommand({ name, args }: SlashCall): ((threadId: string) => CommandCall) | null {
  switch (name) {
    case 'goal':
      if (!args) throw new Error('Type an objective after /goal')
      return args === 'clear'
        ? (threadId) => commandCall('thread/goal/clear', { threadId, origin: 'user' } satisfies ThreadGoalClearParams)
        : (threadId) =>
            commandCall('thread/goal/set', { threadId, objective: args, origin: 'user' } satisfies ThreadGoalSetParams, (res: ThreadGoalSetResponse) =>
              res.goal.status === 'active' ? 'own' : null,
            )
    case 'compact':
      return (threadId) => commandCall('thread/compact/start', { threadId } satisfies ThreadCompactStartParams, () => 'own')
    case 'review':
      return (threadId) =>
        commandCall(
          'review/start',
          { threadId, target: args ? { type: 'custom', instructions: args } : { type: 'uncommittedChanges' } } satisfies ReviewStartParams,
          (res: ReviewStartResponse) => ({ follow: res.turn.id }),
        )
    default:
      return null
  }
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

export function timeoutMessage(method: string, ms: number): string {
  const span = ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`
  return `codex app-server did not respond to ${method} within ${span}`
}

/** Drives `codex app-server` over JSON-RPC: one connection at a time to Orbit's app-server, which outlives it. */
export class CodexAdapter implements ProviderAdapter {
  readonly provider = 'codex' as const
  private conn: Connection | null = null
  private sessions = new Map<string, Session>()
  private threadToRun = new Map<string, string>()
  /**
   * Threads a reattach let go of at its deadline (the run is reconciled instead): what they send this connection is
   * dropped unanswered, a request left for the next client, until a session takes the thread again.
   */
  private abandoned = new Set<string>()
  /**
   * Threads whose roots Orbit decides: every thread Orbit started or forked, one its own run resumed, and any it has
   * named extra folders for. Any other (a Codex app thread replied to from Orbit) keeps the roots its app gave it until
   * Orbit names some.
   */
  private rootsOwned = new Set<string>()
  /** Each run's thread/resume still out, so a second resume (live voice holding the thread) waits on it. */
  private resuming = new Map<string, Promise<void>>()
  /** How many starts and resumes wait before their run has a session (beforeSession), on a connection still being made, say. */
  private waitingBeforeSession = 0
  private requests = new Map<string, OpenRequest>()
  /** The changes of started file-change items, so a file change approval can show each file and its diff. */
  private fileChanges = new Map<string, FileChange[]>()
  private hub = new EventHub()
  private realtimeListeners = new Set<(runId: string, e: RealtimeEvent) => void>()
  /** The account's rate limits as last read or updated, so a sparse update has something to merge into. */
  private rateLimits: RateLimitSnapshot | null = null
  private rateLimitListeners = new Set<(limits: RateLimitSnapshot) => void>()
  private accountListeners = new Set<() => void>()
  /** For each rate-limit read in flight, the updates pushed since it was sent, which are newer than its answer. */
  private rateLimitPushes = new Set<RateLimitSnapshot[]>()
  private remoteControlListeners = new Set<(n: RemoteControlStatusChangedNotification) => void>()
  private connectionListeners = new Set<(up: boolean) => void>()
  /** The user's MCP server names for tool-less runs, listed again when config.toml changes or a listing failed. */
  private userServers = mcpServerCache()
  /** Keys of requests already answered, so a repeat answer is a no-op, even after the request closed. */
  private answered = new Map<string, string>()
  private connGen = 0
  /** Cleared when this codex build rejects the flag; questions then work only in plan mode. */
  private questionFlag = true
  /**
   * turn/start calls not answered yet: a quit meanwhile may leave a turn running that no session shows. Not derived
   * from the sessions' `starting`: stop and a dropped connection remove a session while its turn/start is still out.
   */
  private turnStarts = 0
  private env: NodeJS.ProcessEnv
  /** The route of a run's model (CodexAdapterOptions.route). */
  private modelRoute: ResolveRoute
  /** The adapter-wide roots lock (withRoots): one hold at a time. */
  private rootsLock = serialByKey<'roots'>()
  /** By thread, the call that starts or steers its turn (landing): told it landed by turn/started or turn/completed. */
  private landings = new Map<string, Landing>()

  constructor(private opts: CodexAdapterOptions) {
    this.env = opts.env ?? process.env
    this.modelRoute = opts.route ?? NO_ROUTE
  }

  /**
   * The route of new work (a start, a resume to send on): a route on the shell's OPENROUTER_API_KEY reads it from Orbit's
   * app-server's environment, the one it started with, so a server kept running past a change of the key (it had turns
   * running, ensureCodexServer) holds the old one, and new work on it is refused until it restarts rather than billed
   * to the old key. A reattach (the turns that kept it) is never refused.
   */
  private async keyCurrent(route: CodexRoute | undefined): Promise<CodexRoute | undefined> {
    if (route?.keySource !== 'shell') return route
    await this.connect()
    const held = this.conn?.link.serverEnvKey
    // The environment ensureCodexServer hashes: the process's, with the adapter's over it.
    if (held !== undefined && held !== serverEnvKey({ ...process.env, ...this.env })) throw new Error(SHELL_KEY_STALE)
    return route
  }

  /**
   * Refuses a model on a route Orbit cannot take now (OpenRouter's with no key), before a run is written
   * (ProviderAdapter.checkModel). Starts nothing: whether the server holds a shell key is start's to ask (keyCurrent),
   * once the run exists and can be stopped.
   */
  async checkModel(model: string): Promise<void> {
    await this.modelRoute(model)
  }

  async checkLaunch(requiredCommands: readonly string[]): Promise<void> {
    if (!this.conn || this.conn.gone) assertCodexBin(this.opts.binPath ?? codexBinPath(this.env))
    assertCommandsOnPath(requiredCommands, this.env)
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
   * Which app-server connection is up, or null when none is. Each connection gets a new number, so what one reported
   * (its voice list) is known stale once this changes.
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
    // A session exists only while the connection that holds its thread is up (clearSessions runs when it goes).
    const conn = this.conn
    if (!session || !conn || conn.gone) return
    await this.sendRealtimeStop(conn, session)
  }

  private async sendRealtimeStop(conn: Connection, session: Session, ms?: number): Promise<void> {
    session.realtime = false
    conn.stopsSent.set(session.threadId, (conn.stopsSent.get(session.threadId) ?? 0) + 1)
    await this.request(conn.rpc, 'thread/realtime/stop', { threadId: session.threadId } satisfies ThreadRealtimeStopParams, ms)
  }

  /** Raw protocol call, also used for housekeeping (thread/list, thread/archive, model/list). */
  async call<T = unknown>(method: string, params: unknown, beforeRequest?: () => void): Promise<T> {
    const rpc = await this.connect()
    beforeRequest?.()
    return this.callOn<T>(rpc, method, params)
  }

  private async callOn<T>(rpc: JsonRpcClient, method: string, params: unknown): Promise<T> {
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
   * deadline is dropped from the client so nothing waits on it. `signal` drops it too, rejecting with its reason.
   */
  private request(rpc: JsonRpcClient, method: string, params: unknown, ms?: number, signal?: AbortSignal): Promise<unknown> {
    if (ms === undefined && !TIMED_METHODS.has(method)) return rpc.request(method, params, signal)
    const limit = ms ?? this.opts.callTimeoutMs ?? CALL_TIMEOUT_MS
    const giveUp = new AbortController()
    const message = timeoutMessage(method, limit)
    const stop = signal ? AbortSignal.any([giveUp.signal, signal]) : giveUp.signal
    return withDeadline(rpc.request(method, params, stop), limit, message, () => giveUp.abort(new Error(message))).catch((err: unknown) => {
      throw giveUp.signal.aborted ? new CallTimeoutError(message) : err
    })
  }

  /** Read the committed connector snapshot for the turn asking, over its existing connection. */
  async connectorSnapshot(runId: string, signal?: AbortSignal): Promise<readonly ConnectorHint[] | undefined> {
    const session = this.sessions.get(runId)
    const conn = this.conn
    const turnId = session?.activeTurnId
    if (!conn || !session || !turnId || session.tools === 'none') return
    const { threadId } = session
    const { connectorRevision } = conn
    const current = () => this.conn === conn && conn.up && !conn.gone && !conn.rpc.closed &&
      conn.connectorRevision === connectorRevision && this.sessions.get(runId) === session &&
      this.threadToRun.get(threadId) === runId && !session.held && !session.guardedStop && session.activeTurnId === turnId
    if (!current()) return

    const params: AppsInstalledParams = { threadId, forceRefresh: false }
    const snapshot = await this.request(conn.rpc, 'app/installed', params, undefined, signal).catch(() => undefined)
    if (!current()) return
    return connectorHints(snapshot)
  }

  /**
   * The account's rate limits (the response's single-limit snapshot) through account/rateLimits/read on Orbit's own
   * app-server, without the separate reset-credit lookup (a background poll). The call has the call timeout, and
   * `signal` drops it (rejecting with its reason). Updates pushed while it was in flight are newer than its answer, so
   * they are merged over it. Kept as the base later updates merge into.
   */
  async readRateLimits(signal?: AbortSignal): Promise<RateLimitSnapshot> {
    const rpc = await this.connect()
    const params: GetAccountRateLimitsParams = { excludeResetCreditDetails: true }
    const pushed: RateLimitSnapshot[] = []
    this.rateLimitPushes.add(pushed)
    try {
      const res = (await this.request(rpc, 'account/rateLimits/read', params, this.opts.callTimeoutMs ?? CALL_TIMEOUT_MS, signal)) as GetAccountRateLimitsResponse
      const limits = pushed.reduce(mergeRateLimits, res.rateLimits)
      this.rateLimits = limits
      return limits
    } finally {
      this.rateLimitPushes.delete(pushed)
    }
  }

  /**
   * Every model the account can use, hidden ones included, through model/list on Orbit's own app-server, following
   * nextCursor to the last page. Each page has the call timeout, and `signal` drops the call (rejecting with its reason):
   * aborted already, nothing starts; aborted while the connection opens, this call stops waiting on it, and the
   * connection, shared with every other call, opens on.
   */
  async listModels(signal?: AbortSignal): Promise<Model[]> {
    signal?.throwIfAborted()
    const rpc = await unlessAborted(this.connect(), signal)
    return allPages('model/list', (cursor) => {
      const params: ModelListParams = { includeHidden: true, cursor }
      return this.request(rpc, 'model/list', params, this.opts.callTimeoutMs ?? CALL_TIMEOUT_MS, signal) as Promise<ModelListResponse>
    })
  }

  /** The account's rate limits each time the app-server pushes an update, merged into the last read or update. */
  onRateLimits(cb: (limits: RateLimitSnapshot) => void): () => void {
    this.rateLimitListeners.add(cb)
    return () => this.rateLimitListeners.delete(cb)
  }

  /** Each sign-in change the app-server tells of (account/updated, account/login/completed): who is signed in may differ. */
  onAccountChange(cb: () => void): () => void {
    this.accountListeners.add(cb)
    return () => this.accountListeners.delete(cb)
  }

  /**
   * The server's phone connection (remote control) each time its status changes. The server sends every connection
   * the status it has as the connection opens, then each change.
   */
  onRemoteControlStatus(cb: (n: RemoteControlStatusChangedNotification) => void): () => void {
    this.remoteControlListeners.add(cb)
    return () => this.remoteControlListeners.delete(cb)
  }

  /**
   * Each connection to the app-server that comes up (true: its handshake passed, on a server that may be new) and each
   * one lost (false: the server or its socket ended it). Closing a connection on purpose (a quit) is no loss.
   */
  onConnection(cb: (up: boolean) => void): () => void {
    this.connectionListeners.add(cb)
    return () => this.connectionListeners.delete(cb)
  }

  /** Resolves once Orbit's app-server is started and connected to (started when it is not); no time limit of its own. */
  async connected(): Promise<void> {
    await this.connect()
  }

  /** The TUI joins a thread on Orbit's app-server as a second client: both see every turn and either can answer. */
  readonly terminalShares = true
  /**
   * Threads the Codex TUI in Orbit's terminal has joined, with how many of its terminals are open there: prompts typed
   * there are recorded on the run (startedEvent).
   */
  private readonly terminalThreads = new Map<string, number>()
  /**
   * The turns a terminal started or steered on each thread (by the ids Codex answered with) that have not completed:
   * prompts there are recorded on the run while one is, as while a terminal is open there (terminalThreads), so a prompt
   * a terminal sent whose item Orbit has not heard yet when it ends is still the run's.
   */
  private readonly terminalTurns = new Map<string, Set<string>>()
  /** The relays of the terminals open now (terminalLaunch); each closed when its terminal ends or Orbit quits. */
  private readonly relays = new Set<TerminalRelay>()

  /** Only share threads Orbit has actually joined. Reading a thread must never start or resume a provider. */
  async sharedResumeCommand(threadId: string): Promise<string | null> {
    const session = this.sessions.get(this.threadToRun.get(threadId) ?? '')
    if (!session || this.opts.spawn || !this.conn?.up || session.tools === 'none') return null
    const command = resumeCommand({ provider: 'codex' }, threadId, this.opts.binPath ?? codexBinPath(this.env))
    if (!command) return null
    const relay = await (session.externalRelay ??= this.externalTerminal(session).catch(() => null))
    if (!relay) delete session.externalRelay
    return relay && this.sessions.get(session.runId) === session ? `${command} --remote ${shellWord('unix://' + relay.path)}` : null
  }

  private async externalTerminal(session: Session): Promise<TerminalRelay | null> {
    await removeStaleTerminalSockets(new Set([...this.relays].map((r) => r.path)))
    const id = session.threadId
    const target = trustedCodexSocket(codexServerSocket())
    const gate = this.terminalGate({ nativeRef: id, folder: session.folder })
    const relay = await startTerminalRelay(externalTerminalSocket(), () => {
      if (this.sessions.get(session.runId) !== session || trustedCodexSocket(codexServerSocket()) !== target) {
        throw new Error('This Codex session has ended')
      }
      return target
    }, {
      gated: (method, params) => method === 'thread/resume' || gate.gated(method, params),
      run: async (method, params, send, ended) => {
        if (method !== 'thread/resume') return gate.run(method, params, send, ended)
        if (!isRecord(params) || params['threadId'] !== id || params['history'] != null || params['path']) {
          throw new Error('Use this command only for the Codex thread that shared it')
        }
        await send()
      },
    }, (ended) => {
      this.terminalThreads.set(id, (this.terminalThreads.get(id) ?? 0) + 1)
      ended.addEventListener('abort', () => this.terminalEnded(id), { once: true })
    })
    if (!relay) return null
    if (this.sessions.get(session.runId) !== session) {
      relay.close()
      return null
    }
    this.relays.add(relay)
    return relay
  }

  private endExternalTerminal(session: Session): void {
    void session.externalRelay?.then((relay) => {
      if (relay && this.relays.delete(relay)) relay.close()
    })
  }

  /**
   * The Codex TUI on the run's thread, as a client of Orbit's own app-server (`--remote`), never a server of its own:
   * two servers writing one thread's rollout would diverge. The server is started first when it is not running. The
   * TUI reaches it through a relay of its own (terminalGate), so a turn it starts loads its folder's skills, as one
   * Orbit starts does: the server has one set of skill roots for every client. Relay sockets a crash left are removed.
   */
  async terminalLaunch(cfg: RunConfig & { nativeRef: string }): Promise<TerminalLaunch> {
    if (this.opts.spawn) throw new Error('This Codex connection has no app-server for a terminal to join')
    await this.connect()
    // The TUI's own thread/resume names no model provider, so a thread on Orbit's route is loaded on it first (resume,
    // which names it); the TUI then finds it loaded. Without a key this refuses, saying so.
    if (await this.resumeRoute(cfg)) await this.resume(cfg)
    const bin = this.opts.binPath ?? codexBinPath(this.env)
    await removeStaleTerminalSockets(new Set([...this.relays].map((r) => r.path)))
    const relay = await startTerminalRelay(codexTerminalSocket(), () => trustedCodexSocket(codexServerSocket()), this.terminalGate(cfg))
    if (!relay) throw new Error('Orbit could not open a socket for the Codex terminal (another process answers on its path); try again')
    this.relays.add(relay)
    this.terminalThreads.set(cfg.nativeRef, (this.terminalThreads.get(cfg.nativeRef) ?? 0) + 1)
    return {
      file: bin,
      args: ['resume', cfg.nativeRef, '--remote', `unix://${relay.path}`],
      env: { ...process.env, ...this.env },
      end: () => {
        if (this.relays.delete(relay)) relay.close()
      },
    }
  }

  /**
   * `send`, a terminal's call that starts or steers a turn on `thread`: the turn Codex answers it started or steered
   * (turn/start's and review/start's `turn`, on the review's thread; turn/steer's `turnId`) goes in terminalTurns until it
   * completes. Compact and a newly active goal can instead acknowledge before telling us the turn id.
   * Not async: a terminal that went before it was sent throws at once (RelayEndedError), never as a late answer.
   */
  private terminalTurn(thread: string, method: string, send: () => Promise<RelayAnswer>): Promise<RelayAnswer> {
    const sent = send()
    const deadline = () => Date.now() + (this.opts.landingTimeoutMs ?? LANDING_MS)
    // A compact or goal can start on our connection before its id-less reply reaches the terminal.
    // Reserve the slot before the reply so the notification can clear it in either order.
    if (method === 'thread/compact/start' || method === 'thread/goal/set') {
      const session = this.sessions.get(this.threadToRun.get(thread) ?? '')
      if (!session) return sent
      const pending = (session.terminalLandings ??= new Map())
      const prior = pending.get(null)
      pending.set(null, deadline())
      return sent.then((answer) => {
        const goal = 'result' in answer && isRecord(answer.result) ? answer.result['goal'] : undefined
        const starts = 'result' in answer && (method === 'thread/compact/start' || (isRecord(goal) && goal['status'] === 'active'))
        if (!starts && pending.has(null)) {
          if (prior === undefined) pending.delete(null)
          else pending.set(null, prior)
        }
        return answer
      })
    }
    return sent.then((answer) => {
      const res = 'result' in answer && isRecord(answer.result) ? answer.result : {}
      const turn = isRecord(res['turn']) ? res['turn']['id'] : res['turnId']
      const on = typeof res['reviewThreadId'] === 'string' ? res['reviewThreadId'] : thread
      // Its end can come first, on Orbit's own connection: a turn of a run's thread that already ended is none.
      const session = this.sessions.get(this.threadToRun.get(on) ?? '')
      if (typeof turn === 'string') {
        if (session?.finishedTurns.has(turn)) return answer
        this.terminalTurns.set(on, (this.terminalTurns.get(on) ?? new Set()).add(turn))
        if (session && session.activeTurnId !== turn) (session.terminalLandings ??= new Map()).set(turn, deadline())
      }
      return answer
    })
  }

  /** A turn on `thread` completed: it is no longer one a terminal has outstanding (terminalTurns). */
  private terminalTurnEnded(thread: string, turn: string): void {
    const turns = this.terminalTurns.get(thread)
    if (turns?.delete(turn) && !turns.size) this.terminalTurns.delete(thread)
  }

  /**
   * What the terminal's relay holds back: each call that starts or steers a turn (startsTurn) runs under its thread's
   * folder's roots and stays afloat as Orbit's own do (underTurnRoots), and skills/list under its folder's (the first it
   * names: the TUI names one, its own). A list waits for no turn still landing with other roots: it fails at once, as
   * Orbit's own menu list does, so the TUI is never held behind it. Once the terminal's connection ended (`ended`),
   * nothing more is sent or connected for it. A skills/extraRoots/set of its own is refused: the roots are Orbit's to
   * set (withRoots), and one it set would leave Orbit's record of them wrong.
   */
  private terminalGate(cfg: Pick<RunConfig, 'folder' | 'tools'> & { nativeRef: string }): RelayGate {
    return {
      gated: (method, params) => method === 'skills/list' || method === 'skills/extraRoots/set' || startsTurn(method, params),
      run: async (method, params, send, ended) => {
        if (method === 'skills/extraRoots/set') throw new Error(TERMINAL_ROOTS)
        const p = isRecord(params) ? params : {}
        if (method === 'skills/list') {
          const cwd = Array.isArray(p['cwds']) && typeof p['cwds'][0] === 'string' ? p['cwds'][0] : cfg.folder
          await this.withRoots(cwd === cfg.folder ? skillsFolder(cfg) : cwd, null, () => this.terminalAnswer(method, send), ended)
          return
        }
        const thread = p['threadId']
        // A call with no thread is the server's to refuse.
        if (typeof thread !== 'string') return void (await send())
        const folder = await this.threadFolder(thread, p, cfg, ended)
        // A turn it starts names no roots of Orbit's, so a run's folders reach the thread first (rootsInPlace); a steer
        // goes into a turn already running with its own.
        const session = method === 'turn/steer' ? undefined : [...this.sessions.values()].find((s) => s.threadId === thread)
        await this.underTurnRoots(
          folder,
          thread,
          async () => {
            if (session) await this.rootsInPlace(session, ended)
            return this.terminalAnswer(method, () => this.terminalTurn(thread, method, send))
          },
          ended,
        )
      },
    }
  }

  /**
   * Whose skills a turn the terminal starts on `thread` loads (terminalGate): the folder the call names (the first of
   * its `environments`, the turn's own, else its `cwd`), else the one Codex works in for the thread now (its selected
   * environment's, else its cwd: a turn's folder stays for the turns after it), read from Codex. Of a thread Orbit runs,
   * or the run's own, a tool-less run's load none (skillsFolder). A read Codex refuses refuses the turn.
   */
  private async threadFolder(thread: string, p: Record<string, unknown>, cfg: Pick<RunConfig, 'folder' | 'tools'> & { nativeRef: string }, ended: AbortSignal): Promise<string | null> {
    const env = Array.isArray(p['environments']) && isRecord(p['environments'][0]) ? p['environments'][0]['cwd'] : undefined
    const named = typeof env === 'string' ? env : p['cwd']
    let folder: string
    if (typeof named === 'string') folder = named
    else {
      // Within the call deadline; not asked, or given up, once the terminal went.
      const read = await this.readThread(thread, ended)
      // A turn that names none works in the thread's selected environment, as its turns before it did.
      folder = read.environments?.[0]?.cwd ?? read.cwd
    }
    const run = [...this.sessions.values()].find((s) => s.threadId === thread) ?? (thread === cfg.nativeRef ? cfg : null)
    return run ? skillsFolder({ folder, tools: run.tools }) : folder
  }

  /**
   * A relayed call's answer (`send`), within the call timeout. Past it, or once the terminal went after sending it, a
   * CallTimeoutError, as a call of Orbit's own: the turn may still land (landing). A call the terminal went before
   * sending throws at once (RelayEndedError).
   */
  private terminalAnswer<T>(method: string, send: () => Promise<T>): Promise<T> {
    const answer = send()
    const limit = this.opts.callTimeoutMs ?? CALL_TIMEOUT_MS
    const message = timeoutMessage(method, limit)
    return withDeadline(answer, limit, message).catch(() => {
      throw new CallTimeoutError(message)
    })
  }

  /** A terminal terminalLaunch opened on the thread ended: once none is left, no prompt there is a terminal's. */
  terminalEnded(nativeRef: string): void {
    const open = (this.terminalThreads.get(nativeRef) ?? 0) - 1
    if (open > 0) this.terminalThreads.set(nativeRef, open)
    else this.terminalThreads.delete(nativeRef)
  }

  /**
   * Read-only: the thread's turns on Orbit's own app-server, read a page at a time (threadTurns). Null for an unknown
   * thread. Each call has its own deadline (so its pending entry is dropped); the recovery cap (readHistoryCapped)
   * bounds the whole read once connected (connected).
   */
  async readHistory(nativeRef: string, signal?: AbortSignal, through?: string | number): Promise<ProviderHistory | null> {
    return this.readThreadHistory(nativeRef, signal, through)
  }

  /** The expected completed head only. A missing or moved head never falls back to replay. */
  readLatestTurn(nativeRef: string, turnId: string, signal?: AbortSignal): Promise<ProviderHistory | null> {
    return turnId ? this.readThreadHistory(nativeRef, signal, { latest: turnId }) : Promise.resolve(null)
  }

  private async readThreadHistory(nativeRef: string, signal?: AbortSignal, through?: string | number | { latest: string }): Promise<ProviderHistory | null> {
    const params: ThreadReadParams = { threadId: nativeRef, includeTurns: false }
    try {
      signal?.throwIfAborted()
      const rpc = await unlessAborted(this.connect(), signal)
      const ms = this.opts.historyTimeoutMs ?? HISTORY_READ_TIMEOUT_MS
      const res = (await this.request(rpc, 'thread/read', params, ms, signal)) as ThreadReadResponse
      const recorded = await this.threadTurns(rpc, nativeRef, res.thread.historyMode, ms, signal, through)
      if (typeof through === 'object' && !recorded.length) return null
      const thread = { ...res.thread, turns: recorded }
      const turns = thread.turns.map(historyTurn)
      // A thread another process runs (the Codex app, a terminal) is not loaded here, so its unfinished turn reads as
      // interrupted; its rollout says whether that turn really ended, and its latest step as the thread view shows it.
      // A turn in progress here is one Orbit runs, whose own events give its step.
      const elsewhere =
        turns.at(-1)?.status === 'interrupted' && thread.status.type === 'notLoaded' && thread.path !== null ? await rolloutOpenTurn(thread.path) : null
      const openElsewhere = elsewhere !== null
      const step = elsewhere?.step
      // The app-server keeps times in whole seconds.
      return {
        turns,
        lastActivityAt: lastActivity(thread),
        precision: 's',
        startedAt: isoFromSeconds(thread.createdAt),
        ...(thread.model ? { model: thread.model } : {}),
        ...(openElsewhere ? { openElsewhere } : {}),
        ...(step ? { step } : {}),
      }
    } catch (err) {
      if (err instanceof JsonRpcError && NO_THREAD_RE.test(err.message)) return null
      throw err
    }
  }

  /**
   * A thread's turns with their items, as thread/read with includeTurns gives them, read a page at a time (the turns,
   * then the thread's items, grouped by turn): a whole history in one message can pass the WebSocket's limit, and one
   * turn alone can too. The turns are listed again after the items; when a turn started or ended meanwhile, the read
   * is done again (up to SNAPSHOT_ATTEMPTS times), so a turn's status always matches its items.
   */
  private async threadTurns(
    rpc: JsonRpcClient, threadId: string, historyMode: Thread['historyMode'], ms: number,
    signal?: AbortSignal, through?: string | number | { latest: string },
  ): Promise<Turn[]> {
    // Keep the marked turn for the consumer's own comparison. With a time mark, include
    // the entire boundary second. A missing id falls back to a complete read.
    const latest = typeof through === 'object' ? through.latest : undefined
    const recent = through !== undefined
    const sortDirection = recent ? 'desc' : 'asc'
    // Legacy records have no thread/items/list. Ask for inline items only
    // on the first listing, then compare against a lightweight second read.
    const legacy = historyMode === 'legacy'
    const limit = latest ? 1 : legacy || recent ? 25 : TURNS_PAGE
    const listTurns = async (full = false) => {
      const page = (cursor: string | null) => {
        const params: ThreadTurnsListParams = { threadId, cursor, limit, sortDirection, itemsView: full ? 'full' : 'notLoaded' }
        return this.request(rpc, 'thread/turns/list', params, ms, signal) as Promise<ThreadTurnsListResponse>
      }
      return latest ? (await page(null)).data.slice(0, 1) : allPages('thread/turns/list', page, signal,
        (t) => typeof through === 'number' ? t.completedAt !== null && t.completedAt * 1000 < through : t.id === through)
    }
    for (let attempt = 1; ; attempt++) {
      const turns = await listTurns(legacy)
      if (latest && (turns[0]?.id !== latest || turns[0].status !== 'completed')) return []
      const items = new Map<string, ThreadItem[]>(turns.map((t) => [t.id, []]))
      const entries = legacy ? [] : await allPages('thread/items/list', (cursor) => {
        const params: ThreadItemsListParams = { threadId, cursor, limit: ITEMS_PAGE, sortDirection, ...(latest && { turnId: latest }) }
        return this.request(rpc, 'thread/items/list', params, ms, signal) as Promise<ThreadItemsListResponse>
      }, signal, recent ? (entry) => !items.has(entry.turnId) : undefined)
      if (legacy && turns.some(turn => turn.itemsView !== 'full')) throw new Error('Codex returned incomplete legacy history')
      if (latest && (legacy ? !turns[0]!.items.length : !entries.length || entries.some(entry => entry.turnId !== latest))) return []
      if (sameTurns(turns, await listTurns())) {
        if (legacy) return recent ? turns.reverse() : turns
        if (recent) {
          turns.reverse()
          entries.reverse()
        }
        for (const { turnId, item, startedAtMs, completedAtMs } of entries) {
          items.get(turnId)?.push({ ...item, startedAtMs: item.startedAtMs ?? startedAtMs, completedAtMs: item.completedAtMs ?? completedAtMs })
        }
        return turns.map((t) => ({ ...t, items: items.get(t.id)! }))
      }
      if (latest) return []
      if (attempt === SNAPSHOT_ATTEMPTS) throw new Error(`codex thread ${threadId} kept starting or ending turns while it was read; try again`)
    }
  }

  /**
   * A ChatGPT update can move the running server out of the signed app bundle. Before new work, let
   * ensureCodexServer recheck the process even if Orbit stayed open. Only let go of idle sessions:
   * the supervisor resumes them before sending. The server also checks for turns we cannot see.
   */
  private refreshServer(caller?: AbortSignal): Promise<void> | undefined {
    const conn = this.conn
    if (!conn?.link.binaryReplaced || !this.canCheckServer(conn)) return
    const checking = conn.binaryCheck ??= conn.link.binaryReplaced().finally(() => { delete conn.binaryCheck })
    return unlessAborted(checking, caller).then((replaced) => {
      assertNotStopped(caller)
      // Work may have arrived while the identity was read. Never drop another connection or a server now in use.
      if (replaced && this.canCheckServer(conn)) this.replaceIdleServer(conn, caller)
    }, (err: unknown) => {
      assertNotStopped(caller)
      throw err
    })
  }

  private canCheckServer(conn: Connection): boolean {
    // Opening a conversation caches a relay for its resume command. Only a terminal using it
    // (or an embedded terminal) needs the current connection to stay up.
    return this.conn === conn && conn.up && !conn.rpc.inFlight && !this.waitingBeforeSession && !this.resuming.size &&
      !this.turnStarts && !this.landings.size && !this.requests.size && !this.terminalThreads.size
  }

  private replaceIdleServer(conn: Connection, caller?: AbortSignal): void {
    for (const s of this.sessions.values()) {
      if (s.activeTurnId || s.starting || s.held || s.realtime || s.ownTurn || s.goalActive) return
      // A terminal can disconnect with its turn acknowledged before our turn/started arrives.
      if (s.terminalLandings) {
        for (const [turn, until] of s.terminalLandings) {
          if (until > Date.now()) return
          s.terminalLandings.delete(turn)
        }
      }
      if (this.opts.launchPending?.(s.runId, caller)) return
    }
    this.drop(conn)
    this.tellConnection(false)
  }

  /**
   * Starts a thread, or with cfg.forkFrom forks that thread into a new one (the app-server copies its history from
   * disk and never writes the original), then sends the first message as its first turn, or runs the Codex command it
   * calls.
   */
  async start(cfg: RunConfig, firstMessage: OutgoingMessage, signal?: AbortSignal): Promise<{ nativeRef: string }> {
    // A command is checked before the thread starts, so a /goal with no objective starts nothing.
    const command = firstMessage.command ? codexCommand(firstMessage.command) : null
    // A model on a route Orbit cannot take (OpenRouter with no key) is refused here, before any Codex call.
    const found = await this.modelRoute(cfg.model)
    const refresh = this.refreshServer(signal)
    if (refresh) await refresh
    const res = await this.beforeSession(
      signal,
      async () => {
        // Whether the server holds a shell key asks the connection: inside, so a Stop ends that wait too.
        const route = await this.keyCurrent(found)
        const settings = { ...(await this.startSettings(cfg)), ...(await this.threadServers(cfg)) }
        // Named on a fork even with no extras, so the child holds exactly the run's roots, never its parent's, whatever
        // a Codex version gives a fork that names none (0.173 gave it [cwd]).
        const runtimeWorkspaceRoots = rootsFor(cfg.folder, cfg.extraFolders ?? [])
        return cfg.forkFrom
          ? this.call<ThreadForkResponse>('thread/fork', routed({
              threadId: cfg.forkFrom, cwd: cfg.folder, model: cfg.model, runtimeWorkspaceRoots, excludeTurns: true, ...settings,
            } satisfies ThreadForkParams, route), firstMessage.beforeCreate)
          : this.call<ThreadStartResponse>('thread/start', routed({
              cwd: cfg.folder, model: cfg.model, ...(cfg.extraFolders?.length ? { runtimeWorkspaceRoots } : {}), ...settings,
            } satisfies ThreadStartParams, route), firstMessage.beforeCreate)
      },
      (late) => this.letGoLate(late.thread.id, cfg.runId),
    )
    const session = this.addSession(cfg, res.thread.id, codexTier(cfg.fast === true))
    this.rootsOwned.add(session.threadId)
    session.rootsSent = reportedExtras(cfg.folder, cfg.extraFolders ?? [], res)
    this.emit(cfg.runId, { type: 'run.started', nativeRef: session.threadId })
    this.checkTier(cfg, res.serviceTier)
    await (command ? this.runCommand(session, command, signal) : this.deliver(session, firstMessage, signal))
    return { nativeRef: session.threadId }
  }

  /**
   * A tool-less run (cfg.tools 'none') starts or resumes under the housekeeping lockdown, with the user's MCP servers
   * off (listed through the timed path, cached until config.toml changes); any other run gets its permission profile.
   */
  private async permissions(cfg: RunConfig, signal?: AbortSignal): Promise<Pick<ThreadStartParams, 'sandbox' | 'permissions' | 'approvalPolicy' | 'approvalsReviewer' | 'config'>> {
    if (cfg.tools !== 'none') return codexPermissions(cfg.permissionProfile, this.env)
    const rpc = await this.connect()
    signal?.throwIfAborted()
    const userServers = await this.userServers((m, p) => this.request(rpc, m, p), codexConfigPath(this.env))
    return codexLockdown(userServers)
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

  reportedFast(runId: string): boolean | undefined {
    const tier = this.sessions.get(runId)?.tier
    if (tier === codexTier(true)) return true
    if (tier === codexTier(false)) return false
    return undefined
  }

  /**
   * The run's turns from the next one run at this effort: Orbit's turn/start names it, and the live thread is told
   * (thread/settings/update) so a turn it starts itself, one a voice session delegates, runs at it too. A refusal
   * rejects and the session keeps its effort. With no live thread, a no-op: the next resume reads the run's. Null (a
   * switch to a model whose default the catalog does not know) names none from the next turn/start, so the thread's own
   * level stands: thread/settings/update has no way to name none, and a thread keeps its level across a model switch.
   * A switch to a model the catalog has a default for names that default instead (main's choiceForModel), so null is
   * rare.
   */
  setEffort(runId: string, effort: string | null, beforeWrite?: () => void): Promise<void> {
    if (effort !== null) return this.setLive(runId, 'effort', effort, beforeWrite)
    const session = this.sessions.get(runId)
    if (session) session.effort = null
    return Promise.resolve()
  }

  /**
   * The run's turns from the next one run on this model: Orbit's turn/start names it, and the live thread is told
   * (thread/settings/update), as for effort (setEffort). A refusal rejects and the session keeps its model. With no live
   * thread, a no-op: the next resume names the run's model.
   */
  setModel(runId: string, model: string, beforeWrite?: () => void): Promise<void> {
    return this.setLive(runId, 'model', model, beforeWrite)
  }

  /** Names `value` as the live thread's `field` from its next turn, and tells the thread; a refusal puts it back (setEffort, setModel). */
  private async setLive(runId: string, field: 'effort' | 'model', value: string, beforeWrite?: () => void): Promise<void> {
    const session = this.sessions.get(runId)
    if (!session || session[field] === value) return
    const before = session[field]
    session[field] = value
    try {
      await this.updateThread(session.threadId, { [field]: value }, beforeWrite)
    } catch (err) {
      if (session[field] === value) session[field] = before
      throw err
    }
  }

  /**
   * thread/resume takes no effort: a thread taken back at another than the run's is brought to it, so a turn it starts
   * itself (a voice delegation, before any turn/start of Orbit's) runs at it too. A run naming none leaves the thread's
   * own level, unless the run's catalog model does not take it (a thread left at another model's level): then the
   * level the catalog names for it (replacementEffort), or, on a model that takes none, the level as is, logged. Best
   * effort, logged: Orbit's own turn/start names the run's effort anyway, and a resume must not fail over it.
   */
  private async alignEffort(cfg: RunConfig & { nativeRef: string }, thread: string | null, signal?: AbortSignal): Promise<void> {
    let effort = cfg.effort
    if (!effort && thread !== null && findModel(cfg.model) && !effortsFor(cfg.model).includes(thread)) {
      effort = replacementEffort(cfg.model) ?? undefined
      // A routed model (OpenRouter's) picks its own effort per request: the thread's stored one is expected, not news.
      if (!effort && !modelRoute(cfg.model, 'codex')) console.warn(`[orbit] codex thread ${cfg.nativeRef} keeps effort ${thread}: ${cfg.model} takes no effort`)
    }
    try {
      if (!effort || thread === effort) return
      await this.updateThread(cfg.nativeRef, { effort }, () => signal?.throwIfAborted())
    } catch (err) {
      if (signal?.aborted) return
      console.warn(`[orbit] could not set the effort of codex thread ${cfg.nativeRef} to ${effort ?? 'its model default'}: ${errorMessage(err)}`)
    }
  }

  /** Sets the live thread's defaults for its turns from the next, however they start (thread/settings/update). */
  private async updateThread(threadId: string, change: Pick<ThreadSettingsUpdateParams, 'effort' | 'model' | 'approvalsReviewer'>, beforeWrite?: () => void): Promise<void> {
    await this.call('thread/settings/update', { threadId, ...change } satisfies ThreadSettingsUpdateParams, beforeWrite)
  }

  /** A run that asked for fast mode on a thread Codex does not run on the priority tier hears it runs at standard speed. */
  private checkTier(cfg: RunConfig, tier: string | null): void {
    if (cfg.fast && tier !== codexTier(true)) this.emit(cfg.runId, { type: 'speed.standard', message: CODEX_FAST_DECLINED })
  }

  /**
   * Refuses, before the supervisor records anything, a Codex command it cannot run as given: a /goal with no objective,
   * or any of them with attached files (none of their methods takes input items, so the files would be dropped).
   */
  checkMessage(message: UserMessage): void {
    if (!message.command) return
    if (codexCommand(message.command) && message.images.length) throw new Error(`/${message.command.name} takes no attached files`)
  }

  /** Runs a Codex command (CODEX_COMMANDS) the message calls; any other message, a skill's included, goes as a turn. */
  async send(runId: string, message: OutgoingMessage, signal?: AbortSignal, onNewTurn?: () => UserMessage): Promise<void> {
    const session = this.sessions.get(runId)
    if (!session) throw new Error(`No live Codex session for run ${runId}`)
    const command = message.command ? codexCommand(message.command) : null
    return command ? this.runCommand(session, command, signal) : this.deliver(session, message, signal, onNewTurn)
  }

  canSteer(runId: string, threadId: string, turnId: string): boolean {
    const session = this.sessions.get(runId)
    const conn = this.conn
    return !!turnId && !!conn?.up && !conn.gone && !conn.rpc.closed && !conn.noSteer &&
      session?.threadId === threadId && this.threadToRun.get(threadId) === runId &&
      !session.held && session.activeTurnId === turnId
  }

  /** Sends mobile text into the named turn on its owning connection and returns its native acknowledgement. */
  async steerCurrentTurn(runId: string, params: TurnSteerParams, current: () => boolean): Promise<TurnSteerResponse | undefined> {
    const { threadId, expectedTurnId, input } = params
    if (!this.canSteer(runId, threadId, expectedTurnId)) return
    const conn = this.conn!
    const session = this.sessions.get(runId)!
    const [item] = input
    if (input.length !== 1 || item?.type !== 'text' || !item.text.trim() || item.text_elements.length) {
      throw new Error('Strict Codex steering requires plain text')
    }
    const stale = new Error('The Codex turn is no longer available for steering')
    const live = () => this.conn === conn && this.sessions.get(runId) === session && this.canSteer(runId, threadId, expectedTurnId)
    const assertCurrent = () => { if (!current() || !live()) throw stale }
    let writing = false
    try {
      return await this.withRoots(skillsFolder(session), threadId, (roots) => {
        assertCurrent()
        return this.landing(threadId, roots, async () => {
          try {
            const ack = await this.sendPrompt<TurnSteerResponse>(session, 'turn/steer', { threadId, expectedTurnId, input }, () => {
              assertCurrent()
              writing = true
            })
            if (ack?.turnId !== expectedTurnId) throw new Error('Codex did not acknowledge the expected turn')
            return ack
          } catch (err) {
            if (writing && err instanceof JsonRpcError) {
              if (isMissingMethod(err)) {
                conn.noSteer = true
                return
              }
              if (/^(?:no active turn to steer$|expected active turn id .+ but found |cannot steer a (?:review|compact) turn$)/.test(err.message)) return
            }
            throw err
          }
        })
      }, undefined, assertCurrent)
    } catch (err) {
      if (err === stale || (!writing && !live())) return
      throw err
    }
  }

  /**
   * A message as a turn under the session's roots (withRoots): steers the running turn, else starts one. A message that
   * calls or names skills leads with their inputs (skillInputs), each path as skills/list reports it once the roots are set (the canonical
   * one, the only one Codex loads), so the skill is the one its folder has now. A Stop since the send began (`signal`
   * aborted) keeps it from the thread (StoppedBeforeSendError).
   */
  private async deliver(session: Session, message: OutgoingMessage, signal?: AbortSignal, onNewTurn?: () => UserMessage): Promise<void> {
    // A turn Codex is about to run for a command it just answered: the message steers into it once it starts.
    if (session.ownTurn && !session.activeTurnId) await waitAtMost(session.ownTurn.started, this.opts.ownTurnTimeoutMs ?? OWN_TURN_MS)
    return this.withRoots(skillsFolder(session), session.threadId, async (roots) => {
      const skills = await this.skillInputs(session.folder, message)
      // Only a new turn gets a new delegation budget, including a steer that lost the race with completion.
      const begin = () => this.startTurn(session, [...skills, ...userInput(onNewTurn?.() ?? message)], signal, message.beforeWrite, message.requestId)
      // A Stop while the skills were prepared or the lock waited, or the session let go (stop): the message never
      // reaches the thread.
      this.assertStillSending(session, signal)
      const turnId = session.activeTurnId
      if (!turnId) return this.landing(session.threadId, roots, begin)
      if (message.beforeWrite) throw new Error('The worker already has an active turn. Wait for it to finish.')
      try {
        await this.landing(session.threadId, roots, () => this.sendPrompt(session, 'turn/steer', { threadId: session.threadId, expectedTurnId: turnId, input: [...skills, ...userInput(message)] }))
      } catch (err) {
        // Codex refused the steer because the turn finished between our check and the steer, so the message starts the
        // next turn. A steer that timed out may still land: it fails, rather than risk sending the message twice.
        const refused = err instanceof JsonRpcError
        if (refused && session.activeTurnId !== turnId && this.sessions.get(session.runId) === session) {
          // A Stop that came while the steer was answered: the message starts no turn after it.
          this.assertStillSending(session, signal)
          return this.landing(session.threadId, roots, begin)
        }
        throw err
      }
    })
  }

  /** `send`, a call that starts or steers a turn on `thread`, under `folder`'s roots (withRoots), afloat until it lands (landing). */
  private underTurnRoots<T>(folder: string | null, thread: string, send: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.withRoots(folder, thread, (roots) => this.landing(thread, roots, send), signal)
  }

  /**
   * Makes `send`, a call under the roots lock (with `roots`) that starts or steers a turn. One that passes its deadline
   * may still land: it stays afloat until the thread says the turn landed (turn/started, turn/completed), at most
   * LANDING_MS, and meanwhile withRoots sets no other roots and sends nothing more on its thread. Then its roots are
   * set again next time (the lock holder cannot know what the server has).
   */
  private async landing<T>(threadId: string, roots: string, send: () => Promise<T>): Promise<T> {
    let land!: () => void
    const told = new Promise<void>((r) => (land = r))
    const landing: Landing = { roots, land }
    const forget = () => {
      if (this.landings.get(threadId) === landing) this.landings.delete(threadId)
    }
    this.landings.set(threadId, landing)
    try {
      return await send()
    } catch (err) {
      const conn = this.conn
      if (err instanceof CallTimeoutError && conn && !conn.gone) {
        landing.afloat = waitAtMost(told, this.opts.landingTimeoutMs ?? LANDING_MS).then(() => {
          forget()
          // Every turn afloat shares these roots (no others are set meanwhile): once the last lands, they are set again.
          if (![...this.landings.values()].some((l) => l.afloat)) conn.roots = undefined
        })
        err.afloat = landing.afloat
      }
      throw err
    } finally {
      if (!landing.afloat) forget()
    }
  }

  /** The thread says a turn landed (started or ended): a call waiting to hear it goes on. */
  private landed(threadId: string): void {
    this.landings.get(threadId)?.land()
  }

  /**
   * Runs `fn` with `folder`'s skills as the app-server's extra roots. The folder's injection is refreshed first (within
   * the call deadline). extraRoots is one list for the whole server, last write wins, so under one adapter-wide lock
   * skills/extraRoots/set names it, unless this connection set those roots last, and `fn` makes the call that needs
   * it (turn/start, turn/steer, skills/list, a command that starts a turn); the lock is held only for those, and
   * released once that call is answered, fails or passes its deadline. A running turn keeps the skills it started with
   * when the roots change. With no folder (a tool-less run) the roots are set to none, so its turn loads no other
   * folder's skills.
   *
   * A turn still afloat (landing) holds its roots without the lock: a call that needs the same roots goes on at once;
   * one that needs others, or is on that turn's `thread` (whose next message must follow it), waits outside the lock
   * for it to land, and a `/` menu list (no thread) that needs others fails at once (ROOTS_LANDING), so the catalog
   * lists from disk. A call whose own turn passed its deadline fails once that turn landed, as before (landing).
   */
  private async withRoots<T>(folder: string | null, thread: string | null, fn: (roots: string) => Promise<T>, signal?: AbortSignal, assertCurrent?: () => void): Promise<T> {
    const injected = folder === null ? null : await this.injected(folder)
    const extraRoots = injected ? [injected.dir] : []
    const roots = JSON.stringify(extraRoots)
    // A Codex with no skill roots can set none, and so has none another folder set: a turn with no foreign skills to
    // load (a tool-less one too) goes on; one with some cannot load them, and says why.
    const noRoots = () => {
      if (injected?.skills.length) throw new Error(NO_SKILL_ROOTS)
    }
    for (;;) {
      const held = await this.rootsLock('roots', async (): Promise<{ value: T } | { wait: Promise<unknown> }> => {
        // Its caller let go while the lock waited (a terminal that closed, a quit): nothing is connected or set for it.
        signal?.throwIfAborted()
        assertCurrent?.()
        await this.connect()
        assertCurrent?.()
        const conn = this.conn!
        const waits = [...this.landings]
          .filter(([t, l]) => l.afloat && (t === thread || (!conn.noRoots && l.roots !== roots)))
          .map(([, l]) => l.afloat)
        if (waits.length) {
          if (thread === null) throw new Error(ROOTS_LANDING)
          return { wait: Promise.race(waits) }
        }
        if (conn.noRoots) noRoots()
        else if (conn.roots !== roots) {
          try {
            await this.call('skills/extraRoots/set', { extraRoots } satisfies SkillsExtraRootsSetParams, () => {
              assertCurrent?.()
              // A set that fails or times out may still have been applied, so the next call sets again.
              conn.roots = undefined
            })
            conn.roots = roots
          } catch (err) {
            if (!(err instanceof JsonRpcError && isMissingMethod(err))) throw err
            conn.noRoots = true
            noRoots()
          }
        }
        return { value: await fn(roots) }
      }).catch(async (err: unknown) => {
        // Its own turn may still land: the call fails once it did, as the lock holder did before.
        if (err instanceof CallTimeoutError && err.afloat) await err.afloat
        throw err
      })
      if ('value' in held) return held.value
      await held.wait
    }
  }

  /** The folder's injection, brought up to date within the call deadline: its folder and the skills in it. */
  private injected(folder: string): Promise<{ dir: string; skills: readonly unknown[] }> {
    const ms = this.opts.callTimeoutMs ?? CALL_TIMEOUT_MS
    return withDeadline(this.opts.injectSkills(folder), ms, `Orbit could not prepare the skills for ${folder} within ${ms} ms`)
  }

  /** The folder's enabled skills as the app-server lists them now (rescanned from disk). */
  private async listSkills(folder: string): Promise<SkillMetadata[]> {
    const params: SkillsListParams = { cwds: [folder], forceReload: true }
    const res = await this.call<SkillsListResponse>('skills/list', params)
    return res.data.flatMap((entry) => entry.skills).filter((skill) => skill.enabled)
  }

  /**
   * Refuses a message whose send a Stop came to (its signal aborted: StoppedBeforeSendError), or whose session was let
   * go meanwhile (stop, as Tasks does on a timeout or quit, gives no signal; or its app-server went): it never reaches
   * the thread, and the send fails.
   */
  private assertStillSending(session: Session, signal?: AbortSignal): void {
    assertNotStopped(signal)
    if (this.sessions.get(session.runId) !== session) throw new Error(`The Codex session for run ${session.runId} ended before the message was sent`)
  }

  /**
   * The skill inputs a turn leads with: the skill the message calls (message.command), then each other skill a `/name`
   * in Chad's words names (message.mentions, read before any context joined the text), in order, once each. Codex loads
   * only a skill handed to it as an input, so a skill named mid-prompt needs one too. Rejects when the called skill is
   * gone (removed or renamed since the menu listed it); a `/name` that names no skill is plain text (a path or a word).
   * Of two skills with one name, the first listed, as the menu shows it. A message with no candidate lists nothing.
   */
  private async skillInputs(folder: string, message: UserMessage): Promise<UserInput[]> {
    const called = message.command?.name
    const names = new Set([...(called ? [called] : []), ...(message.mentions ?? [])])
    if (!names.size) return []
    let skills: SkillMetadata[]
    try {
      skills = await this.listSkills(folder)
    } catch (err) {
      // A message that calls no skill is text that may name one: it is never held back by a list that failed (its
      // `/word`s may be paths). Said so, and it goes without skill inputs.
      if (called) throw err
      console.warn(`[orbit] codex did not list the skills for ${folder}, so /names in the message go as text: ${errorMessage(err)}`)
      return []
    }
    const paths = new Map<string, string>()
    for (const s of skills) if (!paths.has(s.name)) paths.set(s.name, s.path)
    if (called && !paths.has(called)) throw new Error(`The skill ${called} is no longer available`)
    return [...names].flatMap((name): UserInput[] => {
      const path = paths.get(name)
      return path ? [{ type: 'skill', name, path }] : []
    })
  }

  /**
   * Runs a Codex command on the session's thread. Orbit marks the run running when it sends, and only a turn's end
   * settles it, so a command that runs no turn of its own ends here: Codex runs one for /review (its answer names it,
   * and it becomes the run's running turn, like one Orbit starts), /compact and a goal set active on an idle thread
   * (answered first, then turn/started and turn/completed, seen live on codex 0.173), and none for /goal clear or a
   * goal set that is not active. A turn already running ends the send itself.
   */
  private async runCommand(session: Session, command: (threadId: string) => CommandCall, signal?: AbortSignal): Promise<void> {
    const { method, params, after } = command(session.threadId)
    const turns = startsTurn(method, params)
    const send = async () => {
      // Its turn names no roots, so the run's folders reach the thread first (rootsInPlace).
      if (turns) await this.rootsInPlace(session, signal)
      // A Stop while the skills were prepared, the lock or the folders waited, or the session let go (stop): the
      // command never reaches the thread.
      this.assertStillSending(session, signal)
      return this.call(method, params)
    }
    const res = await (turns ? this.underTurnRoots(skillsFolder(session), session.threadId, send) : send())
    if (method === 'thread/goal/clear') this.goalSettled(session)
    const turn = after?.(res) ?? null
    // Codex runs a turn of its own for it, answered first: until it starts, a message sent waits to steer into it.
    if (turn === 'own' && !session.activeTurnId) this.expectOwnTurn(session)
    if (turn !== null && turn !== 'own') {
      if (!session.finishedTurns.has(turn.follow) && !session.interruptedTurns.has(turn.follow)) this.setActiveTurn(session, turn.follow)
      return
    }
    if (turn === 'own' || session.activeTurnId !== null || session.starting > 0) return
    this.emit(session.runId, { type: 'turn.started' })
    this.emit(session.runId, { type: 'turn.completed' })
  }

  /** The live run's commands: its folder's skills as Codex lists them under the run's roots, then Orbit's Codex commands. Null with no live session. */
  async commands(runId: string): Promise<ReportedCommand[] | null> {
    const session = this.sessions.get(runId)
    return session ? this.listCommands(session.folder, skillsFolder(session)) : null
  }

  /** A folder's commands with no session: Codex's server is always up, so it lists them as for a live run ('' : no folder known). */
  folderCommands(folder: string): Promise<ReportedCommand[]> {
    return this.listCommands(folder, folder || null)
  }

  /** A skills rescan only sees plugins the server already knows. Reconcile outside the roots lock so
   * that a marketplace request never holds up another folder's turn. Concurrent menus share the request. */
  readonly refreshPlugins = joinInFlight(async () => {
    try {
      await this.call('plugin/reconcile', { reason: 'command_list' } satisfies PluginReconcileParams)
    } catch (err) {
      // An older or offline server can still list the skills it already has.
      if (!(err instanceof JsonRpcError && isMissingMethod(err))) console.warn(`[orbit] Could not refresh Codex plugins: ${errorMessage(err)}`)
    }
  })

  /**
   * The folder's skills (under `roots`' extra roots) then CODEX_COMMANDS, which win a name both have, as send does.
   * With no folder known CODEX_COMMANDS are listed alone; a failed skills/list fails the list, so the catalog falls back
   * to the skills on disk (its list would otherwise drop them all).
   */
  private async listCommands(folder: string, roots: string | null): Promise<ReportedCommand[]> {
    const listed = folder ? await this.withRoots(roots, null, () => this.listSkills(folder)) : []
    const own = new Set(CODEX_COMMANDS.map((c) => c.name))
    return [...listed.filter((s) => !own.has(s.name)).map(({ name, description }) => ({ name, description })), ...CODEX_COMMANDS]
  }

  /**
   * `fn`, the part of a start or resume before its run has a session, ended at once with StoppedBeforeSendError when
   * `signal` (the send's, which a Stop aborts) aborts first. Orbit puts no time limit on the server's start, so a Stop
   * is what ends a wait on one that never answers. What `fn` still does goes on unawaited: the server is every run's.
   * Should it still give a thread, no session takes it: `late` lets it go. And once no start or resume waits on a
   * connection still being made, that ends too, so the next start begins afresh rather than wait on it; a read waiting
   * on it with no run (a usage or model list read) fails then, having waited on the same codex, and reads again on its
   * own next pass.
   */
  private async beforeSession<T>(signal: AbortSignal | undefined, fn: () => Promise<T>, late: (result: T) => void): Promise<T> {
    const work = fn()
    this.waitingBeforeSession++
    let waiting = true
    const leave = () => {
      if (waiting) this.waitingBeforeSession--
      waiting = false
    }
    try {
      return await unlessAborted(work, signal, () => {
        leave()
        work.then(late, () => {})
        if (this.conn?.making && this.waitingBeforeSession === 0) this.drop(this.conn)
      })
    } catch (err) {
      throw signal?.aborted && err === signal.reason ? new StoppedBeforeSendError() : err
    } finally {
      leave()
    }
  }

  /** A thread a run stopped before its session existed: what it sends is dropped, and Orbit unsubscribes from it. */
  private letGoLate(threadId: string, runId: string): void {
    if (this.sessions.get(runId)?.threadId === threadId) return
    this.abandoned.add(threadId)
    this.unsubscribe(threadId)
  }

  /** Reuse a live session on the current server, and share any resume already in progress. */
  async resume(cfg: RunConfig & { nativeRef: string }, signal?: AbortSignal, beforeResume?: () => void): Promise<void> {
    const refresh = this.refreshServer(signal)
    if (refresh) await refresh
    const pending = this.resuming.get(cfg.runId)
    if (pending) {
      await pending
      // The list this resume was given, which may be newer than the one the resume out was given; a foldersChanged
      // while that was out found no session to tell, so the thread gets it now.
      const session = this.sessions.get(cfg.runId)
      if (session) {
        this.takeFolders(session, cfg)
        this.applyRoots(session)
      }
      return
    }
    const live = this.sessions.get(cfg.runId)
    if (live) {
      // A reattached thread takes no new turn on a route Orbit cannot take now (no key, or a shell key its server lacks).
      if (live.keyUnchecked) {
        await this.keyCurrent(await this.resumeRoute(cfg))
        live.keyUnchecked = false
      }
      return this.takeFolders(live, cfg)
    }
    const resumed = this.resumeThread(cfg, signal, beforeResume).finally(() => this.resuming.delete(cfg.runId))
    this.resuming.set(cfg.runId, resumed)
    return resumed
  }

  private async resumeThread(cfg: RunConfig & { nativeRef: string }, signal?: AbortSignal, beforeResume?: () => void): Promise<void> {
    const pending: { session?: Session } = {}
    let res: ThreadResumeResponse
    try {
      res = await this.beforeSession(
        signal,
        async () => {
          const resumed = await this.call<ThreadResumeResponse>('thread/resume', await this.resumeParams(cfg, true, true), () => {
            signal?.throwIfAborted()
            beforeResume?.()
            if (this.sessions.has(cfg.runId)) return
            // Codex may redeliver a pending request in the same read as the resume reply.
            pending.session = this.addSession(cfg, cfg.nativeRef, resumedTier(cfg))
            pending.session.held = []
          })
          await this.alignEffort(cfg, resumed.reasoningEffort)
          return resumed
        },
        () => this.letGoLate(cfg.nativeRef, cfg.runId),
      )
    } catch (err) {
      if (pending.session) this.dropSession(pending.session)
      throw err
    }
    const session = pending.session
    if (!session || this.sessions.get(cfg.runId) !== session) return
    if (!session.tier) session.tier = res.serviceTier ?? null
    this.resumedRoots(session, cfg, res)
    this.checkTier(cfg, res.serviceTier)
    const active = res.thread.status?.type === 'active'
    if (active && this.opts.mcpProgress) session.resumingMcp = new McpProgress(() => {})
    this.releaseHeld(session)
    this.applyRoots(session)
    this.readGoal(session)
    // Stop releases this send even if Codex has not acknowledged the settings change yet.
    const updates = Promise.all([
      this.alignThreadReviewer(session, res.approvalsReviewer),
      this.syncActiveTurn(session, active, signal),
    ])
    try {
      await unlessAborted(updates, signal)
    } catch (err) {
      assertNotStopped(signal)
      throw err
    } finally {
      delete session.resumingMcp
    }
  }

  /** Stop can take over the lookup. It must not cancel the separate repair of the thread default. */
  private async syncActiveTurn(session: Session, findTurn = false, signal?: AbortSignal): Promise<void> {
    if (findTurn && !session.activeTurnId && (session.reviewer || session.resumingMcp)) {
      const cancel = new AbortController()
      const result = this.runningTurn(session.threadId, cancel.signal)
      session.resumeTurnLookup = { cancel, result }
      try {
        const id = await result
        if (this.sessions.get(session.runId) !== session || session.resumeTurnLookup?.result !== result || signal?.aborted) return
        if (id && !session.activeTurnId && !session.finishedTurns.has(id) && !session.interruptedTurns.has(id)) {
          this.setActiveTurn(session, id)
        }
      } catch {
        if (session.resumeTurnLookup?.result !== result || signal?.aborted) return
        if (session.reviewer) this.reviewerUpdateMissed(session)
      } finally {
        delete session.resumeTurnLookup
      }
    }
    const { threadId, activeTurnId: turnId } = session
    if (!session.reviewer || !turnId || this.sessions.get(session.runId) !== session) return
    const params: TurnSettingsUpdateParams = { threadId, turnId, approvalsReviewer: session.reviewer }
    try {
      await this.call('turn/settings/update', params)
    } catch {
      if (session.activeTurnId === turnId) this.reviewerUpdateMissed(session)
    }
  }

  /**
   * A resumed thread's roots as it reports them (reportedExtras), and whether Orbit decides them: on a run whose extra
   * folders Orbit decided, even as none (every run Orbit started, and one taken over once Chad set them: configFor
   * names them then, from the stored Run.extraFoldersSet, so the decision outlives a restart). A thread still holding
   * folders since removed is then narrowed at once (applyRoots), or by its next turn/start.
   */
  private resumedRoots(session: Session, cfg: RunConfig, res: ThreadResumeResponse): void {
    session.rootsSent = reportedExtras(cfg.folder, cfg.extraFolders ?? [], res)
    if (cfg.extraFolders !== undefined) this.rootsOwned.add(session.threadId)
  }

  /**
   * The route a resumed thread is given: its model's, when the thread was made on that route's model provider. A thread
   * on the same model id under a provider of its own (OpenRouter set up in the user's Codex config, a session Orbit
   * takes over) keeps that provider and its key, never Orbit's.
   */
  private async resumeRoute(cfg: RunConfig & { nativeRef: string }, signal?: AbortSignal): Promise<CodexRoute | undefined> {
    if (!modelRoute(cfg.model, 'codex')) return undefined
    const thread = await this.readThread(cfg.nativeRef, signal)
    return thread.modelProvider === OPENROUTER_PROVIDER_ID ? this.modelRoute(cfg.model) : undefined
  }

  /** The thread as Codex has it, without its turns, within the call deadline (given up once `ended` aborts). */
  private async readThread(threadId: string, ended?: AbortSignal): Promise<Thread> {
    const read: ThreadReadParams = { threadId, includeTurns: false }
    return ((await this.request(await this.connect(), 'thread/read', read, this.opts.callTimeoutMs ?? CALL_TIMEOUT_MS, ended)) as ThreadReadResponse).thread
  }

  /** `newWork`: a resume to send on (keyCurrent), not a reattach to turns already running. */
  private async resumeParams(cfg: RunConfig & { nativeRef: string }, excludeTurns: boolean, newWork: boolean, signal?: AbortSignal): Promise<ThreadResumeParams> {
    const tier = resumedTier(cfg)
    // A routed thread names its provider on every resume: Codex holds no provider config for it otherwise.
    // A reattach takes back turns already running on the server, which holds their provider: no key is asked for then.
    const found = newWork ? await this.resumeRoute(cfg) : await this.resumeRoute(cfg, signal).catch(noKeyIsNoRoute)
    signal?.throwIfAborted()
    const route = newWork ? await this.keyCurrent(found) : found
    return routed({
      threadId: cfg.nativeRef,
      cwd: cfg.folder,
      model: cfg.model,
      ...resumeRoots(cfg),
      excludeTurns,
      // A run that names its speed (cfg.fast) names its tier on resume. An omitted speed leaves the thread's tier alone.
      ...(tier !== null ? { serviceTier: tier } : {}),
      ...(await this.permissions(cfg, signal)),
      ...(await this.threadServers(cfg, signal)),
    }, route)
  }

  /**
   * The thread's own MCP servers (`config.mcp_servers`, merged over the user's), given to a new thread, a fork (which
   * would otherwise keep its source's) and every resume alike:
   * - Orbit's session tools for a run with tools, so a thread always calls them as its own run. A call may take as long
   *   as CALL_LIMIT_S allows, past Codex's default tool timeout: a start waits for its side session's CLI to start, and a
   *   wait for its turn to end.
   * - With Chrome off for the run (cfg.chrome false), the ChatGPT browser runtime without Chrome (chromeOffServers, from
   *   the config as the run's folder sees it). Chrome on or unset leaves the user's runtime as it is. A change of the
   *   setting reaches a thread when Orbit next starts or takes it up, as the session tools do. A failed read fails the
   *   start rather than give a thread Chrome it was set not to have.
   */
  private async threadServers(cfg: RunConfig, signal?: AbortSignal): Promise<Pick<ThreadStartParams, 'config'>> {
    const tools = sessionToolsFor(cfg, 'codex')
    const servers: Record<string, JsonValue> = {}
    if (tools) servers[SESSION_TOOLS_SERVER] = { ...tools, tool_timeout_sec: CALL_LIMIT_S.codex }
    if (cfg.tools !== 'none' && cfg.chrome === false) {
      signal?.throwIfAborted()
      const read = await this.call<ConfigReadResponse>('config/read', { cwd: cfg.folder } satisfies ConfigReadParams, () => signal?.throwIfAborted())
      Object.assign(servers, chromeOffServers(read.config))
    }
    return Object.keys(servers).length > 0 ? { config: { mcp_servers: servers } } : {}
  }

  /**
   * At launch, takes back a run whose turn went on in Orbit's app-server while Orbit was closed: resumes its thread with
   * its turns, and emits as ordinary events the items of its latest turns that Orbit has not stored (by item id), with
   * turn.completed for a turn that already ended, so one that finished meanwhile lands with its final message. A turn
   * still running becomes the run's active turn again, and what the thread streams after the resume follows the
   * replayed items. 'none' for a thread the server does not know, or whose last turn reads interrupted (the server that
   * ran it is gone): those are reconciled from the record instead. A run already live here is 'attached' as it is.
   * Once `signal` aborts, the run's session goes, what its thread sent meanwhile is dropped, and a resume answered late
   * unsubscribes from the thread: 'none'.
   */
  async reattach(cfg: RunConfig & { nativeRef: string }, signal?: AbortSignal): Promise<ReattachResult> {
    const { storedItemIds: readStored, lastUserTurn: readLastUser } = this.opts
    if (!readStored || !readLastUser) {
      throw new Error(
        "Codex reattach needs the run's stored item ids and last user message (the storedItemIds and lastUserTurn options) to emit each item once, for the send it answers",
      )
    }
    if (signal?.aborted) return 'none'
    if (this.resuming.has(cfg.runId)) await this.resuming.get(cfg.runId)
    if (signal?.aborted) return 'none'
    if (this.sessions.has(cfg.runId)) return 'attached'
    const stored = new Set(readStored(cfg.runId))
    const sent = readLastUser(cfg.runId)
    // Registered before the resume, so what the thread sends right behind its answer (a pending request sent again,
    // the running turn's next items) is routed, and held until the replay is out.
    const session = this.addSession(cfg, cfg.nativeRef, resumedTier(cfg))
    session.held = []
    session.keyUnchecked = true
    const abandon = () => {
      if (this.dropSession(session)) this.abandoned.add(session.threadId)
    }
    signal?.addEventListener('abort', abandon, { once: true })
    let subscribed: JsonRpcClient | undefined
    let attached = false
    try {
      const params = await this.resumeParams(cfg, true, false, signal)
      signal?.throwIfAborted()
      const rpc = await unlessAborted(this.connect(), signal)
      signal?.throwIfAborted()
      // A resume already sent may subscribe even after cancellation. Keep its reply for cleanup,
      // but read no history once abandoned. Only this connection owns that subscription.
      subscribed = rpc
      const res = await this.callOn<ThreadResumeResponse>(rpc, 'thread/resume', params).catch((err: unknown) => {
        // A timeout drops the reply, but the server may still have subscribed us.
        if (!(err instanceof CallTimeoutError)) subscribed = undefined
        throw err
      })
      const turns = await this.threadTurns(rpc, cfg.nativeRef, res.thread.historyMode, this.opts.callTimeoutMs ?? CALL_TIMEOUT_MS, signal)
      signal?.throwIfAborted()
      if (cfg.fast === undefined) session.tier = res.serviceTier ?? null
      this.resumedRoots(session, cfg, res)
      await unlessAborted(this.alignEffort(cfg, res.reasoningEffort, signal), signal)
      signal?.throwIfAborted()
      if (this.sessions.get(cfg.runId) !== session) return 'none'
      const result = this.replay(session, turns, stored, sent)
      if (result === 'none') return 'none'
      this.releaseHeld(session)
      this.applyRoots(session)
      this.readGoal(session)
      // A stalled optional settings call must not time out the reattach and drop its pending requests.
      void this.alignThreadReviewer(session, res.approvalsReviewer)
      void this.syncActiveTurn(session)
      attached = true
      return result
    } catch (err) {
      if (signal?.aborted || (err instanceof JsonRpcError && NO_THREAD_RE.test(err.message))) return 'none'
      throw err
    } finally {
      signal?.removeEventListener('abort', abandon)
      if (!attached) {
        abandon()
        if (subscribed && this.abandoned.has(cfg.nativeRef)) this.unsubscribe(cfg.nativeRef, subscribed)
      }
    }
  }

  private releaseHeld(session: Session): void {
    // Only a successful resume replaces old cards. Clear them before delivering the new connection's requests.
    this.emit(session.runId, { type: 'request.connectorReset' })
    const held = session.held
    session.held = null
    for (const handle of held ?? []) handle()
  }

  private async runningTurn(threadId: string, signal?: AbortSignal): Promise<string | undefined> {
    const params: ThreadTurnsListParams = { threadId, limit: 1, itemsView: 'notLoaded' }
    const response = await this.request(await this.connect(), 'thread/turns/list', params, undefined, signal) as ThreadTurnsListResponse
    const [turn] = response.data
    return turn?.status === 'inProgress' ? turn.id : undefined
  }

  /** A loaded thread can keep its old reviewer on resume, including for turns Codex starts itself. */
  private async alignThreadReviewer(session: Session, current: ThreadResumeResponse['approvalsReviewer']): Promise<void> {
    const { threadId, reviewer } = session
    if (!reviewer || !current || current === reviewer || this.sessions.get(session.runId) !== session) return
    try {
      await this.updateThread(threadId, { approvalsReviewer: reviewer })
    } catch {
      if (this.sessions.get(session.runId) === session) {
        this.emit(session.runId, { type: 'notice', message: 'Codex could not update the default approval reviewer for this session.' })
      }
    }
  }

  private reviewerUpdateMissed(session: Session): void {
    if (this.sessions.get(session.runId) !== session) return
    this.emit(session.runId, { type: 'notice', message: 'Codex could not update the approval reviewer for this running turn.' })
  }

  /** Ends Orbit's subscription to a thread no run here takes, best effort. */
  private unsubscribe(threadId: string, rpc?: JsonRpcClient): void {
    const params: ThreadUnsubscribeParams = { threadId }
    const client = rpc ?? this.conn?.rpc
    if (!client || client.closed) return
    this.request(client, 'thread/unsubscribe', params, this.opts.callTimeoutMs ?? CALL_TIMEOUT_MS).catch((err: unknown) =>
      console.warn(`[orbit] could not unsubscribe from codex thread ${threadId}: ${errorMessage(err)}`),
    )
  }

  /**
   * Emits the turns Orbit has not fully stored: from the turn it last stored an item or the start of (with none stored,
   * Orbit quit before its last turn showed anything, so that turn), the starts and items it lacks, and each turn's end
   * it did not see. 'none' when a finished last turn does not carry `sent`, Orbit's last stored user message, or
   * ended before Orbit stored it: Orbit stores a message before it resumes and sends it, so one it quit in between
   * never reached the thread, and the turn before it (which may carry the same text, sent twice) must not read as its
   * answer.
   */
  private replay(session: Session, turns: Turn[], stored: Set<string>, sent: Pick<StoredTurn, 'lastUserText' | 'lastUserAt'>): ReattachResult {
    const latest = turns.at(-1)
    if (!latest || latest.status === 'interrupted') return 'none'
    const text = sent.lastUserText
    if (latest.status !== 'inProgress' && text !== null && (!carries(latest, text, stored) || endedBefore(latest, sent.lastUserAt))) return 'none'
    const found = turns.findLastIndex((t) => stored.has(t.id) || t.items.some((item) => stored.has(item.id)))
    session.seen = new Set(stored)
    // What happened while Orbit was closed, stored now: marked replayed (NormalizedEvent).
    const emit = (e: NormalizedEvent) => this.emit(session.runId, { ...e, replayed: true })
    for (const [i, turn] of turns.slice(found < 0 ? turns.length - 1 : found).entries()) {
      // Shown now, so its turn/started, held while the thread was read, does not start it again.
      session.seen.add(turn.id)
      // A turn after the one Orbit last stored anything of: Orbit saw none of it.
      const unseen = i > 0
      if (unseen) emit(turnStarted(turn.id, isoFromSeconds(turn.startedAt)))
      const running = turn.status === 'inProgress'
      const items = turn.items.filter((item) => !stored.has(item.id))
      // A running turn's reasoning items stay out of `seen`, those Orbit stored too (an earlier reattach replayed them):
      // their completion, which comes after, may say a newer summary. A stored one is not replayed: what came after it
      // was stored after it, and its thought would land after that.
      if (running) for (const item of turn.items) if (item.type === 'reasoning') session.seen.delete(item.id)
      if (running && items.at(-1)?.type === 'agentMessage') session.heldAnswer = items.pop() as AgentMessageItem
      let emitted = false
      for (const item of items) {
        if (running && item.type === 'fileChange') this.fileChanges.set(`${session.threadId}:${item.id}`, fileChanges(item.changes))
        // A thought is live only while its turn runs: a finished turn's would be stale.
        const e = item.type === 'agentMessage' ? answerEvent(item) : item.type === 'reasoning' ? (running ? thoughtEvent(item) : null) : startedEvent(item)
        if (!(running && item.type === 'reasoning')) session.seen.add(item.id)
        if (e?.type === 'thought') session.lastThought = { itemId: item.id, text: e.text }
        if (e) emit(e)
        emitted ||= e !== null
      }
      if (running) {
        session.resumedPrompt = { identity: turnIdentity(turn), hadFinal: finalStored(turn, stored) }
        this.setActiveTurn(session, turn.id)
        // A stored start can still have live updates after reattachment.
        for (const item of turn.items) {
          if (item.type === 'mcpToolCall' && item.status === 'inProgress') {
            this.opts.mcpProgress?.start(session.runId, item.id, mcpName(item), turn.id)
          }
        }
        continue
      }
      session.finishedTurns.add(turn.id)
      // The run is active, so its last turn's end was not stored; an earlier turn whose every item was stored had its end stored too.
      if (unseen || emitted || turn === latest) emit(turnEndEvent(turn, finalStored(turn, stored), isoFromSeconds(turn.completedAt)))
    }
    return latest.status === 'inProgress' ? 'attached' : 'replayed'
  }

  /** A turn Codex said it will run for a command (ownTurn): set until it starts, or OWN_TURN_MS passes. */
  private expectOwnTurn(s: Session): void {
    let start!: () => void
    const started = new Promise<void>((r) => (start = r))
    const own = { started, start: () => {
      if (s.ownTurn === own) s.ownTurn = null
      start()
    } }
    s.ownTurn = own
    setTimeout(own.start, this.opts.ownTurnTimeoutMs ?? OWN_TURN_MS).unref?.()
  }

  /** Makes `turnId` the session's running turn, with the watcher started for it unless the run ends with Orbit. */
  private setActiveTurn(s: Session, turnId: string): void {
    s.ownTurn?.start()
    s.terminalLandings?.delete(null)
    s.terminalLandings?.delete(turnId)
    if (s.activeTurnId === turnId) return
    if (s.activeTurnId) this.opts.mcpProgress?.clear(s.runId)
    s.activeTurnId = turnId
    if (s.resumingMcp) {
      this.opts.mcpProgress?.adopt(s.runId, turnId, s.resumingMcp)
      delete s.resumingMcp
    }
    if (!s.endsWithOrbit) void this.watch(this.watchTitles())
  }

  /**
   * Starts the watcher unless it runs; true once one runs that passed its launcher check. One that cannot start costs
   * only its notifications and the idle server's stop: the turns run on, and the next launch reattaches them.
   */
  private async watch(titles: Record<string, string>): Promise<boolean> {
    try {
      return (await this.serverSteps()?.watch(titles)) === true
    } catch (err) {
      console.warn(`[orbit] could not start the codex watcher: ${errorMessage(err)}`)
      return false
    }
  }

  /**
   * The run title of each thread with a turn running or starting, for the watcher's notifications (only those, so the
   * titles file never grows); runs that end with Orbit are never watched.
   */
  private watchTitles(): Record<string, string> {
    const watched = [...this.sessions.values()].filter((s) => !s.endsWithOrbit && (s.activeTurnId !== null || s.starting > 0))
    return Object.fromEntries(watched.map((s) => [s.threadId, s.title]))
  }

  private serverSteps(): CodexServerSteps | null {
    return this.opts.serverSteps ?? (this.opts.spawn ? null : SERVER_STEPS)
  }

  /** Whether a reattached run has not had this item yet (and marks it had); always true for any other run. */
  private firstTime(s: Session, itemId: string): boolean {
    if (!s.seen) return true
    if (s.seen.has(itemId)) return false
    s.seen.add(itemId)
    return true
  }

  /** Emits a reattached turn's held last answer, as the snapshot had it, unless it is the item `itemId` completing now. */
  private flushHeldAnswer(s: Session, itemId?: string): void {
    const held = s.heldAnswer
    if (!held || held.id === itemId) return
    s.heldAnswer = null
    this.emitAnswer(s, held)
  }

  private emitAnswer(s: Session, item: AgentMessageItem): void {
    if (!this.firstTime(s, item.id)) return
    const event = answerEvent(item)
    if (event) this.emit(s.runId, event)
    else this.heartbeat(s)
  }

  private trackerContext(threadId: string, runId?: string): UserInput {
    return this.opts.trackerGuidance ? ticketPolicyContext(this.opts.trackerGuidance(threadId, runId)) : ticketContext
  }

  /**
   * Queues a user message on a thread another process holds (the Codex app): thread/queue/add on Orbit's own
   * app-server, which needs no writer lock. The holder runs it as an ordinary user turn at its next idle point. Resolves
   * to the message's client id. Rejects with QueueUnavailableError when this Codex has no queue.
   */
  async queueMessage(threadId: string, message: UserMessage): Promise<string> {
    // The holder owns review settings. Supply Orbit's workflow with the reply without changing them.
    const policy = ticketPolicyContext(this.opts.trackerGuidance?.(threadId), true)
    const params: ThreadQueueAddParams = { threadId, input: [...userInput(message), policy], clientUserMessageId: uuidV7() }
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
   * Archives the thread so it leaves the Codex app's list (a retired Tasks session). A thread with no rollout left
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

  /**
   * Interrupts the running turn. An active goal is paused first, even with no turn running, so Stop stops: otherwise
   * Codex starts its next turn toward the goal by itself. Unfinished while the goal is still active (its pause was
   * refused or went unanswered). With no session for the run, a Stop that retries an earlier one's (`retry`: the run's
   * config, its thread id as nativeRef) settles the stored thread's goal (settleGoalAway).
   */
  async interrupt(runId: string, retry?: RunConfig & { nativeRef: string }): Promise<StopOutcome | undefined> {
    const session = this.sessions.get(runId)
    if (!session) {
      // A start or resume still waiting has already ended: the Stop aborted its send (beforeSession).
      return retry ? this.settleGoalAway(retry.nativeRef) : undefined
    }
    let turnId = session.activeTurnId
    let unknownTurn = false
    const lookup = session.resumeTurnLookup
    if (lookup) {
      delete session.resumeTurnLookup
      // A redelivered approval can arrive before the active turn lookup. Stop that turn on the server too.
      if (!turnId) for (const req of this.requests.values()) {
        const id = req.params['turnId']
        if (req.runId === runId && req.conn === this.conn && typeof id === 'string' && !session.finishedTurns.has(id)) {
          turnId = id
          break
        }
      }
      if (turnId) lookup.cancel.abort()
      else {
        // The send's abort must not cancel the only way to find the turn Stop needs to interrupt.
        try {
          const id = await lookup.result
          if (this.sessions.get(runId) !== session) return
          if (id && !session.finishedTurns.has(id)) turnId = id
        } catch {
          unknownTurn = true
        }
        turnId ??= session.activeTurnId
      }
    }
    if (turnId) {
      session.interruptedTurns.add(turnId)
      this.opts.mcpProgress?.clear(runId)
      session.activeTurnId = null
    }
    this.dropRequests(runId)
    // Sent ahead of the interrupt (both wait on the same connection, so the pause is written first), then waited on.
    const paused = session.goalActive ? this.pauseGoal(session) : undefined
    if (turnId) {
      const params: TurnInterruptParams = { threadId: session.threadId, turnId }
      // Best effort once the local turn is abandoned: the supervisor must still mark the run interrupted, so a
      // failed call is logged, not thrown (Claude does the same with an unacknowledged interrupt).
      try {
        await this.call('turn/interrupt', params)
      } catch (err) {
        console.warn(`[orbit] codex turn/interrupt for run ${runId} failed: ${(err as Error).message}`)
      }
    }
    const shortfall = await paused
    if (unknownTurn && !turnId) return { shortfall: 'Codex could not identify the running turn. It may still be running.', unfinished: true }
    return { ...(shortfall ? { shortfall } : {}), unfinished: session.goalActive }
  }

  currentStopTurn(runId: string, nativeRef: string): string | undefined {
    const session = this.sessions.get(runId)
    const conn = this.conn
    if (session?.threadId !== nativeRef || !session.activeTurnId || session.held || session.goalActive || session.guardedStop ||
        this.threadToRun.get(nativeRef) !== runId || !conn?.up || conn.gone || conn.rpc.closed) return
    return session.activeTurnId
  }

  async interruptCurrentTurn(runId: string, nativeRef: string, turnId: string, beforeWrite: () => void): Promise<boolean> {
    if (this.currentStopTurn(runId, nativeRef) !== turnId) return false
    const session = this.sessions.get(runId)!
    const { rpc } = this.conn!
    beforeWrite()
    session.guardedStop = turnId
    try {
      await this.request(rpc, 'turn/interrupt', { threadId: nativeRef, turnId } satisfies TurnInterruptParams,
        this.opts.callTimeoutMs ?? CALL_TIMEOUT_MS)
      session.interruptedTurns.add(turnId)
      if (this.sessions.get(runId) === session && session.activeTurnId === turnId) {
        this.opts.mcpProgress?.clear(runId)
        session.activeTurnId = null
        this.dropRequests(runId)
      }
      return true
    } finally {
      delete session.guardedStop
    }
  }

  /**
   * The thread's goal is no longer active (paused, cleared or completed, by Stop or by other means): nothing is left
   * for Stop, which the supervisor stops offering if an earlier Stop could not settle it (stop.settled).
   */
  private goalSettled(session: Session): void {
    session.goalActive = false
    this.emit(session.runId, { type: 'stop.settled' })
  }

  /**
   * A Stop retried with no session for the run (Orbit restarted, or its connection went since the pause was refused):
   * reads the stored thread's goal (thread/goal/get) and pauses it when active. Confirmed (paused, none, or a Codex
   * without goals) settles the run; unread or refused, its state is unknown and the retry stays offered.
   */
  private async settleGoalAway(threadId: string): Promise<StopOutcome> {
    let active: boolean
    try {
      const { goal } = await this.call<ThreadGoalGetResponse>('thread/goal/get', { threadId } satisfies ThreadGoalGetParams)
      active = goal?.status === 'active'
    } catch (err) {
      if (!(err instanceof JsonRpcError && isMissingMethod(err))) {
        console.warn(`[orbit] could not read the goal of codex thread ${threadId}: ${errorMessage(err)}`)
        return { shortfall: `Stop could not read this thread's goal (${errorMessage(err)}), so Codex may start its next turn toward it. Stop again to retry.`, unfinished: true }
      }
      active = false
    }
    if (active) {
      const params: ThreadGoalSetParams = { threadId, status: 'paused', origin: 'user' }
      try {
        await this.call('thread/goal/set', params)
      } catch (err) {
        console.warn(`[orbit] could not pause the goal of codex thread ${threadId}: ${errorMessage(err)}`)
        return { shortfall: `Stop could not pause this thread's goal (${errorMessage(err)}), so Codex may start its next turn toward it. Stop again to retry.`, unfinished: true }
      }
    }
    return { unfinished: false }
  }

  /**
   * Pauses the thread's goal, so Codex starts no next turn toward it. Answered, the goal reads paused (Codex's goal
   * updates set it again if it goes on); refused or unanswered, it stays active, so the next Stop tries again, and Stop
   * says it fell short (the run's error).
   */
  private async pauseGoal(session: Session): Promise<string | void> {
    const params: ThreadGoalSetParams = { threadId: session.threadId, status: 'paused', origin: 'user' }
    try {
      await this.call('thread/goal/set', params)
      session.goalActive = false
    } catch (err) {
      console.warn(`[orbit] could not pause the goal of codex thread ${session.threadId}: ${errorMessage(err)}`)
      return `Stop could not pause this thread's goal (${errorMessage(err)}), so Codex may start its next turn toward it. Stop again to retry.`
    }
  }

  /**
   * Reads whether a thread taken back (resume, reattach) has an active goal, which its notifications have not said yet,
   * so Stop pauses it. Not waited on; a Codex without goals has none, a session gone meanwhile (its connection closed)
   * needs none, and any other failure is logged.
   */
  private readGoal(session: Session): void {
    const params: ThreadGoalGetParams = { threadId: session.threadId }
    this.call<ThreadGoalGetResponse>('thread/goal/get', params).then(
      ({ goal }) => (goal?.status === 'active' ? void (session.goalActive = true) : this.goalSettled(session)),
      (err: unknown) => {
        const live = this.sessions.get(session.runId) === session
        if (live && !(err instanceof JsonRpcError && isMissingMethod(err))) console.warn(`[orbit] could not read the goal of codex thread ${session.threadId}: ${errorMessage(err)}`)
      },
    )
  }

  currentRequest(runId: string, providerRequestId: string) {
    const req = this.requests.get(`${runId}:${providerRequestId}`)
    const s = this.sessions.get(runId)
    if (!req || !s || this.conn !== req.conn || req.conn.gone || req.conn.rpc.closed || s.held ||
        req.params['turnId'] !== s.activeTurnId || !s.activeTurnId || req.params['threadId'] !== s.threadId ||
        this.threadToRun.get(s.threadId) !== runId) return
    return { generation: req.generation, request: this.requestPrompt(req, s.threadId) }
  }

  async answer(runId: string, providerRequestId: string, answer: RequestAnswer, generation?: string): Promise<void> {
    const key = `${runId}:${providerRequestId}`
    if (generation !== undefined && this.currentRequest(runId, providerRequestId)?.generation !== generation) {
      throw new RequestChangedError('Codex request changed')
    }
    if (this.answered.has(key)) return // a repeat desktop answer is a no-op
    // The request as last delivered: the answer goes to the JSON-RPC id it came with that time.
    const req = this.requests.get(key)
    if (!req || req.conn !== this.conn || req.conn.gone || req.conn.rpc.closed) {
      throw new RequestGoneError(`No open Codex request ${providerRequestId} for run ${runId}`)
    }
    const result = buildResponse(req, answer)
    if (!req.conn.rpc.respond(req.rpcId, result)) throw new RequestGoneError('Codex already received a response')
    this.requests.delete(key)
    this.answered.set(key, req.generation)
    if (answer.kind === 'approval' && answer.decision === 'decline' && req.connector?.trackerWrite &&
        typeof req.params.threadId === 'string') {
      this.opts.trackerRefused?.(req.params.threadId, req.connector.trackerWrite)
    }
  }

  /** The run's thread is loaded on Orbit's connection to its app-server. ProviderAdapter.runsAgent. */
  runsAgent(runId: string): boolean {
    return this.sessions.has(runId)
  }

  async stop(runId: string): Promise<void> {
    const session = this.sessions.get(runId)
    if (!session) return
    await this.interrupt(runId)
    this.dropSession(session)
  }

  private activeSessions() {
    return [...this.sessions.values()].filter((s): s is Session & { activeTurnId: string } =>
      s.activeTurnId !== null && !s.endsWithOrbit)
  }

  /** The runs with a turn running here, with their threads and names; a run that ends with Orbit is never one. */
  activeThreads(): ActiveThread[] {
    return this.activeSessions().map(({ runId, threadId, title }) => ({ runId, threadId, title }))
  }

  /**
   * On quit. Live voice is stopped and Orbit's connection closed (the server may run on, and its realtime sessions with
   * it), Orbit's presence file goes, and the server is stopped only when it says none of its loaded threads has a turn
   * running and Orbit knows of none starting: a turn Orbit does not track (a resume still out, a thread let go at a
   * reattach deadline, another Orbit's) keeps it running under the watcher, as does a server that cannot say. A server
   * still being started or connected to is waited for first, at most DISPOSE_CONNECT_MS, so the decision is about the
   * server it starts when that one answers in time. Every wait (the connection, the voice stops, the server check) ends
   * by one deadline, CODEX_DISPOSE_MARGIN_MS before the quit's own deadline (letRunsGo passes it; QUIT_MS.codex from
   * now by default) or CODEX_DISPOSE_MS from now, whichever comes first: a server check that cannot answer by then
   * counts as a server that cannot say. A server left to the watcher waits, until CODEX_DISPOSE_MARGIN_MS before the
   * quit's own deadline, for the watcher to confirm it passed its launcher check (which it fails once Orbit is gone);
   * one that does not is logged, and the server runs on for the next launch to take its turns back and watch them. Runs
   * are not failed: their threads live on for the next launch to reattach or resume.
   */
  async dispose(deadline = Date.now() + QUIT_MS.codex): Promise<void> {
    const by = Math.min(deadline, Date.now() + CODEX_DISPOSE_MS) - CODEX_DISPOSE_MARGIN_MS
    const left = (most: number) => Math.max(0, Math.min(most, by - Date.now()))
    const steps = this.serverSteps()
    const conn = this.conn
    if (conn && steps) {
      await waitAtMost(conn.link.connecting, left(DISPOSE_CONNECT_MS))
    }
    for (const relay of this.relays) relay.close()
    this.relays.clear()
    if (this.conn) {
      const live = this.conn
      const voiced = live.gone ? [] : [...this.sessions.values()].filter((s) => s.realtime)
      const ms = left(DISPOSE_STOP_MS)
      if (voiced.length && ms > 0) await Promise.allSettled(voiced.map((s) => this.sendRealtimeStop(live, s, ms)))
    }
    // Capture only turns still running at disconnect. A completion during voice shutdown
    // was already delivered here and must not be announced by the watcher too.
    const titles = this.watchTitles()
    const active = this.activeSessions()
    const startingHere = active.length > 0 || this.turnStarts > 0
    const turns = Object.fromEntries(active.map(s => [s.threadId, s.activeTurnId]))
    if (this.conn) this.drop(this.conn)
    if (!steps) return
    try {
      steps.leave(turns)
    } catch (err) {
      console.warn(`[orbit] could not hand off Orbit's Codex turns at quit: ${errorMessage(err)}`)
    }
    const busy = startingHere ? null : await this.busyBy(steps, left(Infinity))
    if (busy?.length === 0) return steps.stopServer()
    const ms = Math.max(0, deadline - CODEX_DISPOSE_MARGIN_MS - Date.now())
    const confirmed = await withDeadline(this.watch(titles), ms, 'timed out').catch(() => false)
    if (!confirmed) console.warn(`[orbit] the codex watcher did not confirm it runs within the quit's ${ms} ms; the app-server runs on, and the next launch takes its turns back`)
  }

  /**
   * At the end of a smoke check, which runs no turn: waits for a server still being started or connected to, at most
   * DISPOSE_CONNECT_MS, closes the connection and stops Orbit's server, so nothing it started outlives the check. It
   * never starts the watcher.
   */
  async closeForSmoke(): Promise<void> {
    if (this.conn) await waitAtMost(this.conn.link.connecting, DISPOSE_CONNECT_MS)
    if (this.conn) this.drop(this.conn)
    await this.serverSteps()?.stopServer()
  }

  /** The server's busy threads (CodexServerSteps.busyThreads) as known within `ms`; null when it cannot say by then. */
  private async busyBy(steps: CodexServerSteps, ms: number): Promise<string[] | null> {
    if (ms <= 0) return null
    try {
      return await withDeadline(steps.busyThreads(), ms, `the codex app-server check did not answer within ${ms} ms`)
    } catch (err) {
      console.warn(`[orbit] ${errorMessage(err)}; leaving the server to the codex watcher`)
      return null
    }
  }

  /** Ends a connection: a child is killed, a socket closed. Its runs' sessions go with it, without failing them. */
  private drop(conn: Connection): void {
    conn.gone = true
    conn.rpc.close(new Error('codex app-server connection closed'))
    conn.link.close()
    if (this.conn !== conn) return
    this.conn = null
    this.releaseLandings()
    this.clearSessions()
  }

  /** The connection went: no turn lands on it now, so every call waiting to hear one goes on. */
  private releaseLandings(): void {
    for (const landing of this.landings.values()) landing.land()
    this.landings.clear()
  }

  private addSession(cfg: RunConfig, threadId: string, tier: string | null): Session {
    const { runId } = cfg
    const permissions = cfg.tools === 'none' ? undefined : codexPermissions(cfg.permissionProfile, this.env)
    const session: Session = {
      runId,
      threadId,
      folder: cfg.folder,
      ...(cfg.tools ? { tools: cfg.tools } : {}),
      goalActive: false,
      ownTurn: null,
      title: cfg.title ?? UNTITLED,
      endsWithOrbit: cfg.endsWithOrbit === true,
      approvalDisabled: !permissions || permissions.approvalPolicy === 'never',
      reviewer: permissions?.approvalsReviewer,
      activeTurnId: null,
      starting: 0,
      sentIds: new Map(),
      finishedTurns: new Set(),
      interruptedTurns: new Set(),
      realtime: false,
      held: null,
      seen: null,
      lastThought: null,
      heldAnswer: null,
      nextTier: null,
      tier,
      effort: cfg.effort ?? null,
      model: null,
      extraFolders: cfg.extraFolders ?? [],
      rootsSent: cfg.extraFolders ?? [],
      applying: null,
      rootsSends: 0,
      rootsKnownAt: 0,
      foldersLate: false,
    }
    this.opts.mcpProgress?.clear(runId)
    this.hub.forget(runId)
    this.sessions.set(runId, session)
    this.threadToRun.set(threadId, runId)
    this.abandoned.delete(threadId)
    return session
  }

  /** Drops the run's session (and its open requests) if it is still this one; true when it was. */
  private dropSession(session: Session): boolean {
    if (this.sessions.get(session.runId) !== session) return false
    session.resumeTurnLookup?.cancel.abort()
    delete session.resumeTurnLookup
    this.endExternalTerminal(session)
    this.sessions.delete(session.runId)
    this.threadToRun.delete(session.threadId)
    this.dropRequests(session.runId)
    this.opts.mcpProgress?.clear(session.runId)
    this.hub.forget(session.runId)
    return true
  }

  /**
   * Sends a prompt (turn/start, turn/steer) under a fresh client message id, kept in sentIds until its item arrives, so
   * the prompt is known as Orbit's whichever turn it lands in. A call that failed never lands: its id is dropped, unless
   * it only timed out (it may still land, landing).
   */
  private async sendPrompt<T>(session: Session, method: 'turn/start' | 'turn/steer', params: TurnStartParams | TurnSteerParams,
    beforeWrite?: () => void, clientUserMessageId = uuidV7(),
  ): Promise<T> {
    session.sentIds.set(clientUserMessageId, promptText(params.input))
    try {
      const request = { ...params, clientUserMessageId }
      return await this.call<T>(method, request, () => {
        // The user can revoke ticket access while the connection is opening.
        if (session.tools !== 'none' && (this.opts.trackerGuidance || session.reviewer === 'auto_review')) {
          request.input = [...params.input, this.trackerContext(session.threadId, session.runId)]
        }
        beforeWrite?.()
      })
    } catch (err) {
      if (!(err instanceof CallTimeoutError)) session.sentIds.delete(clientUserMessageId)
      throw err
    }
  }

  /**
   * Whether a prompt on the thread is one Orbit sent (and spends its id): by its client message id, else, for a Codex
   * that sent it under none or another, by its text among those Orbit's still waiting for.
   */
  private spentOwn(session: Session, item: Extract<ThreadItem, { type: 'userMessage' }>): boolean {
    if (item.clientId !== null && session.sentIds.delete(item.clientId)) return true
    const text = userMessageText(item)
    for (const [id, sent] of session.sentIds) {
      if (sent === text) return session.sentIds.delete(id)
    }
    return false
  }

  /** A session already live takes the run's extra folders as a resume names them now (a named list is Orbit's decision). */
  private takeFolders(session: Session, cfg: RunConfig): void {
    session.extraFolders = cfg.extraFolders ?? []
    if (cfg.extraFolders !== undefined) this.rootsOwned.add(session.threadId)
  }

  /**
   * The run's extra folders when the thread does not run with them yet, else null. Null too for a thread whose roots
   * Orbit does not decide (rootsOwned) while the run names none: its roots stay its app's.
   */
  private changedExtras(session: Session): readonly string[] | null {
    const { extraFolders, rootsSent } = session
    if (rootsSent && sameFolders(extraFolders, rootsSent)) return null
    return extraFolders.length > 0 || this.rootsOwned.has(session.threadId) ? extraFolders : null
  }

  /**
   * The thread runs with these extra folders now, if the call that named them (`send`, its rootsSends count) is the
   * latest; once Orbit named some, it decides the thread's roots.
   */
  private rootsGiven(session: Session, extras: readonly string[], send: number): void {
    if (send !== session.rootsSends) return this.rootsUnknown(session, send)
    session.rootsSent = extras
    session.rootsKnownAt = send
    session.foldersLate = false
    if (extras.length > 0) this.rootsOwned.add(session.threadId)
  }

  /**
   * A call that named the thread's roots (`send`) ended without saying what the thread holds now: it failed, it timed
   * out (and may still have landed), or it answered while a newer one was out, which may yet fail. Unless a newer call
   * has recorded them since, they are unknown, so the next apply (the retry at a turn's end included) or turn/start
   * names the run's list, even one that matches what Orbit last recorded.
   */
  private rootsUnknown(session: Session, send: number): void {
    if (session.rootsKnownAt < send) session.rootsSent = null
  }

  /**
   * The run's extra folders changed. The live thread gets them at once, even while a turn runs (applyRoots), so a turn
   * Orbit does not start (a prompt in the Codex TUI in Orbit's terminal, a goal's next turn, /review) runs with them
   * too. The live probe (tests/live/codex.live.test.ts) found which calls change a thread's roots: turn/start's
   * runtimeWorkspaceRoots and thread/settings/update's environments both do, in either direction, while thread/resume
   * leaves a loaded thread's roots as they are. So a removal needs no restart of the thread's process (the spec's
   * fallback).
   */
  foldersChanged(runId: string, extraFolders: string[]): void {
    const session = this.sessions.get(runId)
    if (!session) return
    // Orbit decided the run's folders (stored, so a later resume names them too): the thread's roots are Orbit's now.
    this.rootsOwned.add(session.threadId)
    session.extraFolders = extraFolders
    this.applyRoots(session)
  }

  /**
   * Gives a live thread the run's extra folders when they changed (foldersChanged, a resume, and again at each turn's
   * end, the retry of one that failed), after any apply still out. Sent even while a turn runs: thread/settings/update
   * changes the environments "for future turns without changing the running turn" (its protocol doc), so the next
   * turn, a goal's that Codex starts by itself included, runs with them. Orbit's next turn/start waits for it
   * (session.applying), so it names the roots itself only when this failed, which the run hears once
   * (CODEX_FOLDERS_LATE) until they land.
   */
  private applyRoots(session: Session): void {
    if (!session.applying && !this.changedExtras(session)) return
    // The session may have ended (or been replaced) while the call was out: then nothing is recorded on it.
    const current = () => this.sessions.get(session.runId) === session
    const applying = (session.applying ?? Promise.resolve()).then(async () => {
      const extras = this.changedExtras(session)
      if (!extras) return
      const send = ++session.rootsSends
      try {
        await this.setThreadRoots(session.threadId, rootsFor(session.folder, extras))
        if (current()) this.rootsGiven(session, extras, send)
      } catch (err) {
        console.warn(`[orbit] could not give codex thread ${session.threadId} its folders now (its next turn names them): ${errorMessage(err)}`)
        if (current()) {
          this.rootsUnknown(session, send)
          if (!session.foldersLate) {
            session.foldersLate = true
            this.emit(session.runId, { type: 'notice', message: CODEX_FOLDERS_LATE })
          }
        }
      }
    })
    session.applying = applying
    void applying.finally(() => {
      if (session.applying === applying) session.applying = null
    })
  }

  /**
   * Waits until the thread runs with the run's extra folders, for a turn that cannot name them itself (a command that
   * starts one, such as /review, or a prompt from the Codex terminal): after any apply still out, one more is made when
   * they still differ (an earlier one failed); refused when that fails too (CODEX_FOLDERS_NOT_APPLIED), so no such turn
   * runs with a folder Chad took out. A Stop (`signal`) or the session let go during a wait refuses it as not sent
   * (assertStillSending), and no change is sent for it.
   */
  private async rootsInPlace(session: Session, signal?: AbortSignal): Promise<void> {
    while (session.applying) await session.applying
    this.assertStillSending(session, signal)
    if (!this.changedExtras(session)) return
    this.applyRoots(session)
    while (session.applying) await session.applying
    this.assertStillSending(session, signal)
    if (this.changedExtras(session)) throw new Error(CODEX_FOLDERS_NOT_APPLIED)
  }

  /**
   * Replaces a loaded thread's roots for its turns from the next, however they start: its environments as it reports
   * them (thread/read, timed), the primary one (the first) given `roots`, set with thread/settings/update. Only the
   * primary: Orbit names no environments, so Codex selects the one local environment for the thread's cwd; any other
   * would be a remote executor another client added (environment/add, an exec server URL), whose paths are not this
   * Mac's, so the run's folders mean nothing there and are left out of it.
   */
  private async setThreadRoots(threadId: string, roots: string[]): Promise<void> {
    const thread = await this.readThread(threadId)
    const reported = thread.environments ?? []
    if (reported.length === 0) throw new Error('the thread reports no environment to give them to')
    const environments: TurnEnvironmentParams[] = reported.map((e, i) => ({
      environmentId: e.environmentId,
      cwd: e.cwd,
      runtimeWorkspaceRoots: i === 0 ? roots : e.runtimeWorkspaceRoots,
    }))
    await this.call('thread/settings/update', { threadId, environments } satisfies ThreadSettingsUpdateParams)
  }

  private async startTurn(session: Session, input: UserInput[], signal?: AbortSignal, beforeWrite?: () => void, requestId?: string): Promise<void> {
    // A change of the folders being given to the thread lands first, so this turn runs with them; one chained while
    // this waited (another foldersChanged) too, so the turn never names roots an apply is sending at the same time.
    while (session.applying) await session.applying
    // A Stop while the change landed, or the session let go: there is no turn yet for the Stop to end, so none starts.
    this.assertStillSending(session, signal)
    const { nextTier: tier, effort, model } = session
    // Named only when the run's extra folders changed since the thread last ran: the thread keeps them for later turns.
    const newExtras = this.changedExtras(session)
    const params: TurnStartParams = {
      threadId: session.threadId,
      input,
      approvalsReviewer: session.reviewer,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(tier ? { serviceTier: tier } : {}),
      // Reasoning items carry a readable summary, whose headline the thread shows while the turn runs (thoughtEvent).
      summary: 'auto',
      ...(newExtras ? { runtimeWorkspaceRoots: rootsFor(session.folder, newExtras) } : {}),
    }
    const send = newExtras ? ++session.rootsSends : 0
    // Asked from now: Codex may warn that it drops the tier before turn/start answers (the warning handler reads it).
    const before = session.tier
    if (tier) session.tier = tier
    this.turnStarts++
    session.starting++
    let turn: TurnStartResponse['turn']
    try {
      // A pending settings change can roll back while call() connects. Compare the actual request before
      // the delivery guard records dispatch, even if the stored settings have already returned to the approved ones.
      const guard = beforeWrite && (() => {
        if (session.model !== model || session.effort !== effort)
          throw new DeliveryCancelledError('The model or reasoning effort changed while preparing this turn.')
        beforeWrite()
      })
      ;({ turn } = await this.sendPrompt<TurnStartResponse>(session, 'turn/start', params, guard, requestId))
    } catch (err) {
      // Not sent: the thread keeps its tier, and the change waits for the next turn. Its roots may have landed (a
      // turn/start that timed out), so they are named again whatever the run's list is by then.
      if (session.tier === tier) session.tier = before
      if (newExtras) this.rootsUnknown(session, send)
      throw err
    } finally {
      this.turnStarts--
      session.starting--
    }
    if (session.nextTier === tier) session.nextTier = null
    if (newExtras) this.rootsGiven(session, newExtras, send)
    // Notifications can outrun this response; never revive a turn that already ended.
    if (!session.finishedTurns.has(turn.id) && !session.interruptedTurns.has(turn.id)) this.setActiveTurn(session, turn.id)
  }

  private dropRequests(runId: string): void {
    for (const [key, req] of this.requests) {
      if (req.runId !== runId) continue
      this.requests.delete(key)
      if (req.connector && req.conn.requestKeys.get(req.rpcId)?.request === req) req.conn.requestKeys.delete(req.rpcId)
    }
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
      // A failed handshake (signed out, bad binary) is retried on the next call with a fresh connection.
      if (this.conn === conn) this.drop(conn)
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
    const mentions = () => FLAG_REJECTED_RE.test(`${(err as Error)?.message ?? ''}\n${conn.link.stderrTail.join('\n')}`)
    if (mentions()) return true
    // The child is exiting: its stderr (the reason) may still be draining.
    if (!conn.rpc.closed) return false
    await waitAtMost(conn.link.closed, EXIT_GRACE_MS)
    return mentions()
  }

  /** A connection to Orbit's app-server socket (started first when none runs), or to a child's stdio. */
  private spawnConnection(): Connection {
    const bin = this.opts.binPath ?? codexBinPath(this.env)
    const questionFlag = this.questionFlag
    const args = questionFlag ? CODEX_APP_SERVER_ARGS : BASE_APP_SERVER_ARGS
    const gone = (message: string) => this.onChildGone(conn, message)
    const link = this.opts.spawn ? childLink(this.opts.spawn(bin, args), bin, gone) : serverLink(bin, args, this.env, gone)
    const rpc = new JsonRpcClient(link.stdout, link.stdin, 'codex app-server')
    const gen = ++this.connGen
    const conn: Connection = {
      gen,
      requestKeys: new Map(),
      link,
      rpc,
      ready: Promise.resolve(),
      making: true,
      gone: false,
      up: false,
      connectorRevision: 0,
      questionFlag,
      stopsSent: new Map(),
    }
    rpc.onNotification = (method, params) => this.dispatch(params, () => this.onNotification(conn, { method, params } as ServerNotification))
    rpc.onServerRequest = (id, method, params) => this.dispatch(params, () => this.onServerRequest(conn, { id, method, params } as ServerRequest))
    conn.ready = (async () => {
      await link.connecting
      await this.request(rpc, 'initialize', CODEX_INITIALIZE)
      rpc.notify('initialized')
      const account = (await this.request(rpc, 'account/read', {})) as GetAccountResponse
      if (!account.account && account.requiresOpenaiAuth) throw new Error(NOT_SIGNED_IN)
    })()
    conn.ready.then(
      () => {
        conn.making = false
        if (conn.gone || this.conn !== conn) return
        conn.up = true
        this.tellConnection(true)
      },
      () => void (conn.making = false),
    )
    return conn
  }

  private tellConnection(up: boolean): void {
    for (const cb of this.connectionListeners) {
      try {
        cb(up)
      } catch (err) {
        console.warn(`[orbit] a codex connection listener failed: ${errorMessage(err)}`)
      }
    }
  }

  /**
   * The connection ended (the child died, or the socket closed): a run mid-turn or waiting on a request fails with
   * `message`, which carries the app-server's last output. An idle run's session is dropped silently, like Claude's:
   * its next continue resumes the thread on a fresh connection.
   */
  private onChildGone(conn: Connection, message: string): void {
    if (conn.gone) return
    conn.gone = true
    conn.rpc.close(new Error(message))
    if (this.conn !== conn) return
    this.conn = null
    this.releaseLandings()
    const waiting = new Set([...this.requests.values()].map((r) => r.runId))
    const active = [...this.sessions.values()].filter((s) => s.activeTurnId !== null || waiting.has(s.runId))
    const voiced = [...this.sessions.values()].filter((s) => s.realtime)
    this.clearSessions()
    for (const s of active) this.emit(s.runId, { type: 'run.failed', message })
    for (const s of voiced) this.emitRealtime(s.runId, { type: 'error', message })
    // One that never came up failed its caller already: telling it lost would only start another that fails the same way.
    if (conn.up) this.tellConnection(false)
  }

  private clearSessions(): void {
    for (const session of this.sessions.values()) {
      this.opts.mcpProgress?.clear(session.runId)
      this.endExternalTerminal(session)
    }
    this.sessions.clear()
    this.threadToRun.clear()
    this.abandoned.clear()
    this.requests.clear()
    this.fileChanges.clear()
    this.hub.forget()
  }

  /** Handles a message from the app-server now, or once the replay of a reattach on the thread it names is out. */
  private dispatch(params: unknown, handle: () => void): void {
    const threadId = (params as { threadId?: unknown } | undefined)?.threadId
    if (typeof threadId === 'string' && this.abandoned.has(threadId)) return
    const runId = typeof threadId === 'string' ? this.threadToRun.get(threadId) : undefined
    const held = runId ? this.sessions.get(runId)?.held : null
    if (held) held.push(handle)
    else handle()
  }

  /** The session for a thread-scoped message, or null when unknown or from an interrupted turn. */
  private route(threadId: string, turnId: string | null): Session | null {
    const runId = this.threadToRun.get(threadId)
    const session = runId ? this.sessions.get(runId) : undefined
    if (session?.threadId !== threadId) return null
    if (turnId && (session.interruptedTurns.has(turnId) ||
        (session.guardedStop === turnId && session.activeTurnId !== turnId))) return null
    return session
  }

  private mcpForTurn(s: Session, turnId: string) {
    return s.activeTurnId === turnId ? this.opts.mcpProgress : s.resumingMcp
  }

  private onNotification(conn: Connection, n: ServerNotification): void {
    switch (n.method) {
      case 'autoApprovalReview/strictReviewRequired': {
        const s = this.route(n.params.threadId, n.params.turnId)
        if (s) this.emit(s.runId, { type: 'notice', message: 'Codex requires automatic review for this turn.' })
        return
      }
      case 'item/autoApprovalReview/completed': {
        if (this.conn !== conn) return
        const { threadId, turnId, review, action } = n.params
        if (this.threadToRun.has(threadId) && review?.status === 'denied' && action?.type === 'mcpToolCall') {
          const operation = trackerWrite(action.toolName, { server: action.server, connector: action.connectorName })
          if (operation) this.opts.trackerRefused?.(threadId, operation)
        }
        // An aborted review can arrive after Stop has marked its turn interrupted.
        const s = this.route(threadId, review?.status === 'aborted' ? null : turnId)
        if (!s) return
        const message = autoReviewNotice(n.params)
        if (message) this.emit(s.runId, { type: 'notice', message })
        return
      }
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
      case 'thread/goal/updated': {
        const s = this.route(n.params.threadId, null)
        if (s && n.params.goal.status === 'active') s.goalActive = true
        else if (s) this.goalSettled(s)
        return
      }
      case 'thread/goal/cleared': {
        const s = this.route(n.params.threadId, null)
        if (s) this.goalSettled(s)
        return
      }
      case 'turn/started': {
        this.landed(n.params.threadId)
        const s = this.route(n.params.threadId, n.params.turn.id)
        if (!s) return
        if (!s.finishedTurns.has(n.params.turn.id)) this.setActiveTurn(s, n.params.turn.id)
        // A turn a reattach's replay already showed (its start arrived while the thread was read).
        if (s.seen?.has(n.params.turn.id)) return
        this.emit(s.runId, turnStarted(n.params.turn.id))
        return
      }
      case 'turn/completed': {
        const { threadId, turn } = n.params
        this.landed(threadId)
        this.terminalTurnEnded(threadId, turn.id)
        const runId = this.threadToRun.get(threadId)
        const finished = runId ? this.sessions.get(runId)?.finishedTurns : undefined
        // A turn a reattach's replay already ended (it ended while the thread was read).
        const ended = finished?.has(turn.id) === true
        finished?.add(turn.id)
        const live = runId ? this.sessions.get(runId) : undefined
        const s = this.route(threadId, turn.id)
        if (s?.activeTurnId === turn.id) {
          this.opts.mcpProgress?.clear(s.runId)
          s.activeTurnId = null
        }
        live?.terminalLandings?.delete(turn.id)
        // The retry of an apply that failed while the turn ran (each is sent at once, turn or no turn).
        if (live) this.applyRoots(live)
        if (!s || ended) return
        this.flushHeldAnswer(s)
        const resumed = s.resumedPrompt?.identity.turnId === turn.id ? s.resumedPrompt : undefined
        if (resumed) delete s.resumedPrompt
        this.emit(s.runId, { ...resumed?.identity, ...turnEndEvent(turn, resumed?.hadFinal) })
        return
      }
      case 'item/started': {
        const s = this.route(n.params.threadId, n.params.turnId)
        if (!s) return
        const { item } = n.params
        if (item.type === 'fileChange') this.fileChanges.set(`${n.params.threadId}:${item.id}`, fileChanges(item.changes))
        this.flushHeldAnswer(s)
        // A prompt of Orbit's spends its id. On a thread the Codex TUI in Orbit's terminal joined, a prompt Orbit did not
        // send is one typed there, whichever client's turn it lands in: it is the run's too.
        const foreign =
          item.type === 'userMessage' && !this.spentOwn(s, item) && (this.terminalThreads.has(n.params.threadId) || this.terminalTurns.has(n.params.threadId))
        if (item.type === 'mcpToolCall') {
          this.mcpForTurn(s, n.params.turnId)?.start(s.runId, item.id, mcpName(item), n.params.turnId)
        }
        const e = startedEvent(item, foreign)
        if (e && this.firstTime(s, item.id)) this.emit(s.runId, e)
        else this.heartbeat(s)
        return
      }
      case 'item/mcpToolCall/progress': {
        const { threadId, turnId, itemId, message } = n.params
        const s = this.route(threadId, turnId)
        if (s) {
          this.mcpForTurn(s, turnId)?.update(s.runId, itemId, message, turnId)
          this.heartbeat(s)
        }
        return
      }
      case 'item/fileChange/patchUpdated': {
        // The patch as it now stands replaces the one the item started with, so an approval shows what will be written.
        const key = `${n.params.threadId}:${n.params.itemId}`
        if (this.fileChanges.has(key)) this.fileChanges.set(key, fileChanges(n.params.changes))
        return
      }
      case 'item/completed': {
        const s = this.route(n.params.threadId, n.params.turnId)
        if (!s) return
        const item = n.params.item
        if (item.type === 'mcpToolCall') this.mcpForTurn(s, n.params.turnId)?.finish(s.runId, item.id, n.params.turnId)
        if (item.type === 'fileChange') this.fileChanges.delete(`${n.params.threadId}:${item.id}`)
        if (item.type === 'agentMessage') {
          this.flushHeldAnswer(s, item.id)
          if (s.heldAnswer?.id === item.id) s.heldAnswer = null
          this.emitAnswer(s, item)
        } else {
          const e = item.type === 'reasoning' ? thoughtEvent(item) : null
          if (e && this.firstTime(s, item.id) && (s.lastThought?.itemId !== item.id || s.lastThought.text !== e.text)) {
            s.lastThought = { itemId: item.id, text: e.text }
            this.emit(s.runId, e)
          } else this.heartbeat(s)
        }
        return
      }
      case 'serverRequest/resolved': {
        const id = n.params.requestId
        const delivery = conn.requestKeys.get(id)
        if (delivery && delivery.request.params['threadId'] !== n.params.threadId) return
        conn.rpc.forget(id)
        if (!delivery) return
        conn.requestKeys.delete(id)
        const { key, providerRequestId, request } = delivery
        const current = this.requests.get(key)
        if (current ? current !== request : this.answered.get(key) !== request.generation) return
        this.requests.delete(key)
        if (request.connector) this.answered.delete(key)
        this.emit(request.runId, { type: 'request.closed', providerRequestId })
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
      case 'account/rateLimits/updated': {
        const limits = mergeRateLimits(this.rateLimits, n.params.rateLimits)
        this.rateLimits = limits
        for (const pushed of this.rateLimitPushes) pushed.push(n.params.rateLimits)
        for (const cb of this.rateLimitListeners) cb(limits)
        return
      }
      case 'remoteControl/status/changed':
        for (const cb of this.remoteControlListeners) cb(n.params)
        return
      case 'app/list/updated':
        conn.connectorRevision++
        return
      case 'account/updated':
      case 'account/login/completed':
        conn.connectorRevision++
        for (const cb of this.accountListeners) cb()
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
    const isElicitation = req.method === MCP_ELICITATION_METHOD
    const isApproval = APPROVAL_METHODS.has(req.method)
    if (!isElicitation && !isApproval && req.method !== QUESTION_METHOD) {
      rpc.respondError(req.id, -32601, `Orbit does not handle ${req.method}`)
      return
    }
    const params = req.params as unknown as Record<string, unknown>
    const threadId = String(params['threadId'])
    // No run here takes it: left unanswered, so nothing answers it in Chad's place. The server sends it again to the
    // next client that resumes the thread.
    const s = this.route(threadId, typeof params['turnId'] === 'string' ? params['turnId'] : null)
    if (!s) return
    const connector = connectorApproval(req)
    if (isElicitation && (s.approvalDisabled || !connector)) {
      rpc.respond(req.id, elicitationReply(false))
      return
    }
    const connectorQuestion = req.method === QUESTION_METHOD &&
      req.params.questions?.some((q) => isApprovalQuestionId(q?.id))
    if (s.approvalDisabled && (isApproval || connectorQuestion)) {
      rpc.respondError(req.id, -32600, 'Approvals are disabled for this Codex session')
      return
    }
    if (connectorQuestion && !connector) {
      rpc.respondError(req.id, -32600, 'Orbit could not identify a one-time connector approval decision')
      return
    }
    // Connector prompts have no safe identity across deliveries on a new connection. A new card
    // must have a new ID even if Codex reuses a wire ID, and simultaneous lookalikes stay independent.
    if (connector && conn.requestKeys.get(req.id)?.request.connector) return
    const generation = randomUUID()
    const providerRequestId = connector ? generation : requestKey(params)
    const key = `${s.runId}:${providerRequestId}`
    const previous = this.requests.get(key)
    // For item-based requests, redelivery keeps the card and updates the wire ID that receives its answer.
    const delivery = {
      runId: s.runId, generation, conn, rpcId: req.id, method: req.method, connector,
      command: req.method === 'item/commandExecution/requestApproval' ? commandGrant(params.availableDecisions) : undefined,
      params: connector ? { threadId, turnId: params['turnId'] } : params,
    }
    conn.requestKeys.set(req.id, { key, providerRequestId, request: delivery })
    this.requests.set(key, delivery)
    // A persistent offer can change or disappear, and its token belongs to this delivery.
    if (previous && !previous.command && !delivery.command &&
        (!isApproval || (previous.method === req.method && canonicalJson(previous.params) === canonicalJson(params)))) return
    // Asked again after Orbit answered it: that answer never reached the server, so it can be answered anew.
    this.answered.delete(key)
    this.emit(s.runId, {
      type: 'request.opened',
      providerRequestId,
      kind: connector || isApproval ? 'approval' : 'question',
      prompt: this.requestPrompt(delivery, threadId),
    })
  }

  private requestPrompt(req: OpenRequest, threadId: string) {
    const scope = req.connector?.alwaysScope ?? req.command?.scope
    const grant = scope ? { always: { scope, generation: req.generation } } : {}
    if (req.connector) return { connector: req.connector.view, ...grant }
    return { method: req.method, params: req.params, ...this.promptExtras(req.method, threadId, req.params), ...grant }
  }

  /** What the approval card needs that the request params lack: the paths a file change touches, and each one's diff. */
  private promptExtras(method: string, threadId: string, params: Record<string, unknown>): { paths?: string[]; changes?: FileChange[] } {
    if (method !== 'item/fileChange/requestApproval') return {}
    const changes = this.fileChanges.get(`${threadId}:${String(params['itemId'])}`)
    return changes ? { paths: changes.map((c) => c.path), changes } : {}
  }
}

/** One file a file-change item touches, whether it adds, deletes, updates or moves it, and its diff, as a file change approval shows them. */
type FileChange = Pick<FileUpdateChange, 'path' | 'kind' | 'diff'>

const fileChanges = (changes: readonly FileChange[]): FileChange[] => changes.map(({ path, kind, diff }) => ({ path, kind, diff }))

function buildResponse(req: OpenRequest, answer: RequestAnswer): unknown {
  if (answer.kind === 'approval' && answer.decision === 'acceptAlways' && answer.generation !== req.generation) {
    throw new Error('Codex approval changed')
  }
  if (req.connector) return connectorApprovalReply(req.connector, answer)
  if (req.method === QUESTION_METHOD) {
    if (answer.kind !== 'question') throw new Error(`Codex request ${String(req.rpcId)} needs answers, not a decision`)
    const answers: ToolRequestUserInputResponse['answers'] = {}
    for (const [id, value] of Object.entries(answer.answers)) answers[id] = { answers: [value] }
    return { answers } satisfies ToolRequestUserInputResponse
  }
  if (answer.kind !== 'approval') throw new Error(`Codex request ${String(req.rpcId)} needs a decision, not answers`)
  if (answer.decision === 'acceptAlways') {
    const grant = req.command
    if (!grant) throw new Error('Codex did not offer a persistent rule')
    return { decision: grant.decision } satisfies CommandExecutionRequestApprovalResponse
  }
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
  if (req.method === 'item/commandExecution/requestApproval') {
    const decision = codexCommandDecision(req.params['availableDecisions'], answer.decision)
    if (!decision) throw new Error('Codex did not offer this approval decision')
    return { decision } satisfies CommandExecutionRequestApprovalResponse
  }
  return { decision: answer.decision } satisfies FileChangeRequestApprovalResponse
}

/** A user message item's text parts without the file lines Orbit sent ahead of the text (textWithoutFileLines): what Chad typed. */
const userMessageText = (item: Extract<ThreadItem, { type: 'userMessage' }>): string => promptText(item.content)

/** A prompt's text parts without the file lines Orbit sends ahead of the text: what Chad typed. */
function promptText(input: readonly UserInput[]): string {
  // The native placeholder distinguishes Orbit's part even from a literal quote attached to an image.
  const last = input.at(-1)
  const parts = last?.type === 'text' && last.text_elements?.[0]?.placeholder === TICKET_LABEL &&
    last.text.startsWith(`<orbit_context>\n${TICKET_LABEL}\n`) ? input.slice(0, -1) : input
  return withoutDelegation(textWithoutFileLines(parts.flatMap((c) => c.type === 'text' ? [c.text] : [])).text)
}

const HISTORY_STATUS: Record<Turn['status'], ProviderHistoryTurn['status']> = {
  completed: 'completed',
  inProgress: 'in_progress',
  interrupted: 'interrupted',
  failed: 'failed',
}

/** The newest of the thread's updatedAt and its turns' start and end times. */
function lastActivity(thread: Thread): string | null {
  const times = [thread.updatedAt, ...thread.turns.flatMap((t) => [t.startedAt, t.completedAt])]
  const newest = Math.max(...times.filter((t): t is number => typeof t === 'number'))
  return Number.isFinite(newest) ? isoFromSeconds(newest) : null
}

/**
 * A recorded turn: its last user message (a steer adds one; null when the items are not loaded), its last answer that
 * is not commentary, and its last activity: the latest time its items carry (each item's completion, else its start),
 * null when none does.
 */
function historyTurn(turn: Turn): ProviderHistoryTurn {
  let userText: string | null = null
  let answer: string | null = null
  let lastMs: number | null = null
  const pauses: NonNullable<ProviderHistoryTurn['pauses']> = []
  for (const item of turn.items) {
    if (item.startedAtMs != null && (item.type === 'sleep' ||
        (item.type === 'collabAgentToolCall' && item.tool === 'wait') ||
        (item.type === 'dynamicToolCall' && item.tool === 'request_user_input'))) {
      pauses.push({ start: item.startedAtMs, end: item.completedAtMs ?? null })
    }
    const at = item.completedAtMs ?? item.startedAtMs ?? null
    if (at !== null && (lastMs === null || at > lastMs)) lastMs = at
    if (item.type === 'userMessage') {
      userText = unwrapDelegation(userMessageText(item))
    } else if (item.type === 'agentMessage' && isFinalAnswer(item)) {
      answer = answerText(item) ?? answer
    }
  }
  const status = HISTORY_STATUS[turn.status]
  return {
    ...turnIdentity(turn),
    userText,
    status,
    assistantFinal: status === 'completed' ? answer : null,
    startedAt: isoFromSeconds(turn.startedAt),
    endedAt: isoFromSeconds(turn.completedAt),
    ...(pauses.length ? { pauses } : {}),
    lastAt: lastMs === null ? null : new Date(lastMs).toISOString(),
  }
}

/**
 * What an item shows when it starts: a request live voice handed to Codex as Chad's message, a prompt another client
 * of the thread sent (`foreign`), a tool as tool.started.
 */
function startedEvent(item: ThreadItem, foreign = false): NormalizedEvent | null {
  // Orbit stores the user messages it sends itself, so only a delegation is emitted, with Chad's words, or a prompt
  // Orbit did not send.
  if (item.type === 'userMessage') {
    const text = userMessageText(item)
    const delegated = delegationInput(text)
    if (delegated !== null) return { type: 'message', role: 'user', text: delegated, final: true, itemId: item.id }
    return foreign && text.trim() ? { type: 'message', role: 'user', text, final: true, itemId: item.id } : null
  }
  const tool = toolSummary(item)
  return tool ? { type: 'tool.started', ...tool, itemId: item.id } : null
}

/** A reasoning item's thought: the headline of its newest summary part (turn/start asks for summaries), or null with none. */
function thoughtEvent(item: Extract<ThreadItem, { type: 'reasoning' }>): Extract<NormalizedEvent, { type: 'thought' }> | null {
  const text = newestHeadline(item.summary)
  return text ? { type: 'thought', text, itemId: item.id } : null
}

/** An answer that is not commentary; phase is null for models that do not classify, which counts as a real answer. */
const isFinalAnswer = (item: AgentMessageItem): boolean => item.phase !== 'commentary' && item.phase !== 'partial_answer'

/** The app-server can supply provenance in its own field or leave it in the text. */
function answerText(item: AgentMessageItem): string | null {
  const text = withoutMemoryCitation(item.text)
  return (text !== item.text || item.memoryCitation != null) && !text.trim() ? null : text
}

function answerEvent(item: AgentMessageItem): NormalizedEvent | null {
  const text = answerText(item)
  return text === null ? null : { type: 'message', role: 'assistant', text, final: isFinalAnswer(item), itemId: item.id }
}

/**
 * A turn's end. `hadFinal` marks a completed turn whose final answer Orbit stored before it saw the end (a replay), so
 * the run is known to have its output though no final message comes with this end. `completedAt` (ISO): when the
 * provider recorded the end, given for a turn that finished while Orbit was closed, since Orbit stores it only now (the
 * caller marks the event itself replayed); absent or null when unknown.
 */
function turnEndEvent(turn: Turn, hadFinal = false, completedAt?: string | null): NormalizedEvent {
  const identity = turnIdentity(turn)
  const at = completedAt == null ? {} : { completedAt }
  return turn.status === 'failed'
    ? { type: 'run.failed', message: turn.error?.message ?? 'Codex turn failed', ...identity, ...at }
    : { type: 'turn.completed', ...identity, ...at, ...(hadFinal && { hadFinal: true }),
        ...(turn.status === 'interrupted' && { interrupted: true }) }
}

function turnIdentity(turn: Turn) {
  // Live end notifications can omit the items that a thread read includes.
  const requestId = turn.items?.find((item) => item.type === 'userMessage')?.clientId
  return { turnId: turn.id, ...(requestId && { requestId }) }
}

/**
 * A turn's start, with its id so a replay can tell one Orbit stored (the turnId field of turn.started). `startedAt` (ISO):
 * when the provider began it, given for a turn that began while Orbit was closed (the caller marks the event replayed);
 * absent or null when unknown.
 */
const turnStarted = (turnId: string, startedAt?: string | null): NormalizedEvent => ({
  type: 'turn.started',
  turnId,
  ...(startedAt == null ? {} : { startedAt }),
})

/** Whether the turn's final answer (its last answer that is not commentary) is among the item ids Orbit stored. */
function finalStored(turn: Turn, stored: Set<string>): boolean {
  const final = turn.items.findLast((item): item is AgentMessageItem => item.type === 'agentMessage' && isFinalAnswer(item) && answerText(item) !== null)
  return final !== undefined && stored.has(final.id)
}

const normalizeText = (s: string): string => s.replace(/\s+/g, ' ').trim()

/**
 * Whether the turn ended before `at` (ISO), when Orbit stored a message: then it answered an earlier send. Codex keeps
 * turn times in whole seconds, so a turn that ended in the send's own second counts as not before it.
 */
function endedBefore(turn: Turn, at: string | null): boolean {
  if (turn.completedAt === null || at === null) return false
  return turn.completedAt < Math.floor(Date.parse(at) / 1000)
}

/**
 * Whether the turn carries `sent`, Orbit's last stored user message: its last user message is that text after
 * whitespace normalization (as recovery compares them), or a live voice delegation Orbit has not stored, which the
 * replay emits as the run's last user message itself.
 */
function carries(turn: Turn, sent: string, stored: Set<string>): boolean {
  const last = turn.items.findLast((item) => item.type === 'userMessage')
  if (!last) return false
  const text = userMessageText(last)
  if (delegationInput(text) !== null && !stored.has(last.id)) return true
  return normalizeText(unwrapDelegation(text)) === normalizeText(sent)
}

const mcpName = (item: Extract<ThreadItem, { type: 'mcpToolCall' }>) => `${item.server}.${item.tool}`

function toolSummary(item: ThreadItem): { name: string; summary: string; paths?: string[] } | null {
  switch (item.type) {
    case 'commandExecution':
      // The app-server gives the command as the shell runs it (`/bin/zsh -lc '<script>'`): the script is what ran.
      return { name: 'command', summary: unwrappedScript(item.command) }
    case 'fileChange':
      return { name: 'file change', summary: item.changes.map((c) => c.path).join(', '), paths: item.changes.map((c) => c.path) }
    case 'mcpToolCall':
      return { name: mcpName(item), summary: '' }
    case 'dynamicToolCall':
      return { name: item.tool, summary: '' }
    case 'webSearch':
      // A search that opens or searches in a page has no query: it is named by the page, as its rollout's call is.
      return { name: 'web search', summary: item.query || webSearchTarget(item.action) || '' }
    default:
      return null
  }
}

/** A child's stdio as a link. 'close' (not 'exit') fires after stderr drained, so the tail holds the crash output. */
function childLink(child: ChildLike, bin: string, gone: (message: string) => void): Link {
  const stderrTail = collectStderr(child.stderr)
  let markClosed = () => {}
  const closed = new Promise<void>((r) => (markClosed = r))
  const end = (reason: string) => {
    markClosed()
    gone(withStderr(reason, stderrTail.slice(-STDERR_TAIL)))
  }
  child.on('error', (err) => end(`codex app-server at ${bin} failed: ${err.message}`))
  child.on('close', (code, signal) => end(`codex app-server exited (${signal ? `signal ${signal}` : `code ${code}`})`))
  return { stdin: child.stdin, stdout: child.stdout, connecting: Promise.resolve(), stderrTail, closed, close: () => void child.kill() }
}

/**
 * Orbit's app-server socket as a link: ensures the server, then connects. The handshake waits for the socket.
 * A server that cannot start or answer rejects the connection and ends the link with that error; the
 * socket closing ends it with what the server logged since this connection opened. Nothing starts before the link is
 * returned, so `gone` never runs before its caller holds the link, even for a step that fails at once.
 */
function serverLink(bin: string, args: string[], env: NodeJS.ProcessEnv, gone: (message: string) => void): Link {
  assertCodexBin(bin)
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let lines: WsLines | null = null
  // Closed while the server is still being started: the start's wait ends (it has no time limit of its own).
  const stopping = new AbortController()
  let markClosed = () => {}
  const closed = new Promise<void>((r) => (markClosed = r))
  let finishConnect!: (error?: Error) => void
  const connecting = new Promise<void>((resolve, reject) => {
    finishConnect = (error) => error ? reject(error) : resolve()
  })
  const end = (message: string) => {
    // The message first, so calls still waiting reject with it rather than with the output having closed.
    gone(message)
    stdin.unpipe()
    stdout.end()
    markClosed()
  }
  void Promise.resolve().then(async () => {
    let logFrom: number
    try {
      // Recorded before the server is ensured, so a watcher deciding to stop it meanwhile sees Orbit is back.
      await writeOrbitPresence()
      stopping.signal.throwIfAborted()
      const server = await ensureCodexServer({ bin, args, env, signal: stopping.signal })
      // An older record's key is unknown, read as none (ensureCodexServer does the same).
      link.serverEnvKey = server.envKey ?? ''
      link.binaryReplaced = async () => {
        const current = await binIdentity(bin)
        return current !== '' && current !== server.binIdentity
      }
      logFrom = codexServerLogSize()
      lines = await connectCodexServer(server.sock)
    } catch (err) {
      finishConnect(err as Error)
      return end((err as Error).message)
    }
    if (stopping.signal.aborted) lines.close()
    // A write after the socket closed fails here; the close itself ends the link below.
    lines.stdin.on('error', () => {})
    stdin.pipe(lines.stdin)
    lines.stdout.pipe(stdout, { end: false })
    finishConnect()
    const [{ error }] = await Promise.all([lines.closed, once(lines.stdout, 'end')])
    const reason = error ? `codex app-server connection failed: ${error.message}` : 'codex app-server closed the connection'
    end(withStderr(reason, codexServerLogSince(logFrom)))
  })
  const link: Link = {
    stdin,
    stdout,
    connecting,
    stderrTail: [],
    closed,
    close: () => {
      stopping.abort(new Error('codex app-server connection closed'))
      finishConnect(stopping.signal.reason)
      lines?.close()
    },
  }
  return link
}
