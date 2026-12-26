import type { UserMessage } from '../../shared/attachments'
import type { ReportedCommand } from '../../shared/commands'
import type { BackgroundJob, NormalizedEvent, PermissionProfile, Provider, RequestAnswer, SessionStep } from '../../shared/types'
import { KEEPER_ANSWER_MS } from '../keeper/trust'
import type { Skill } from '../skills/discover'
import type { DotAccount } from './dot/auth'

export type { NormalizedEvent, Provider, RequestAnswer }

// Recheck at preparation boundaries. Reserve the one allowed correction only on dispatch.
export interface DeliveryGuard {
  (dispatch?: boolean): void
  /** Replaying recorded text would lose required staged inputs or authorization. */
  requiresFreshInputs?: boolean
  existingSessionOnly?: boolean
  /** A handoff withdrawn while the recipient is reopening cancels the resume only. */
  resumeSignal?: AbortSignal
  /** Mobile Start can cancel provider preparation until the first write. */
  startSignal?: AbortSignal
  /** Revalidate project access after preparation, before launching a provider in the folder. */
  beforeResume?: () => void
  /** The provider passed the creation guard and is about to create its native session. */
  onNativeCreate?: () => void
  /** Record which stored prompt this dispatch owns, after the guard accepts it. */
  onDispatch?: (runId: string, messageSeq: number) => void
}

/** An explicit withdrawal of authorization before dispatch. The recorded message must stay unsent. */
export class DeliveryCancelledError extends Error {}

/** Preparation ended before the provider received a prompt. */
export class MessageNotDispatchedError extends Error {}

/** Sign-in is required before creation. The provider received no prompt, so a deliberate fresh retry is safe. */
export class SignInBeforeStartError extends Error {}

/** The authorized destination captured in main for a Dot submission. */
export interface DotDestination {
  readonly roomId: string
  readonly account: Readonly<DotAccount>
}

// Only the provider receives this hook. Call after asynchronous preparation, immediately before dispatch.
export interface OutgoingMessage extends UserMessage {
  /** Withdrawal of access abandons setup, even when an ordinary Stop would keep a created session. */
  startSignal?: AbortSignal
  dotDestination?: DotDestination
  /** Check authorization before creating a native conversation, separately from dispatching its first message. */
  beforeCreate?: () => void
  beforeWrite?: () => void
  /** Observe the Gemini prompt boundary for a steer, which may join an active turn. */
  onSteerDispatch?: () => void
  /** An adapter that queues before acceptance supplies its eventual delivery result here. */
  deliveryResult?: (result: Promise<boolean>) => void
}

export interface RunConfig {
  runId: string
  folder: string
  model: string
  effort?: string
  /**
   * Fast mode: Claude's fastMode setting, Codex's priority service tier. When omitted, Claude uses standard speed
   * for this launch and Codex keeps the thread’s tier.
   */
  fast?: boolean
  permissionProfile: PermissionProfile
  nativeRef?: string
  dotDestination?: DotDestination
  /**
   * A new session that starts as a fork of this session of the same provider (its history carried over under the new
   * id: Claude's --fork-session, Codex's thread/fork, agy's ACP session/fork), so the original's own record is never
   * written. Later resumes resume the fork.
   */
  forkFrom?: string
  /**
   * Folders the run works in beside `folder` (absolute, validated in main). Present, even empty, once Orbit has decided
   * the run's folders (Run.extraFoldersSet: every run Orbit started), so the provider takes away any it held before;
   * absent when Orbit never named any (a session taken over from outside). Always absent for a tool-less run: the one
   * config that sets `tools: 'none'` (the Tasks session's, ForYouRunner) names none, so adapters do not check again.
   */
  extraFolders?: string[]
  /** 'none' runs with no tools at all (the Tasks session); absent means the provider's normal tools. */
  tools?: 'none'
  /**
   * The run gets Orbit's session tools (start and list side sessions) as the `orbit` MCP server (sessionTools/launch.ts
   * sessionToolsFor), unless it has no tools. Set for every run the supervisor starts; absent gives none.
   */
  sessionTools?: true
  /**
   * The run can use Chad's Chrome (main/chrome.ts chromeFor): true starts it with Chrome, false without; absent leaves
   * it to the provider's own configuration. A tool-less run never gets Chrome.
   */
  chrome?: boolean
  /** The run's name, for the notification a turn posts when it needs Chad while Orbit is closed. */
  title?: string
  /**
   * The run ends with Orbit (a Tasks run): its process is never kept past a quit, and a quit never waits on its turn.
   * Absent: the run's turn outlives Orbit where its adapter can keep it.
   */
  endsWithOrbit?: true
}

/**
 * Brings the injection folder of a run's working folder up to date (skills/inject.ts refreshInjection): the folder, and
 * the other providers' skills it now holds. Each adapter takes one; tests pass their own, so they never read the
 * developer's skills or write Orbit's data root.
 */
export type InjectSkills = (folder: string) => Promise<{ dir: string; skills: readonly Pick<Skill, 'name' | 'dir'>[] }>

/** The folder whose skills from the other providers a run loads: its working folder, or null for a tool-less run. */
export const skillsFolder = (cfg: { folder: string; tools?: 'none' | undefined }): string | null => (cfg.tools === 'none' ? null : cfg.folder)

/**
 * What reattaching a run at launch found: its process still running and taken back ('attached'), its process ended
 * while Orbit was closed and its output replayed ('replayed'), or nothing to take back ('none').
 */
export type ReattachResult = 'attached' | 'replayed' | 'none'

export type WorkPause = { start: number; end: number | null }

/** One user turn as the provider recorded it. */
export interface ProviderHistoryTurn {
  /** Last observed work before a delayed interruption marker. */
  abandonedAt?: string
  /**
   * The provider's identity for the turn, which a fork's copy of it keeps: a Codex turn's id, or the uuid of the Claude
   * transcript line that began it. Null when the record does not show it (the line that began it lies before the read
   * window); absent for providers that do not read it.
   */
  turnId?: string | null
  /** The client ID of the prompt that began the turn, when the provider reports it. */
  requestId?: string
  /** The prompt; null when the record no longer shows it (outside the read window, or items not loaded). */
  userText: string | null
  /** Latest reply delivered into this already running turn, when recorded separately from its opening prompt. */
  steeredText?: string
  steeredAt?: string | null
  status: 'completed' | 'in_progress' | 'interrupted' | 'failed'
  /** The final assistant answer of a completed turn; null otherwise. */
  assistantFinal: string | null
  /**
   * ISO time the turn started: its prompt, or for a turn whose prompt the record does not show, its first activity
   * read. Null when the record gives no time for it.
   */
  startedAt: string | null
  /** ISO time the turn ended; null while it has no recorded end. */
  endedAt: string | null
  /**
   * ISO time of the turn's last activity the record shows (its last line, or its items' latest time); null when the
   * record gives none. A turn with no recorded end that a later turn follows ended about here (its process died
   * mid-turn). Absent for providers that do not read it.
   */
  lastAt?: string | null
  pauses?: WorkPause[]
}

/**
 * A stretch of background work: from its start to its end (null while it still runs), with its newest sign of life the
 * record shows (a running agent's latest step, a sub-agent rollout's last write); lastAt absent or null when none.
 */
export interface BackgroundSpan {
  worker?: string
  /**
   * Its identity, which a fork's copy of it shares and no other run has: a Claude job's id and start (a resumed agent
   * keeps its id), a Codex sub-agent rollout's name and turn start.
   */
  id: string
  startedAt: string
  endedAt: string | null
  lastAt?: string | null
  pauses?: WorkPause[]
  /**
   * Its own record times it (a Codex sub-agent's turn, from the rollout it writes): it counts from start to end as is, and
   * while it runs to its own last write, never kept alive by its session's signs.
   */
  ownRecord?: true
}

/** A provider's own record of a session, oldest turn first. */
/**
 * The longest a provider history read or a reattach may take at launch, timed once the provider is connected
 * (ProviderAdapter.connected): a read past it leaves the run interrupted (retried next launch). The provider's own
 * start has no time limit (it waits on the process); launch waits this long for it too, then holds a run whose
 * provider is still starting rather than settle it.
 */
export const HISTORY_READ_TIMEOUT_MS = 10_000

/** How long before a quit's deadline Claude's waits for its keepers end, so what never arrived is still marked. */
export const CLAUDE_DISPOSE_MARGIN_MS = 250
/**
 * How long before the end of its time at a quit (the quit's deadline, or CODEX_DISPOSE_MS) Codex's waits end, so the
 * server is still stopped or the watcher started inside it.
 */
export const CODEX_DISPOSE_MARGIN_MS = 750
/**
 * The most a quit gives Codex's connection, voice stops and server check, ahead of its watcher's time to answer
 * (QUIT_MS): a slow app-server or a voice stop gains nothing from more.
 */
export const CODEX_DISPOSE_MS = 5000
/**
 * The longest a quit's Codex letting go waits for the launch's stop of the watcher a quit left (letRunsGo's `first`),
 * which takes about 165 ms in practice.
 */
export const OLD_WATCHER_STOP_MS = 2000

/**
 * Each adapter's time at a quit to let go of its runs (supervisor.ts letRunsGo, its dispose), so a keeper or watcher
 * started just before the quit passes its launcher check while Orbit still runs: the longest a new one may take to
 * answer (trust.ts KEEPER_ANSWER_MS) and the adapter's margin. Claude's keepers get it at once; Codex's watcher gets it
 * after the wait for the old watcher's stop and Codex's own steps before it starts the watcher (the connection, the
 * voice stops, the server check), which end CODEX_DISPOSE_MARGIN_MS before CODEX_DISPOSE_MS has passed.
 */
export const QUIT_MS = {
  claude: KEEPER_ANSWER_MS + CLAUDE_DISPOSE_MARGIN_MS,
  codex: OLD_WATCHER_STOP_MS + (CODEX_DISPOSE_MS - CODEX_DISPOSE_MARGIN_MS) + KEEPER_ANSWER_MS + CODEX_DISPOSE_MARGIN_MS,
} as const

/** The longest a quit waits for the adapters to let go of their runs: the longer of their times (QUIT_MS). */
export const QUIT_LET_GO_MS = Math.max(QUIT_MS.claude, QUIT_MS.codex)

export interface ProviderHistory {
  turns: ProviderHistoryTurn[]
  /** ISO time of the newest activity anywhere in the record; null when it has none. */
  lastActivityAt: string | null
  /**
   * How finely the record keeps its times: 'ms', or 's' for whole seconds (Codex), which recovery compares at second
   * granularity.
   */
  precision: 'ms' | 's'
  /** ISO time the session started, when the record shows it; absent or null when it does not. */
  startedAt?: string | null
  /** The model the session last ran on, when the record shows it; absent when it does not. */
  model?: string
  /**
   * The last turn is waiting on a question the agent asked the person: Claude's AskUserQuestion, unanswered, or the
   * question a Claude desktop turn ended on in the app's next-step box, while nothing has followed it.
   */
  awaitingUser?: boolean
  /**
   * The background jobs (shells, subagents) the session started and has not seen end, as of its newest whole line, a
   * running agent with its latest step (Claude, and Codex's running `thread_spawn` sub-agents); absent when none, or
   * for providers that do not record them.
   */
  jobs?: BackgroundJob[]
  /**
   * The jobs could not be read this time (Codex: the sub-agent listing failed), so `jobs` says nothing: the jobs stored
   * from an earlier read stand, where an absent or empty `jobs` alone means none run.
   */
  jobsUnread?: boolean
  /**
   * The background work the session ran beside its turns, as the agent hours count it: Claude's background agents,
   * shells and workflows (a loop waiting to fire is not work; each firing is a turn), and Codex's sub-agent threads'
   * turns. Absent when none is known, or for providers that do not record it.
   */
  background?: BackgroundSpan[]
  /**
   * While the last turn is in progress (openElsewhere included): its latest step, as the thread view shows it (its
   * newest tool call, else its newest line of text); absent once it ended, or while it shows no step yet. Codex gives
   * it only for a turn open elsewhere: one in progress on Orbit's own app-server is a run Orbit drives, whose events
   * give its step.
   */
  step?: SessionStep
  /**
   * The last turn reads interrupted here but is still open in another process (a Codex thread the Codex app runs).
   * Recovery keeps the status as read; watching outside sessions treats such a turn as in progress.
   */
  openElsewhere?: boolean
}

/** What Orbit stored about a run's last turn: its last user message, and whether anything was stored after it. */
export interface StoredTurn {
  /** The full text the agent received with the last user message; null when the run has none. */
  lastUserText: string | null
  /** ISO time Orbit stored that message (before sending it). */
  lastUserAt: string | null
  /** Any event was stored after that message. */
  hasLaterEvent: boolean
  /** That message is the run's first user message. */
  isFirst: boolean
}

/** A provider's interactive TUI on a session (ProviderAdapter.terminalLaunch): what Orbit's terminal runs. */
export interface TerminalLaunch {
  file: string
  args: string[]
  /** Its whole environment, as the provider's own children get it; the terminal drops Orbit's own variables (ptyEnv). */
  env: NodeJS.ProcessEnv
  /** Ends what the launch set up for it (Codex's relay), once the terminal's program ended or could not start. */
  end?: () => void
}

/** An adapter's own process for a run's session (ProviderAdapter.hold). */
export interface AdapterHold {
  live: boolean
  /** When its last process for the run ended (epoch ms); null when none did this launch. */
  goneAt: number | null
}

/**
 * What a Stop left. `shortfall`: why it fell short of all it does, for the run's error. `unfinished`: whether the run
 * still has something running that Stop could not stop (a Codex goal whose pause was refused, a Claude loop not
 * confirmed cancelled), so Stop stays offered; undefined when this Stop could not tell, which leaves it as it was.
 */
export interface StopOutcome {
  shortfall?: string
  unfinished?: boolean
}

/** Observations from one running provider session. Never a grant, a credential or a tool schema. */
export interface ConnectorHint {
  name: string
  enabled?: boolean
  callable?: boolean
  needsAuth?: boolean
  tools?: readonly string[]
}

export interface ProviderAdapter {
  dotDestination?(): DotDestination | null
  /** On-demand only. Missing or incomplete provider evidence is normal. */
  connectorSnapshot?(runId: string, signal?: AbortSignal): Promise<readonly ConnectorHint[] | undefined>
  /** Only a dedicated per-session process. Never a server shared between runs. */
  previewPid?(runId: string): number | undefined
  readonly provider: Provider
  /**
   * Starts a session with its first message (its images as saved under Orbit's attachments folder). `signal` is the
   * send's (the supervisor aborts it when a Stop begins): aborted before the message reaches the session, the start
   * rejects with StoppedBeforeSendError and the message is never sent.
   */
  start(cfg: RunConfig, firstMessage: OutgoingMessage, signal?: AbortSignal): Promise<{ nativeRef: string }>
  /**
   * Sends a message (its images as saved under Orbit's attachments folder); steers or queues if mid-turn. Aborted
   * (`signal`, as for start) before the message reaches the session, it rejects with StoppedBeforeSendError.
   */
  send(runId: string, message: OutgoingMessage, signal?: AbortSignal, onNewTurn?: () => UserMessage): Promise<void>
  /**
   * Throws when the message calls a command this provider cannot run as given (a /goal with no objective, a Codex
   * command with attached files), so it is refused before anything is recorded. Absent: every message can be sent.
   */
  checkMessage?(message: UserMessage): void
  /**
   * Rejects when a new run on `model` cannot start now (Codex: an OpenRouter model with no OpenRouter key), so it is
   * refused before the run is written. Absent: every model of the provider can start.
   */
  checkModel?(model: string): Promise<void>
  /** Checks the CLI and explicitly required PATH executables without starting a side session. */
  checkLaunch?(requiredCommands: readonly string[]): Promise<void>
  /**
   * Idempotent: an adapter MUST no-op when it already holds a live session for cfg.runId
   * (for example after interrupt(), when the CLI process is still alive). `signal` is the send's it resumes for (as
   * for send): an adapter that starts a process for the session refuses (StoppedBeforeSendError) once it aborted.
   */
  resume(cfg: RunConfig & { nativeRef: string }, signal?: AbortSignal, beforeResume?: () => void): Promise<void>
  /** The live session's speed when its provider can identify it as Fast or Standard. */
  reportedFast?(runId: string): boolean | undefined
  /**
   * Stops the run's turn (Stop). Resolves to what the Stop left (StopOutcome); a bare string is only its shortfall, and
   * nothing is nothing to say. `loopCfg` is given when the run's record shows a loop scheduled (Claude's /loop), or its
   * last Stop left something unfinished (Run.stopUnfinished): the adapter ends it whether or not it holds a live process
   * for the run.
   */
  interrupt(runId: string, loopCfg?: RunConfig & { nativeRef: string }): Promise<StopOutcome | string | void>
  /** A turn the adapter can interrupt without sending a Stop to a successor. */
  currentStopTurn?(runId: string, nativeRef: string): string | undefined
  interruptCurrentTurn?(runId: string, nativeRef: string, turnId: string, beforeWrite: () => void): Promise<boolean>
  /** Answers an open request. */
  answer(runId: string, providerRequestId: string, answer: RequestAnswer, generation?: string): Promise<void>
  stop(runId: string): Promise<void>
  /**
   * The run's extra folders changed to `extraFolders` (absolute, as RunConfig.extraFolders; empty when none are left):
   * the adapter applies them to a live session. Absent: the next start or resume carries them.
   */
  foldersChanged?(runId: string, extraFolders: string[]): void
  onEvent(cb: (runId: string, e: NormalizedEvent) => void): () => void
  /**
   * Read-only: the provider's own record of the session nativeRef, for recovery after a restart. Null when no
   * record exists; throws when a record may exist but cannot be read. Cancellation stops further pages.
   * Incremental readers can request recent history through a turn id or end time (epoch ms).
   * Providers without backward paging may return more.
   */
  readHistory(nativeRef: string, signal?: AbortSignal, through?: string | number): Promise<ProviderHistory | null>
  /**
   * Whether the provider ever created the session nativeRef (its record exists), for a provider whose session id Orbit
   * picks before the CLI has it: a start that failed first leaves an id nothing can resume. Absent: the provider made the
   * id itself, so it exists.
   */
  hasRecord?(nativeRef: string): Promise<boolean>
  /**
   * Whether a process of the adapter's holds the run's session now. Absent: the adapter cannot tell, and Orbit never
   * reads its sessions as continued elsewhere.
   */
  hold?(runId: string): AdapterHold
  /** The installed CLI's version ("2.1.319"); null when it is not found or does not read. Absent: not tracked. */
  cliVersion?(): Promise<string | null>
  /**
   * Another process holds the run's session now: the adapter's idle process for it writes nothing more and is stopped
   * once the background jobs it started have ended. A no-op when it holds none. Absent: nothing to release.
   */
  releaseWhenIdle?(runId: string): void
  /**
   * The provider's own interactive TUI on the run's session, for Orbit's terminal panel: the program, its arguments
   * (the same session, with the run's settings and Orbit's session tools where the CLI takes them) and environment. It
   * runs in the run's folder. Absent: the provider has no TUI Orbit can open on a session.
   */
  terminalLaunch?(cfg: RunConfig & { nativeRef: string }): Promise<TerminalLaunch>
  /**
   * Whether the TUI and Orbit's own process can write the session at once. True (Codex): the TUI joins the session Orbit
   * drives, live. False or absent: only one writes at a time, so the TUI takes the session while it runs (stepAside).
   */
  readonly terminalShares?: boolean
  /** A terminal terminalLaunch opened on the session ended (each launch is ended once). */
  terminalEnded?(nativeRef: string): void
  /**
   * Orbit's terminal takes the run's session: resolves once no process of the adapter's writes it, its idle process
   * stopped (after the background jobs it started end) and gone. Refuses when one runs out of reach. Absent: nothing of
   * the adapter's holds a session between turns. Once `signal` aborts (the terminal's start was cancelled), it stops
   * waiting and rejects with the signal's reason, leaving the session Orbit's where it still can.
   */
  stepAside?(runId: string, signal?: AbortSignal): Promise<void>
  /**
   * At launch, takes back a run whose process outlived the last Orbit: the run's events continue from where Orbit
   * left off, each once. Absent: the adapter's processes end with Orbit, and the run is reconciled from its record.
   * Once `signal` aborts (the attempt's deadline passed, and the run is reconciled instead), the adapter undoes what it
   * registered for the run and resolves 'none': a late attach never adds a session or an event to the run. `deadline`
   * (epoch ms) is when that abort comes, so what the adapter waits on can end before it.
   */
  reattach?(cfg: RunConfig & { nativeRef: string }, signal?: AbortSignal, deadline?: number): Promise<ReattachResult>
  /**
   * Resolves once the adapter's provider is started and connected to (starting it when it is not), rejecting when that
   * fails. No time limit of its own: a start waits on the process for as long as it runs. Launch waits on it before a
   * reattach or history read is timed. Absent: the adapter has no connection to wait on.
   */
  connected?(): Promise<void>
  /**
   * After a reattach took nothing back (or failed, or timed out, then `why`): whether the run's process still runs out
   * of this Orbit's reach, and if so why, naming it (the error the run shows). The adapter then counts the run as held
   * (hold, ownPids), so nothing reads its session as continued elsewhere, and a resume tries to take it back instead of
   * starting a second process. Null when no process of the run's runs. Absent: the adapter cannot tell.
   */
  unreachable?(runId: string, why?: string): Promise<string | null>
  /**
   * Whether this Orbit holds a live process for the run, idle or not, that still answers its own tool approvals (not
   * released to another process). For a run that has not ended (RunSupervisor.drivesSession), those approvals become
   * Needs you cards, so the permission hook leaves the session to that flow: a background agent can still ask after the
   * turn ended. The hook cannot tell processes apart, so while it holds, a second process resumed on the same session
   * elsewhere gets its own app's prompt instead of Orbit's outside approval box. Absent: only a running turn counts.
   */
  holdsLive?(runId: string): boolean
  /**
   * Whether a process of the adapter's runs the run's agent now (Claude: its child, or a keeper out of reach; Codex: the
   * thread loaded in Orbit's app-server; Gemini: the session in Orbit's agy child), idle or mid-turn. The run's
   * session tools relay is a child of that process, so Orbit's session tools take calls only from a run for which this
   * holds (RunSupervisor.agentLive). Absent: none does.
   */
  runsAgent?(runId: string): boolean
  /**
   * Chad changed the run's speed mid-session: the session's next messages run at it as soon as the CLI can (Codex: the
   * next turn; Claude: once its child can be relaunched without cutting a turn or job short). A no-op when no session
   * is live: the next launch reads the run's speed. Absent: speed is fixed for the session.
   */
  setFast?(runId: string, fast: boolean): void
  /**
   * Chad changed the run's effort mid-session (one of effortsFor(model)): the session's next messages run at it as soon
   * as the CLI can (Codex: every turn from the next; Claude: a relaunch, as for speed; Gemini: the live session's
   * thought_level, set at once). Null after a switch to a model whose default effort is none: the session leaves the
   * level it ran at for the CLI's own default where the CLI has a way to (Claude: a relaunch without --effort; Codex
   * names none from the next turn, the thread keeping its level; Gemini keeps its thought_level, agy always holding
   * one). A model the catalog has a default effort for never gets null here: the switch names that default. Rejects
   * when the CLI refuses it, and the run keeps its effort. A no-op when no session is live: the next launch reads the
   * run's effort. Absent: effort is fixed for the session.
   */
  setEffort?(runId: string, effort: string | null, beforeWrite?: () => void): void | Promise<void>
  /**
   * Chad switched the run to another model of the same provider mid-session: the session's next messages run on it as
   * soon as the CLI can (Codex: every turn from the next; Claude: a relaunch, as for speed; Gemini: the live session's
   * model option, set at once). The supervisor tells setFast and setEffort separately when the switch changes them.
   * Rejects when the CLI refuses it, and the run keeps its model. A no-op when no session is live: the next launch reads
   * the run's model. Absent: the model is fixed for the session.
   */
  setModel?(runId: string, model: string, beforeWrite?: () => void): void | Promise<void>
  /**
   * Retires a session the provider lists in its own app, so it leaves that list (Codex: thread/archive). Absent when
   * the provider has no such list to tidy (Claude), and a retired session is then left as is.
   */
  archive?(nativeRef: string): Promise<void>
  /** The live process's own command list for the run; null when the adapter holds no live process for it. Absent: not reported. */
  commands?(runId: string): Promise<ReportedCommand[] | null>
  /** Updates the provider's installed plugins before a second menu listing. */
  refreshPlugins?(): Promise<void>
  /** A command list without a live session (Codex only). Absent: only a live process reports commands. */
  folderCommands?(folder: string): Promise<ReportedCommand[]>
}

/**
 * The provider no longer holds this request: it resolved it, the turn ended, or the process restarted. An answer
 * can never be delivered, so the caller expires the request instead of offering it again.
 */
export class RequestGoneError extends Error {
  override readonly name: string = 'RequestGoneError'
}

export class RequestChangedError extends RequestGoneError {
  override readonly name = 'RequestChangedError'
}

/** How the Codex app-server refuses a thread another process (the Codex app) holds open. */
export const WRITER_HELD_RE = /already has an active writer/

/**
 * The run's process runs on out of this Orbit's reach (another Orbit, a second build on the same data, holds its
 * keeper): nothing was sent to it, and the run and its requests are left as they were. The single-instance lock
 * (./launch instanceLock) keeps a second Orbit off the real data root, but a launch on an ORBIT_HOME takes no lock, so
 * two Orbits (a worktree build and a check, say) can still share one data root and its keepers: this stays.
 */
export class ProcessAwayError extends Error {
  override readonly name = 'ProcessAwayError'
}

/** What a run shows, and a send to it says, while its provider is still starting at launch (it is held, not settled). */
export const providerStartingMessage = (name: string): string =>
  `${name} is still starting; Orbit takes this session back as soon as it answers.`

/** What a send, interrupt or answer on a run held by another Orbit says (ProcessAwayError), naming its keeper when known. */
export const processAwayMessage = (keeperPid?: number | null): string =>
  `This session is still running in the background in another Orbit${keeperPid ? ` (keeper pid ${keeperPid})` : ''}; try again once it lets go.`

/**
 * The provider refused to resume or write to a session another process holds open (the Codex app has the thread).
 * The message is the provider's own, so a failure recorded on a run still reads as this one (WRITER_HELD_RE).
 */
export class WriterHeldError extends Error {
  override readonly name = 'WriterHeldError'
  /** The run's event for the message the hold refused, recorded and not marked unsent yet (RunSupervisor.sendRefused). */
  messageSeq?: number
}

/** Why a message cannot go to a run while its Stop is under way. */
export const STOP_UNDER_WAY = 'Stopping: send again once Stop has finished.'

/**
 * A message a Stop refused after it was handed over (its send's signal aborted while its session was being prepared, or
 * once the run recorded it): the supervisor records it as not delivered, and its files stay with that record.
 */
export class StoppedBeforeSendError extends Error {
  constructor() {
    super(STOP_UNDER_WAY)
  }
}

/** Refuses a message whose send a Stop came to (its signal aborted) before it reached the session. */
export function assertNotStopped(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new StoppedBeforeSendError()
}
