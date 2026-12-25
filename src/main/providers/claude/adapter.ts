import type { McpProgress } from '../mcpProgress'
import { trackerWrite, type TrackerWrite } from '../../tickets/trackerWrite'
import type { OutgoingMessage } from '../types'
import { spawn as spawnChild } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { homedir } from 'node:os'
import { basename } from 'node:path'
import { PassThrough } from 'node:stream'
import { firstTargetString, TOOL_SUMMARY_KEYS } from '../../../shared/toolTarget'
import { errorMessage } from '../../../shared/errors'
import { isRecord } from '../../../shared/guards'
import { projectGrant } from '../../approvals/protocol'
import { APPROVAL_DECISIONS, type BackgroundJob } from '../../../shared/types'
import { TERMINAL_CHILD_STUCK, TERMINAL_JOBS } from '../../../shared/terminal'
import type { ReportedCommand } from '../../../shared/commands'
import type { RemoteControlStatus } from '../../../shared/remoteControl'
import { assertCommandsOnPath, collectStderr, EventHub, reportedCommands, retryingLookup, STDERR_TAIL, withStderr } from '../common'
import type { ChildLike } from '../common'
import { base64Bytes, checkMessageFiles, fileLines, type StoredAttachment, type UserMessage } from '../../../shared/attachments'
import { joinParagraphs, latestHeadline } from '../../../shared/text'
import { sameFolders } from '../../../shared/extraFolders'
import { loadAttachments } from '../../attachments'
import { isMissing } from '../../fsErrors'
import { parseJsonObject } from '../../jsonl'
import {
  attachKept,
  discardKeeperGen,
  keeperAlive,
  KeeperRefusedError,
  keeperGens,
  KeptChild,
  markReleased,
  readDeadKeeper,
  readKeptChild,
  readKeeperMeta,
  releasedAs,
  removeKeeperGen,
  spawnKept,
  type DeadKeeper,
} from '../../keeper/client'
import type { KeeperLaunch } from '../../keeper/mode'
import type { KeeperExit, KeptLine } from '../../keeper/protocol'
import { sleep, unlessAborted, waitAtMost } from '../../timeout'
import { assertNotStopped, CLAUDE_DISPOSE_MARGIN_MS, DeliveryCancelledError, HISTORY_READ_TIMEOUT_MS, ProcessAwayError, processAwayMessage, QUIT_MS, RequestGoneError, skillsFolder, StoppedBeforeSendError } from '../types'
import type { AdapterHold, ConnectorHint, InjectSkills, NormalizedEvent, ProviderAdapter, ProviderHistory, ReattachResult, RequestAnswer, RunConfig, StopOutcome, TerminalLaunch } from '../types'
import { buildClaudeArgs, buildStopLoopArgs, keptChildOf, type ClaudeLaunch } from './args'
import { connectorHints } from './connectors'
import { claudeProjectsDir, findTranscript, pendingClaudeJobs, readClaudeHistory } from './history'
import { cronIds, stopLoopAllows, stopLoopText } from './stopLoop'
import { assertClaudeBin, claudeChildEnv, claudeSessionEnv, resolveClaudeBin } from './binary'
import { claudeVersionReader, runClaudeVersion } from './version'
import { fastUnavailable, findModel, SPEED_WAITS } from '../../../shared/models'
import {
  controlError,
  controlRequest,
  controlResponse,
  isInline,
  readMessages,
  userMessage,
  writeMessage,
  type AllowRule,
  type CanUseToolRequest,
  type PermissionResult,
  type PermissionRule,
  type StreamMessage,
} from './stream'

export interface ClaudeAdapterOptions {
  mcpProgress?: McpProgress
  trackerRefused?(runId: string, operation: TrackerWrite): void
  /** Defaults to ORBIT_CLAUDE_BIN, then the first `claude` on Orbit's PATH. */
  binPath?: string
  env?: NodeJS.ProcessEnv
  /**
   * Default: each child under its own run keeper (spawnKept), so it outlives Orbit; a run that ends with Orbit
   * (cfg.endsWithOrbit, Tasks') as a plain child. Tests supply their own.
   */
  spawn?: (bin: string, args: string[], cwd: string) => ChildLike
  /** How a run keeper is started. Default: Orbit's own binary on the built keeper; tests run it from its source. */
  keeperLaunch?: KeeperLaunch
  /** Orbit picks the Claude session id; tests pin it. */
  newSessionId?: () => string
  /** The installed Claude Code version; default: `claude --version`, read again when the install changes. */
  cliVersion?: () => Promise<string | null>
  /** How long to wait for the CLI to acknowledge a control request. */
  controlTimeoutMs?: number
  /**
   * The longest a reattach waits, from its start, for the lines of the requests its keeper says are open. Default
   * REQUESTS_BACK_MS.
   */
  requestsBackMs?: number
  /** How long an idle child (no turn, no open request, no background job) lives without activity before it is stopped. */
  idleTimeoutMs?: number
  /** The quiet a child at a stale speed or effort gets before it is stopped. Default: STALE_GRACE_MS. */
  staleGraceMs?: number
  /**
   * The background jobs (shells, agents) the session's record shows still running, by liveBackgroundJobs' rule; an
   * idle child is kept while there are any, since stopping it ends them. Default: read from the session's transcript.
   */
  pendingJobs?: (nativeRef: string) => Promise<BackgroundJob[]>
  /** How often a quiet child with jobs running (or a released one) is checked again. Default: JOBS_CHECK_MS. */
  jobsCheckMs?: number
  /** How long Stop waits for the turn that cancels the session's loops before it stops that child. Default: STOP_LOOP_MS. */
  stopLoopMs?: number
  /**
   * Where each kept run's turn state and handled-line cursor (KeptState) are stored, in the same commit as the events a
   * line produced, so a reattach after any crash handles each line once. Orbit passes its database's
   * (store/runs.ts keeperStateStore); the default keeps them in memory, which a new adapter does not see.
   */
  keeperState?: KeeperStateStore
  /** Brings the folder's injection folder (the other providers' skills under `.claude/skills`) up to date, for --add-dir. Required, so none skips the built-ins (skillInjector). */
  injectSkills: InjectSkills
  /** remoteControlStatus says something new: the setting, the account's availability, or an error. */
  onRemoteControlChange?: () => void
}

/** Where a kept run's turn state is stored (ClaudeAdapterOptions.keeperState). */
export interface KeeperStateStore {
  /** What was last stored for the run (a KeptState as JSON-safe data), or null. */
  read(runId: string): unknown
  /**
   * Runs `handle`, which emits a kept line's events (or none), and stores what it returns in the same commit: a
   * generation's last line handled, with the turn state when that changed. Null stores nothing.
   */
  commit(runId: string, handle: () => KeptWrite | null): void
  /** Drops a generation's last line handled, once its folder went. */
  forget(runId: string, gen: string): void
}

/** A KeeperStateStore in memory: what a new adapter, as a new Orbit, does not see. */
export function memoryKeeperState(): KeeperStateStore {
  const states = new Map<string, { turn: KeptTurn | null; handled: Record<string, number> }>()
  return {
    read: (runId) => {
      const s = states.get(runId)
      return s ? { ...s.turn, handled: { ...s.handled } } : null
    },
    commit: (runId, handle) => {
      const w = handle()
      if (!w) return
      const s = states.get(runId)
      states.set(runId, { turn: w.turn ?? s?.turn ?? null, handled: { ...s?.handled, [w.gen]: w.n } })
    },
    forget: (runId, gen) => void delete states.get(runId)?.handled[gen],
  }
}

/** A stopped child's pid stays Orbit's this long (ownPids), while its registry record may outlive it. */
export const RECENT_PID_MS = 2 * 60_000

/** While a quiet child's record shows background jobs running, it is checked again this often. */
export const JOBS_CHECK_MS = 60_000

/** The longest Stop waits for the turn that cancels a session's loops (stopLoopText) before it stops that child. */
export const STOP_LOOP_MS = 60_000

/** What Stop records as the run's error when the session's record still shows a loop after the cancelling turn. */
export const LOOP_STILL_SCHEDULED = 'The loop may still be scheduled: Claude did not cancel it.'
/** Stop's shortfall when the session's record could not be read to see whether a loop is scheduled. */
export const LOOP_UNVERIFIED = "Stop could not read this session's record, so a loop it scheduled may still be scheduled."
/** Stop's shortfall when the session's process did not exit, even killed outright: nothing may resume the session beside it. */
export const LOOP_PROCESS_STUCK = "The loop may still be scheduled: the session's process did not exit, so Orbit could not cancel it. Stop again to retry."
/**
 * Stop's shortfall when the session's child still runs a shell or an agent besides its loop: ending the loop takes
 * stopping that child, which would end them too, so the child and its loop stay.
 */
export const LOOP_KEPT_FOR_JOBS =
  'The loop is still scheduled: a background job (a shell or an agent) still runs in this session, and cancelling the loop would stop it. Stop again once it is done.'

export const NOT_LOGGED_IN = 'claude is not logged in. Run `claude` in a terminal and sign in.'
/** Why Remote Control is unavailable: the latest initialize answered remote_control_available false. */
export const REMOTE_CONTROL_UNAVAILABLE = 'Your Claude account or plan does not offer Remote Control.'
export const DECLINED = 'Declined in Orbit'
const LOGIN_RE = /not logged in|please run \/login/i
const QUESTION_TOOL = 'AskUserQuestion'
const CONTROL_TIMEOUT_MS = 10_000
const IDLE_TIMEOUT_MS = 10 * 60_000
/**
 * The longest a reattach waits, from its start, for the lines of the requests its keeper says are open: clearly inside
 * the supervisor's reattach deadline (HISTORY_READ_TIMEOUT_MS), as a bound for a reattach given no deadline.
 */
const REQUESTS_BACK_MS = HISTORY_READ_TIMEOUT_MS / 2
/** How long before a reattach's deadline its wait for the open requests ends, so the attempt still ends in time. */
const REQUESTS_BACK_MARGIN_MS = 500

/** What a run asked for fast mode hears when Claude Code runs it at standard speed. */
export const FAST_DECLINED =
  'Claude Code is running this session at standard speed: fast mode is not available on this account (check usage credits, and that your organization allows fast mode).'
/** What a fast run on a model this Claude Code is too old for hears: it runs at standard speed until the CLI updates. */
export const fastNeedsCli = (needs: string, has: string): string =>
  `Claude Code is running this session at standard speed: fast mode on this model needs Claude Code ${needs} or later, and this Mac has ${has}.`
/**
 * The launch settings a child runs at for its whole life: --model, fastMode, --effort (null: none passed) and, when
 * known, the skills folder it was given (--add-dir; null: none).
 */
interface Launch {
  model: string
  fast: boolean
  effort: string | null
  skillsDir?: string | null
  /** The extra folders it was given (--add-dir each); absent reads as none. */
  extraFolders?: string[]
}
const launchOf = (cfg: RunConfig): Launch => ({ model: cfg.model, fast: cfg.fast === true, effort: cfg.effort ?? null, extraFolders: cfg.extraFolders ?? [] })
/** The child runs on another model, speed or effort than its session asks (setModel, setFast or setEffort since it launched). */
const settingsStale = (session: Session, proc: Proc): boolean => {
  const asked = launchOf(session.cfg)
  return proc.model !== asked.model || proc.fast !== asked.fast || proc.effort !== asked.effort
}
/** The child was launched with other extra folders than its session asks now (the list reaches the session at resume). */
const foldersStale = (session: Session, proc: Proc): boolean => !sameFolders(proc.extraFolders, session.cfg.extraFolders ?? [])
/** Said once per pending change when a child at another folder list is kept for its background jobs (dropStaleIdle). */
export const FOLDERS_WAIT = "Folder changes apply once this session's background jobs finish"
/** What a stale child kept for now says: a model, speed or effort change first (SPEED_WAITS), else a folder change; null for neither. */
const waitNotice = (session: Session, proc: Proc): string | null =>
  settingsStale(session, proc) ? SPEED_WAITS : foldersStale(session, proc) ? FOLDERS_WAIT : null
/** Whether `notice` says a launch change waits (waitNotice). */
const isLaunchWait = (notice: string | null): boolean => notice === SPEED_WAITS || notice === FOLDERS_WAIT

/**
 * The child must be relaunched (settingsStale, foldersStale, or it cannot see the skills it is to load: blind): it is
 * stopped once that is safe, and the next send resumes the session in a new child.
 */
const launchStale = (session: Session, proc: Proc): boolean => proc.blind || settingsStale(session, proc) || foldersStale(session, proc)
/**
 * Said after each message written to a child that cannot see the skills it is to load (blind), by what keeps it from
 * being relaunched (M3, N4): its turn (or a request or message it holds), its background jobs, or the quiet wait the
 * idle path gives it when its record cannot be read.
 */
export const SKILLS_WAIT = {
  turn: "Skills from other providers load once this session's turn ends: this message went to Claude Code without them.",
  jobs: "Skills from other providers load once this session's background jobs end: this message went to Claude Code without them.",
  quiet: "Skills from other providers load once this session is quiet (Orbit could not read its background jobs): this message went to Claude Code without them.",
} as const
/** Said once per child when a reload with nothing injected is refused or unanswered and the send goes on (N1). */
export const SKILLS_STALE = 'Claude Code could not reload its skills: skills from other providers removed since this session started may still be listed until it restarts.'
/** The quiet a child at a stale launch gets after a turn before it is stopped: a message queued in that turn starts within it. */
export const STALE_GRACE_MS = 3_000
/** How long a stopped child gets to exit: a new child of its run waits that long at most, and Stop's loop path then kills it outright (stoppedChild). */
const RELAUNCH_EXIT_MS = 3_000
/** How often stepAside looks whether the released child has gone. */
const STEP_ASIDE_POLL_MS = 100
/** How long a child killed outright (SIGKILL) gets to exit before Orbit treats it as still running. */
const KILL_WAIT_MS = 2_000

/** Resolves once the child closed (its process exited and its stdio drained). */
const closeOf = (child: ChildLike): Promise<void> => new Promise((resolve) => child.on('close', () => resolve()))

/**
 * Whether a child already told to stop has exited (`closed`): one still running after RELAUNCH_EXIT_MS is killed
 * outright (SIGKILL) and given KILL_WAIT_MS more; false if it is running even then.
 */
async function stoppedChild(child: ChildLike, closed: Promise<void>): Promise<boolean> {
  if (await waitAtMost(closed, RELAUNCH_EXIT_MS)) return true
  child.kill('SIGKILL')
  return waitAtMost(closed, KILL_WAIT_MS)
}
/** Leads a temporary standard-speed notice; fast mode stays on for the run and comes back once the cause clears. */
export const FAST_PAUSED = 'Claude Code is at standard speed for now:'
export const FAST_COOLDOWN = `${FAST_PAUSED} fast mode hit its rate limit and turns back on by itself after a cooldown.`
/** The key of the notification Claude Code sends each turn a fast request is retried at standard speed for want of usage credits. */
const FAST_OVERAGE_KEY = 'fast-mode-overage-rejected'

/** The CLI answered a control request with an error (one it never answered rejects otherwise). */
class ControlRefused extends Error {}

interface Control {
  /** With the answer's body, when it has one. */
  resolve: (response: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/** One `claude` child. Request ids are scoped to it, so answers dedupe per process. */
interface Proc {
  child: ChildLike
  gone: boolean
  stopped: boolean
  requests: Map<string, CanUseToolRequest>
  answered: Set<string>
  controls: Map<string, Control>
  stderrTail: string[]
  /** A kept child's keeper generation; null for a plain child. */
  gen: string | null
  /** A kept child's last stdout line handled (the keeper numbers them from 1); 0 for none. */
  handledN: number
  /** The turn state last stored for this kept child; null before its first. */
  storedTurn: KeptTurn | null
  /** Orbit let go of this kept child (dispose at quit): nothing more it says is this Orbit's, and its folder stays. */
  detached: boolean
  /**
   * The requests a reattached keeper says its child still waits on (hello.open): a replayed request line already
   * handled opens again only when listed here, since one not listed was answered and the child has the answer.
   */
  reopen: Set<string>
  /**
   * A write made an idle kept child busy, and the keeper has not taken it in yet: the stored turn state stays idle
   * until it has ('delivered'), so a crash before that settles as delivery uncertain, never as a turn that died.
   */
  busyUndelivered: boolean
  /** The --model it launched with, judged as `fast` is. */
  model: string
  /** The fastMode it launched with: a child at another speed than its session asks is stopped once safe (launchStale). */
  fast: boolean
  /** The --effort it launched with (null: none), judged as `fast` is. */
  effort: string | null
  /**
   * Messages written to this child less the turns it has begun: above 0, one may still be queued in the CLI (written
   * mid-turn, its turn not begun even after the result), so the child is not stopped early for a stale launch
   * (dropStaleIdle). A message the CLI folds into a running turn begins none and keeps this above 0: the child then
   * waits out STALE_GRACE_MS as before.
   */
  unstarted: number
  /** The commands the CLI last reported (initialize's answer, then commands_changed); null before any. */
  commands: ReportedCommand[] | null
  /** The commands its latest system/init lists as working only in the CLI's own terminal; null before the first. */
  terminalCommands: ReadonlySet<string> | null
  /** Only the latest live init server list. Project hints on demand, never from keeper replay. */
  connectorServers?: unknown
  /** The injected skills it loaded (Injected.loaded); null when unknown (taken back from its keeper) or tool-less. */
  skills: string | null
  /**
   * The skills folder it was launched with (--add-dir): null for none (a kept child an Orbit from before skills
   * launched), undefined when unknown (a kept child whose config does not read).
   */
  skillsDir: string | null | undefined
  /** The extra folders it launched with (--add-dir each), judged as `fast` is. */
  extraFolders: string[]
  /** It cannot see the skills it is to load (launched without that folder): relaunched once that is safe (launchStale). */
  blind: boolean
  remote: RemoteBridge
}

/**
 * A child's Remote Control, which opens its session in the Claude app and claude.ai/code: a control request
 * (remote_control) after its initialize, never a launch argument, so it can change while the child runs.
 */
interface RemoteBridge {
  /**
   * What its initialize answered as remote_control_available: undefined before the answer, null when the answer does
   * not say (a CLI without Remote Control).
   */
  available: boolean | null | undefined
  /**
   * What Orbit last asked of it: true on, false off (or never asked: a new child starts without it), null unknown (a
   * child taken back from its keeper, which the last Orbit may have turned on; or a request that failed). A
   * bridge_state of connected makes it true.
   */
  on: boolean | null
  /** The latest request's number: an answer to an earlier one changes nothing. */
  seq: number
  /**
   * Why its Remote Control last failed, until a request or a connection since says otherwise (or the setting changes);
   * `off` when it was a turn-off, which leaves the session maybe still reachable from the phone. Null when nothing did.
   * It ends with the child.
   */
  failure: { reason: string; off: boolean } | null
}

/** A kept run's turn state, as of the last line handled of its keeper `gen`. */
export interface KeptTurn {
  gen: string
  busy: boolean
  heldText: string | null
  dropping: boolean
  speedNotice: string | null
}

/**
 * What is stored for a kept run (KeeperStateStore): its turn state, and each keeper generation's last stdout line
 * handled (`handled[gen] ?? 0`), stored in the same commit as that line's events, so a reattach after any crash drops
 * the replayed lines of a generation at or below it. A line that stored no event and changed nothing stores nothing:
 * replayed, it does nothing again. A reattach starts from the turn state of the generation it takes back.
 */
export interface KeptState extends KeptTurn {
  handled: Record<string, number>
}

/** What one commit stores (KeeperStateStore.commit): line `n` of keeper `gen` handled, and the turn state when it changed. */
export interface KeptWrite {
  gen: string
  n: number
  turn?: KeptTurn
}

/** The last failed attempt to take a run back from its keeper. */
interface AttachFailure {
  gen: string
  /** Why, as the run's error shows it. */
  error: string
  /** The keeper answered and refused (KeeperRefusedError), so it runs: the check right after need not ask it again. */
  refused: boolean
}

interface Session {
  cfg: RunConfig & { nativeRef: string }
  /** Null after the child exited while idle; the next send resumes in a new child. */
  proc: Proc | null
  /** A message was written or a turn began, and no result has arrived yet. */
  busy: boolean
  /** The turn was interrupted; its late events are dropped until its result or the next turn. */
  dropping: boolean
  /** The latest assistant text, held so the turn's last text is sent once, as the final message. */
  heldText: string | null
  authFailed: boolean
  /** The temporary standard-speed notice last said for a fast run (cooldown, credits); cleared once a turn runs fast. */
  speedNotice: string | null
  /** Last write to or message from the child. */
  lastActivity: number
  /** When its record last showed a background job running (epoch ms; 0: never), and whether it did at the last check. */
  jobsSeenAt: number
  jobsPending: boolean
  /** Another process holds the session (releaseWhenIdle): the child is stopped once no job of its own runs. */
  releasing: boolean
  /** Stops the child after IDLE_TIMEOUT_MS without activity; the session stays and the next send resumes it. */
  idleTimer: ReturnType<typeof setTimeout> | null
  /**
   * The saved paths of the files this session was sent by path (fileLine, wireMessage): Claude reading exactly one of them
   * is what Chad asked for, so Orbit allows it without a card. Kept across children of the session; anything else it
   * reads outside its folders still asks.
   */
  sentFiles: Set<string>
}

/** Drives `claude -p` in stream-json mode: one long-lived child per live run. */
export class ClaudeAdapter implements ProviderAdapter {
  previewPid(runId: string) {
    return this.sessions.get(runId)?.proc?.child.pid
  }

  readonly provider = 'claude' as const
  private sessions = new Map<string, Session>()
  /** When each run's last child ended or was stopped (epoch ms), until a new child starts for it. */
  private released = new Map<string, number>()
  /** Per run, until its last stopped child exited, at most RELAUNCH_EXIT_MS (a restricted child: stoppedChild). A new child for the run waits for it. */
  private exiting = new Map<string, Promise<unknown>>()
  /** Per run, the children Orbit stopped that have not closed yet: Stop's loop path kills them outright if they do not exit in time (exitedForStop). */
  private closing = new Map<string, Set<{ child: ChildLike; closed: Promise<void> }>>()
  /** Pids of children that ended lately, by when (epoch ms): still Orbit's while they finish exiting (ownPids). */
  private recentPids = new Map<number, number>()
  private hub = new EventHub()
  private env: NodeJS.ProcessEnv
  /** The claude binary: opts.binPath, else looked up once (resolveClaudeBin) and again after a failed lookup. */
  private bin = retryingLookup(() => (this.opts.binPath ? Promise.resolve(this.opts.binPath) : resolveClaudeBin(this.env)))
  private controlSeq = 0
  private readonly keeperState: KeeperStateStore
  /**
   * Runs whose keeper runs on out of this Orbit's reach (unreachable), with that keeper's child pid: Orbit still holds
   * their sessions (hold) and counts their children as its own (ownPids).
   */
  private unreachableRuns = new Map<string, number | null>()
  /** The last failed attempt to take each run back from its keeper, until one succeeds. */
  private attachFailed = new Map<string, AttachFailure>()
  /**
   * The run whose older generation is being handled (replayOlder, only at launch): only its output is emitted, marked
   * historical and replayed.
   */
  private replayingOlder: string | null = null
  /**
   * A kept line from before this launch is being handled (a live keeper's buffered lines, or a dead keeper's), with when
   * its keeper received it (`at`, epoch ms; undefined from a keeper that gives none): every event it emits is marked
   * replayed, since when Orbit stores it says nothing of when it happened, and a turn start or end it emits carries that
   * time (withKeptTime). Null while no such line is.
   */
  private replayingKept: { at: number | undefined } | null = null
  /** How many events were emitted so far: a kept line that emitted none (and changed nothing) need not be stored. */
  private emitted = 0
  /**
   * Keepers this launch started that have not said hello yet: until one has, it has not passed its launcher check
   * (keeper/trust.ts), which it fails once Orbit is gone, so a quit waits for them (dispose).
   */
  private unconfirmed = new Set<KeptChild>()
  /** The child Stop started to cancel each run's loops (cancelLoopsInChild), until it exited: Orbit's, holding the session. */
  private stopChildren = new Map<string, ChildLike>()
  /** Each run's resume on its way (resume), by the config it resumes. */
  private resuming = new Map<string, RunConfig & { nativeRef: string }>()
  /** Orbit is quitting (dispose): no restricted child starts any more. */
  private disposed = false
  /** remote_control_available as the latest initialize of a run with tools answered it; null before any said. */
  private remoteAvailable: boolean | null = null
  /** The Remote Control setting (REMOTE_CONTROL_KEYS.claude) as setRemoteControl last gave it: off until then. */
  private remoteSetting = false
  /** remoteControlStatus as onRemoteControlChange last reported it. */
  private remoteTold = JSON.stringify({ state: 'off' } satisfies RemoteControlStatus)

  constructor(private opts: ClaudeAdapterOptions) {
    this.env = opts.env ?? process.env
    this.keeperState = opts.keeperState ?? memoryKeeperState()
    this.cliVersion = opts.cliVersion ?? claudeVersionReader({ bin: () => this.bin.get(), run: (bin) => runClaudeVersion(bin, this.env) })
  }

  private get staleGraceMs(): number {
    return this.opts.staleGraceMs ?? STALE_GRACE_MS
  }

  /** The installed Claude Code version, which fast mode on some models needs (fastUnavailable). */
  readonly cliVersion: () => Promise<string | null>

  /**
   * The Claude Code version fast mode on the run's model needs, when it asks for fast mode and this install is older;
   * null otherwise. Only a model with a version requirement reads the version. Read before a session is made, so the
   * check-and-spawn after it stays synchronous; fastSlowed says it once the session exists.
   */
  private async fastNeeds(cfg: RunConfig): Promise<{ needs: string; has: string } | null> {
    if (!cfg.fast || !findModel(cfg.model)?.fastSince) return null
    const has = await this.cliVersion()
    const needs = fastUnavailable(cfg.model, has)
    return needs && has ? { needs, has } : null
  }

  /**
   * A new session's config with fast mode dropped on a model this Claude Code is too old for, and the run told which
   * version it needs, so the run is recorded standard whichever path started it (the picker greys it, but a resume
   * does not pass the picker).
   */
  private fastSlowed<C extends RunConfig>(cfg: C, gap: { needs: string; has: string } | null): C {
    if (!gap) return cfg
    this.emit(cfg.runId, { type: 'speed.standard', message: fastNeedsCli(gap.needs, gap.has) })
    return { ...cfg, fast: false }
  }

  /** The transcript is found by session id. */
  readHistory(nativeRef: string): Promise<ProviderHistory | null> {
    return readClaudeHistory(nativeRef, this.env)
  }

  /** Claude writes the transcript once it has the first message; a start that failed before that leaves none. */
  async hasRecord(nativeRef: string): Promise<boolean> {
    return (await findTranscript(claudeProjectsDir(this.env), nativeRef)) !== null
  }

  onEvent(cb: (runId: string, e: NormalizedEvent) => void): () => void {
    return this.hub.onEvent(cb)
  }

  async checkLaunch(requiredCommands: readonly string[]): Promise<void> {
    try {
      assertClaudeBin(await this.bin.get())
    } catch (err) {
      this.bin.reset()
      throw err
    }
    assertCommandsOnPath(requiredCommands, this.env)
  }

  /** Resolves once the run's keeper answered (untilAnswered); a Stop before that refuses it (StoppedBeforeSendError). */
  async start(cfg: RunConfig, firstMessage: OutgoingMessage, signal?: AbortSignal): Promise<{ nativeRef: string }> {
    const bin = await this.bin.get()
    const fastGap = await this.fastNeeds(cfg)
    // Read before anything spawns: an image that cannot be read refuses the start.
    const { line, byPath } = await this.wireMessage(firstMessage)
    const skills = await this.inject(cfg)
    // A Stop while it was prepared: no child starts, and the message is not sent.
    assertNotStopped(signal)
    // One child per run: a second start would orphan the first child, so it is refused.
    if (this.sessions.has(cfg.runId)) throw new Error(`Claude run ${cfg.runId} already has a session; use send or resume`)
    const nativeRef = (this.opts.newSessionId ?? randomUUID)()
    const session = this.newSession({ ...this.fastSlowed(cfg, fastGap), nativeRef })
    firstMessage.beforeCreate?.()
    this.spawnProc(session, false, bin, skills)
    this.sessions.set(cfg.runId, session)
    try {
      firstMessage.beforeWrite?.()
    } catch (err) {
      this.close(cfg.runId)
      throw err
    }
    this.emit(cfg.runId, { type: 'run.started', nativeRef })
    for (const p of byPath) session.sentFiles.add(p)
    this.write(session, line)
    await this.untilAnswered(session, session.proc!, true, signal)
    return { nativeRef }
  }

  /**
   * Written immediately, even mid-turn: the CLI folds it into the running turn or queues it. Resolves once a keeper
   * still starting answers (untilAnswered).
   */
  async send(runId: string, message: OutgoingMessage, signal?: AbortSignal): Promise<void> {
    const session = this.sessions.get(runId)
    if (!session) throw new Error(`No live Claude session for run ${runId}`)
    // Read before writing: an image that cannot be read refuses the send.
    const { line, byPath } = await this.wireMessage(message)
    // Brought up to date first, so this turn has the skills made or removed since the child loaded its set: a new child
    // (respawn) loads them at launch, a live one reloads them (reloadSkills).
    const skills = await this.inject(session.cfg)
    if (this.sessions.get(runId) !== session) throw new Error(`No live Claude session for run ${runId}`)
    if (session.proc) this.markBlind(session, session.proc, skills)
    await this.dropStaleIdle(session)
    if (!session.proc) await this.respawn(session, skills, signal, message.beforeCreate)
    else if (!session.proc.blind) await this.reloadSkills(session, session.proc, skills)
    const proc = session.proc
    if (this.sessions.get(runId) !== session || !proc) throw new Error(`No live Claude session for run ${runId}`)
    // A Stop while the message was prepared (its files, the skills): it never reaches the child.
    assertNotStopped(signal)
    // A child blind to the skills, kept for what holds it, takes the message without them: the run says why (M3, N4).
    const held = session.busy || session.dropping || proc.requests.size > 0 || proc.unstarted > 0
    if (message.beforeWrite) {
      if (held) throw new Error('The worker is still busy. Wait for it to finish.')
      const pendingSettings = waitNotice(session, proc)
      if (pendingSettings) throw new DeliveryCancelledError(pendingSettings)
      message.beforeWrite()
    }
    const wait = !proc.blind ? null : held ? 'turn' : session.jobsPending ? 'jobs' : 'quiet'
    for (const p of byPath) session.sentFiles.add(p)
    this.write(session, line)
    if (wait) this.emit(runId, { type: 'notice', message: SKILLS_WAIT[wait] })
    await this.untilAnswered(session, proc, false, signal)
  }

  /**
   * Once a message was written to the session's child, waits for its keeper to answer, for as long as that keeper runs:
   * an endpoint-security agent can hold its exec for many seconds, so no clock ends the wait, and a keeper that exits or
   * fails first is the child's error (onProcGone), as before. A Stop meanwhile (`signal`, the send's, which the Stop
   * aborts before it interrupts) ends one that reached nothing yet: the child is stopped with its keeper
   * (KeptChild.kill), and the message is refused (StoppedBeforeSendError), so the supervisor records it as never sent. A
   * `start`'s session goes too: Claude never created its conversation, so the next start begins afresh. Once the keeper
   * was reached, what was written is its own, and the Stop interrupts the turn as usual.
   */
  private async untilAnswered(session: Session, proc: Proc, start: boolean, signal: AbortSignal | undefined): Promise<void> {
    const child = proc.child
    if (!(child instanceof KeptChild) || child.hello) return
    const runId = session.cfg.runId
    let stopped = false
    // At once, before the Stop goes on, so it finds no turn of this child's to interrupt.
    const stop = () => {
      if (child.reached) return
      stopped = true
      if (start && this.sessions.get(runId) === session) this.close(runId)
      else if (session.proc === proc) this.stopProc(session)
    }
    if (signal?.aborted) stop()
    else signal?.addEventListener('abort', stop, { once: true })
    try {
      await child.ready.catch(() => {})
    } finally {
      signal?.removeEventListener('abort', stop)
    }
    if (stopped) throw new StoppedBeforeSendError()
  }

  /**
   * A child that must be relaunched (launchStale: another speed or effort than its session asks, or blind to the skills
   * folder), while nothing holds it (no turn, open request, message queued in its last turn, or background job), takes
   * the message in a new child: it is stopped now rather than after STALE_GRACE_MS, which is only for a message queued
   * in its last turn. With a job still running, the old child stays and reports any pending launch settings. Only
   * unguarded sends may use the old settings.
   */
  private async dropStaleIdle(session: Session): Promise<void> {
    const proc = session.proc
    const held = () => session.busy || session.dropping || (proc?.requests.size ?? 0) > 0 || (proc?.unstarted ?? 0) > 0
    if (!proc || !launchStale(session, proc) || held()) return
    const jobs = await this.readJobs(session.cfg)
    // Something moved while the record was read: that path owns the child now.
    if (session.proc !== proc || !launchStale(session, proc) || held()) return
    // Unreadable: the child stays, and the idle path stops it once its quiet wait is over, as before.
    if (jobs === null) return
    if (jobs.length > 0) {
      session.jobsPending = true
      const why = waitNotice(session, proc)
      if (why) this.speedNotice(session, why)
      return
    }
    if (isLaunchWait(session.speedNotice)) session.speedNotice = null
    this.stopProc(session)
  }

  /**
   * A keeper of the run's that Orbit did not stop is taken back first (reattach), or what it left handled once it
   * ended, so a child started next is never a second one beside it, nor leaves that generation behind. While that
   * keeper runs and another client holds it, rejects with ProcessAwayError, changing nothing. A run that ends with
   * Orbit never has a keeper.
   */
  async resume(cfg: RunConfig & { nativeRef: string }, signal?: AbortSignal, beforeResume?: () => void): Promise<void> {
    const live = this.sessions.get(cfg.runId)
    // The run's current extra folders, which the live process may not have: a child at another list is stopped once
    // that is safe, as after a speed change (relaunchAt).
    if (live) {
      const next = { ...live.cfg }
      delete next.extraFolders
      if (cfg.extraFolders) next.extraFolders = cfg.extraFolders
      if (live.proc) return this.relaunchAt(live, next) // idempotent: the live process stands
      live.cfg = next
    }
    // A Stop meanwhile reads the session's record through it (interrupt).
    this.resuming.set(cfg.runId, cfg)
    try {
      await this.resumeSession(cfg, signal, beforeResume)
    } finally {
      if (this.resuming.get(cfg.runId) === cfg) this.resuming.delete(cfg.runId)
    }
  }

  private async resumeSession(cfg: RunConfig & { nativeRef: string }, signal?: AbortSignal, beforeResume?: () => void): Promise<void> {
    await this.takeBackKept(cfg)
    if (this.sessions.get(cfg.runId)?.proc) return
    const existing = this.sessions.get(cfg.runId)
    if (existing) return this.respawn(existing, undefined, signal, beforeResume)
    await this.exiting.get(cfg.runId)
    const bin = await this.bin.get()
    const fastGap = await this.fastNeeds(cfg)
    const skills = await this.inject(cfg)
    // Synchronous from here: a concurrent resume that got here first stands.
    const raced = this.sessions.get(cfg.runId)
    if (raced) return raced.proc ? undefined : this.respawn(raced, skills, signal, beforeResume)
    this.assertNoStopSince(cfg.runId, signal)
    beforeResume?.()
    const session = this.newSession(this.fastSlowed(cfg, fastGap))
    this.spawnProc(session, true, bin, skills)
    this.sessions.set(cfg.runId, session)
  }

  /**
   * The run's keeper that Orbit did not stop, taken back (reattach) or what it left handled once it ended (resume's
   * first step): afterwards the run's session has its live child, or no keeper of the run's runs. Rejects with
   * ProcessAwayError while another client holds a live one.
   */
  private async takeBackKept(cfg: RunConfig & { nativeRef: string }): Promise<void> {
    const gen = cfg.endsWithOrbit ? undefined : await this.newestUnstoppedGen(cfg.runId)
    if (!gen) return
    await this.reattach(cfg)
    if (this.sessions.get(cfg.runId)?.proc) return
    const away = await this.aliveKeeper(cfg.runId, gen)
    if (away) throw new ProcessAwayError(processAwayMessage(away.keeperPid))
  }

  /**
   * At launch: takes back the run's child from its keeper when it still runs ('attached'), or replays what a keeper
   * whose child exited while Orbit was closed left ('replayed'). Either way the lines no Orbit acked go through the
   * normal stdout handling, from the turn state the last Orbit stored. 'none' when the run has no keeper, or one that
   * cannot be taken back (another client holds it, another protocol, or it died before its child). An attempt
   * `signal` aborted while it waited on the keeper takes nothing: a live keeper is let go again for the next Orbit, and
   * a dead one's files are left to the reconcile. The wait for a live keeper's open requests ends by `deadline` (when
   * the caller gives up, epoch ms) less a margin, and at most requestsBackMs after the attempt began.
   */
  async reattach(cfg: RunConfig & { nativeRef: string }, signal?: AbortSignal, deadline = Infinity): Promise<ReattachResult> {
    if (this.sessions.get(cfg.runId)?.proc) return 'attached'
    const requestsBy = Math.min(Date.now() + (this.opts.requestsBackMs ?? REQUESTS_BACK_MS), deadline - REQUESTS_BACK_MARGIN_MS)
    // A refusal an earlier attempt met proves nothing about the keeper now.
    const failed = this.attachFailed.get(cfg.runId)
    if (failed) failed.refused = false
    const gens = await keeperGens(cfg.runId)
    const gen = gens.at(-1)
    if (!gen) return 'none'
    for (const old of gens.slice(0, -1)) {
      if (signal?.aborted) return 'none'
      await this.settleOlderGen(cfg, old)
    }
    const released = releasedAs(cfg.runId, gen)
    // The last Orbit let go before its first writes reached the keeper: the child never had the run's message, so it
    // is stopped and the run settled from its record (delivery uncertain), never read as a turn that ended.
    if (released === 'undelivered') {
      if (!signal?.aborted) await this.abandonUndelivered(cfg.runId, gen)
      return 'none'
    }
    // Orbit stopped this child itself, and what it said after the stop was dropped on purpose: nothing of it is taken
    // back or replayed, and its folder goes once its keeper is gone.
    if (released === 'stopped') {
      if (!signal?.aborted) void this.discardGen(cfg.runId, gen)
      return 'none'
    }
    try {
      return await this.attachLive(cfg, gen, requestsBy, signal)
    } catch (err) {
      // A keeper that refused runs, so it left nothing to replay.
      const refused = err instanceof KeeperRefusedError
      const dead = refused ? null : await readDeadKeeper(cfg.runId, gen)
      if (signal?.aborted) return 'none'
      if (dead?.exited) return this.replay(cfg, gen, { ...dead, exited: dead.exited })
      this.attachFailed.set(cfg.runId, { gen, error: errorMessage(err), refused })
      if (refused || dead) console.warn(`[orbit] cannot reattach claude run ${cfg.runId}: ${errorMessage(err)}`)
      return 'none'
    }
  }

  /**
   * Takes back the run's child from its live keeper `gen`, waiting for its open requests until `requestsBy` (epoch ms);
   * rejects when that keeper cannot be reached or refuses.
   */
  private async attachLive(cfg: RunConfig & { nativeRef: string }, gen: string, requestsBy: number, signal?: AbortSignal): Promise<ReattachResult> {
    // The speed and effort its child launched at, which a change Chad made before the quit may differ from (read
    // first: once attached, the child is wired before the next macrotask).
    const launch = await this.keptLaunch(cfg, gen)
    const child = await attachKept(cfg.runId, gen)
    if (signal?.aborted) {
      void child.detach()
      return 'none'
    }
    // Wired before the next macrotask, when the keeper's replayed lines are delivered.
    const existing = this.sessions.get(cfg.runId)
    if (existing?.proc) {
      // A child started for the run while the keeper answered; it holds the session now.
      void child.detach()
      return 'attached'
    }
    const session = existing ?? this.newSession(cfg)
    this.sessions.set(cfg.runId, session)
    this.unreachableRuns.delete(cfg.runId)
    this.attachFailed.delete(cfg.runId)
    // The keeper knows whether a turn runs; the stored state may predate the lines it replays.
    const kept = { ...this.storedState(cfg.runId, gen), busy: child.hello?.busy ?? false }
    const open = child.hello?.open ?? []
    const restored = this.untilRequestsBack(child, open, requestsBy, signal)
    const proc = this.wire(session, child, 'claude', kept, open, launch)
    // At another speed or effort than the run asks: stopped once that is safe, as after setFast and setEffort.
    if (launchStale(session, proc)) {
      this.clearIdle(session)
      this.armIdle(session, 0)
    }
    // An answer that follows (the takeBack before it) finds the requests its child still waits on.
    await restored
    if (signal?.aborted) {
      // Given up on while it waited: the supervisor settles the run itself, so nothing the keeper sends from now on
      // reaches it, and the keeper is let go for the next Orbit.
      if (session.proc === proc) this.letGo(cfg.runId, session, proc)
      void child.detach()
      return 'none'
    }
    // The first Orbit took the answer to its initialize: asked again, so the run's commands are known (commands), and
    // its Remote Control is brought to the setting (initialized).
    if (session.proc === proc) {
      this.control(proc, { subtype: 'initialize' }).then(
        (answer) => this.initialized(session, proc, answer),
        (err: unknown) => {
          if (session.proc === proc) console.warn(`[orbit] claude run ${cfg.runId} taken back did not list its commands: ${errorMessage(err)}`)
        },
      )
    }
    return 'attached'
  }

  /** The model, fastMode, effort and skills folder keeper `gen`'s child launched with; the run's own (its folder unknown) when its config cannot say. */
  private async keptLaunch(cfg: RunConfig, gen: string): Promise<Launch> {
    const child = await readKeptChild(cfg.runId, gen).catch((err: unknown) => {
      console.warn(`[orbit] could not read the config of claude run ${cfg.runId}'s keeper: ${errorMessage(err)}`)
      return null
    })
    if (!child) console.warn(`[orbit] the keeper of claude run ${cfg.runId} does not say its child's model, speed and effort; taking the run's`)
    return child ? { model: child.model, fast: child.fast, effort: child.effort ?? null, skillsDir: child.skillsDir ?? null, extraFolders: child.extraFolders ?? [] } : launchOf(cfg)
  }

  /**
   * Resolves once the keeper replayed the line of each request in `open` (hello.open), so each is handled (wire's 'out'
   * listener comes first), or once the child closes or errs, `signal` aborts, or `by` (epoch ms) came.
   */
  private untilRequestsBack(child: KeptChild, open: readonly string[], by: number, signal?: AbortSignal): Promise<void> {
    const waiting = new Set(open)
    if (waiting.size === 0 || signal?.aborted || by <= Date.now()) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        child.off('out', onOut).off('close', done).off('error', done)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const onOut = (_n: number, line: string) => {
        const m = parseJsonObject<StreamMessage>(line)
        if (m && isCanUseTool(m)) waiting.delete(requestIdOf(m))
        if (waiting.size === 0) done()
      }
      const timer = setTimeout(done, by - Date.now())
      child.on('out', onOut).on('close', done).on('error', done)
      signal?.addEventListener('abort', done, { once: true })
    })
  }

  /**
   * An older generation of the run's keepers, met behind the newest at a reattach. Its folder goes once its keeper is
   * gone. Before that, the lines in it above its stored cursor are handled, unless Orbit stopped that child itself
   * (released 'stopped': what it said after the stop was dropped on purpose): its keeper ended out of this Orbit's
   * reach and a newer child started without them. They are handled as lines of a child the run has moved on from:
   * only their output is emitted, as history (replayOlder), and the run's turn state (the newest generation's) stays.
   * A keeper still running is left alone.
   */
  private async settleOlderGen(cfg: RunConfig & { nativeRef: string }, gen: string): Promise<void> {
    const runId = cfg.runId
    if (releasedAs(runId, gen) === 'stopped') return void this.discardGen(runId, gen)
    if (await keeperAlive(runId, gen)) return
    const handled = readKeptState(this.keeperState.read(runId)).handled[gen] ?? 0
    const lines = ((await readDeadKeeper(runId, gen))?.lines ?? []).filter((l) => l.n > handled)
    if (lines.length > 0 && !this.sessions.get(runId)?.proc) this.replayOlder(cfg, gen, lines)
    // Known gone: removed without asking its keeper again.
    this.dropKeeperGen(runId, gen)
  }

  /**
   * An older generation's unhandled lines (settleOlderGen). Its messages and tool calls are emitted marked historical;
   * its turn starts and ends, failures and requests are not (a request of a child that is gone can never be answered).
   * Each line's events are stored with that generation's last line handled; the run's turn state is not touched.
   */
  private replayOlder(cfg: RunConfig & { nativeRef: string }, gen: string, lines: readonly KeptLine[]): void {
    const runId = cfg.runId
    const session = this.sessions.get(runId) ?? this.newSession(cfg)
    this.sessions.set(runId, session)
    const proc = this.wire(session, exitedChild(), 'claude', freshState(gen))
    this.replayingOlder = runId
    try {
      for (const { n, line } of lines) {
        const m = parseJsonObject<StreamMessage>(line)
        this.keeperState.commit(runId, () => {
          const emitted = this.emitted
          if (m) this.onMessage(session, proc, m)
          return this.emitted === emitted ? null : { gen, n }
        })
      }
    } finally {
      this.replayingOlder = null
      // Its end is not the run's: nothing follows it, and the session waits for the newer child.
      Object.assign(proc, { gone: true, stopped: true })
      session.proc = null
      this.clearIdle(session)
    }
  }

  /** Stops a keeper whose child never received the run's first writes (released 'undelivered'), and drops its folder. */
  private async abandonUndelivered(runId: string, gen: string): Promise<void> {
    try {
      const child = await attachKept(runId, gen)
      child.kill('SIGTERM')
      await child.detach()
    } catch {
      // Gone already, or held by another client: either way there is nothing to take back.
    }
    this.dropKeeperGen(runId, gen)
  }

  /** Removes keeper `gen`'s folder, known gone, with its handled-line cursor (removeKeeperGen). A failure is logged. */
  private dropKeeperGen(runId: string, gen: string): void {
    try {
      removeKeeperGen(runId, gen, (g) => this.keeperState.forget(runId, g))
    } catch (err) {
      console.warn(`[orbit] could not remove the keeper folder of run ${runId}: ${errorMessage(err)}`)
    }
  }

  /**
   * Removes keeper `gen`'s folder with its handled-line cursor once that keeper is gone (discardKeeperGen); one still
   * running, or still shutting down, is left alone. Never rejects: a failure is logged.
   */
  private async discardGen(runId: string, gen: string): Promise<void> {
    try {
      await discardKeeperGen(runId, gen, (g) => this.keeperState.forget(runId, g))
    } catch (err) {
      console.warn(`[orbit] could not check or remove the keeper folder of run ${runId}/${gen}: ${errorMessage(err)}`)
    }
  }

  /**
   * A child of the run's that this Orbit holds and has not stopped, let go of, or released to another process
   * (releaseWhenIdle: its own requests are declined while its jobs finish, and the session's approvals belong to the
   * process it went to). ProviderAdapter.holdsLive.
   */
  holdsLive(runId: string): boolean {
    const session = this.sessions.get(runId)
    const proc = session?.proc
    return proc != null && !proc.gone && !proc.stopped && !proc.detached && !session!.releasing
  }

  async connectorSnapshot(runId: string, signal?: AbortSignal): Promise<readonly ConnectorHint[] | undefined> {
    const session = this.sessions.get(runId)
    const proc = session?.proc
    if (!session || !proc || this.disposed || session.cfg.tools === 'none' || !this.holdsLive(runId) || !proc.child.stdin.writable) return undefined
    // The keeper journals raw CLI reply lines. mcp_status can contain endpoint configuration and descriptions.
    if (proc.gen !== null) return connectorHints(proc.connectorServers, false)
    try {
      const answer = await this.control(proc, { subtype: 'mcp_status' }, signal)
      if (this.sessions.get(runId)?.proc !== proc || !this.holdsLive(runId) || !isRecord(answer)) return undefined
      return connectorHints(answer['mcpServers'], true)
    } catch {
      return undefined
    }
  }

  /**
   * After a reattach that took nothing back: when the run's newest keeper still runs (another client holds it, it
   * speaks another protocol, or it did not answer in time), why, naming the keeper, and the run counts as held by Orbit
   * from then on (hold, ownPids), so nothing reads its session as continued elsewhere. Null when no keeper of the run
   * runs, or only one Orbit stopped itself (newestUnstoppedGen); what a keeper that ended left is handled at the next
   * resume (its folder stays).
   */
  async unreachable(runId: string, why?: string): Promise<string | null> {
    if (this.sessions.get(runId)?.proc) return null
    const gen = await this.newestUnstoppedGen(runId)
    const away = gen ? await this.aliveKeeper(runId, gen) : null
    if (!gen || !away) {
      this.unreachableRuns.delete(runId)
      return null
    }
    if (this.sessions.get(runId)?.proc) return null
    if (why) this.attachFailed.set(runId, { gen, error: why, refused: false })
    this.unreachableRuns.set(runId, away.childPid)
    const error = this.attachFailed.get(runId)?.error
    return `This session is still running in the background${away.keeperPid ? ` (keeper pid ${away.keeperPid})` : ''}, and Orbit could not take it back${error ? `: ${error}` : ''}.`
  }

  /**
   * The run's newest keeper generation, unless Orbit stopped that child itself (released 'stopped'): a keeper Orbit
   * stopped is never another Orbit's, even while its child is still exiting, so nothing waits on it, and a resume starts
   * a new generation beside it (each generation has its own socket).
   */
  private async newestUnstoppedGen(runId: string): Promise<string | undefined> {
    const gen = (await keeperGens(runId)).at(-1)
    return gen && releasedAs(runId, gen) !== 'stopped' ? gen : undefined
  }

  /**
   * The pids keeper `gen` of the run recorded, when it still runs; null when it does not. A refusal by that keeper in
   * the attempt just made proves it runs, so it is not asked again (once).
   */
  private async aliveKeeper(runId: string, gen: string): Promise<{ keeperPid: number | null; childPid: number | null } | null> {
    const failed = this.attachFailed.get(runId)
    const refused = failed?.gen === gen && failed.refused
    if (failed) failed.refused = false
    if (!refused && !(await keeperAlive(runId, gen))) return null
    const meta = await readKeeperMeta(runId, gen)
    return { keeperPid: meta?.keeperPid ?? null, childPid: meta?.childPid ?? null }
  }

  /**
   * A new child for a session whose child is gone (stopped for idle or for a speed or effort change, or exited): it
   * waits for the old child to exit (so two never write the transcript at once), gates its speed like a launch
   * (fastNeeds), and resumes the session with its folder's skills (`skills`, when the caller brought them up to date
   * already). Concurrent callers share the one spawn: whoever finds a child after the awaits uses it. A Stop since the
   * caller's send began (`signal` aborted), or the restricted child of one still running, refuses it (assertNoStopSince).
   */
  private async respawn(session: Session, skills?: Injected | null, signal?: AbortSignal, beforeResume?: () => void): Promise<void> {
    await this.exiting.get(session.cfg.runId)
    const bin = await this.bin.get()
    let asked = session.cfg
    let fastGap = await this.fastNeeds(asked)
    if (skills === undefined) skills = await this.inject(session.cfg)
    // The speed or model changed while those were read (setFast, setModel): gate the pair it asks for now.
    while (session.cfg.fast !== asked.fast || session.cfg.model !== asked.model) fastGap = await this.fastNeeds((asked = session.cfg))
    if (session.proc || this.sessions.get(session.cfg.runId) !== session) return
    this.assertNoStopSince(session.cfg.runId, signal)
    beforeResume?.()
    session.cfg = this.fastSlowed(session.cfg, fastGap)
    this.spawnProc(session, true, bin, skills)
  }

  /**
   * Refuses a new child of the run (StoppedBeforeSendError: the message it was for is not delivered) when a Stop began
   * since the send it is for began (the supervisor aborted `signal`), or while the restricted child a Stop started
   * still runs: that child resumes the session itself, and two processes never hold it at once.
   */
  private assertNoStopSince(runId: string, signal?: AbortSignal): void {
    assertNotStopped(signal)
    if (this.stopChildren.has(runId)) throw new StoppedBeforeSendError()
  }

  /**
   * The run's injection folder, brought up to date (injectSkills), and the set of skills in it now; null for a tool-less
   * run, which gets none. A failure rejects, so the start or send fails.
   */
  private async inject(cfg: RunConfig): Promise<Injected | null> {
    const folder = skillsFolder(cfg)
    if (folder === null) return null
    const { dir, skills } = await this.opts.injectSkills(folder)
    return { dir, loaded: skills.map((s) => `${s.name}\0${s.dir}`).sort().join('\n') }
  }

  /**
   * A live child scans its added folder only at launch, so when the injected set differs from the one it loaded (or
   * that is unknown: a child taken back from its keeper), it reloads its skills first, with the CLI's own reload_skills
   * control request (no turn, nothing in the thread), and the turn sent next has them. With nothing injected, a child
   * whose set is unknown needs none unless it was launched with the skills folder (none, or a config that does not
   * read: it is not known to have loaded one); one launched with it reloads, so skills removed since go (M2). A reload
   * the CLI refuses or does not acknowledge fails the send while skills are injected; with none, the send goes on and
   * the run says once that removed skills may still be listed (SKILLS_STALE, N1).
   */
  private async reloadSkills(session: Session, proc: Proc, injected: Injected | null): Promise<void> {
    if (injected === null || proc.skills === injected.loaded) return
    if (proc.skills === null && injected.loaded === '' && typeof proc.skillsDir !== 'string') return
    try {
      await this.control(proc, { subtype: 'reload_skills' })
    } catch (err) {
      if (injected.loaded === '') {
        console.warn(`[orbit] claude run ${session.cfg.runId} could not reload its skills, none injected now: ${errorMessage(err)}`)
        proc.skills = ''
        this.emit(session.cfg.runId, { type: 'notice', message: SKILLS_STALE })
        return
      }
      const cli = `Claude Code ${(await this.cliVersion()) ?? '(version unknown)'}`
      const what = proc.skills === null ? `the skills of ${session.cfg.folder} for a session taken back from its keeper` : `the skills changed in ${session.cfg.folder}`
      throw new Error(`${cli} could not reload ${what}: ${errorMessage(err)}`)
    }
    proc.skills = injected.loaded
  }

  /**
   * A child launched without the run's skills folder (taken back from a keeper an Orbit from before skills started)
   * cannot load the skills injected there, by a reload or otherwise: once any are, it is relaunched with the folder as
   * soon as that is safe (launchStale), and until then messages go to it as they are, each said after it is written
   * (SKILLS_WAIT).
   */
  private markBlind(session: Session, proc: Proc, injected: Injected | null): void {
    if (proc.blind || !injected || injected.loaded === '' || proc.skillsDir === undefined || proc.skillsDir === injected.dir) return
    proc.blind = true
    console.warn(`[orbit] claude run ${session.cfg.runId} runs in a process launched without its skills folder; it is relaunched with it once its turn and background jobs end`)
  }

  /**
   * The commands the run's child reported, as the CLI lists them (its ' (project)' and ' (user)' labels dropped), each
   * marked terminal-only or not once a turn's init said which are (unmarked before). Null with no live child, or before
   * it reported any.
   */
  async commands(runId: string): Promise<ReportedCommand[] | null> {
    const proc = this.sessions.get(runId)?.proc
    if (!proc?.commands) return null
    const terminal = proc.terminalCommands
    return terminal ? proc.commands.map((c) => ({ ...c, terminal: terminal.has(c.name) })) : proc.commands
  }

  /**
   * Stops the turn running, if any. A loop the session scheduled (/loop) fires in its process between turns as well as
   * in one, and neither an interrupt nor a stopped process ends it (a resumed session restores its jobs): with a loop
   * scheduled, Stop stops the session's child and has Claude cancel the loop in a restricted child of its own
   * (endLoops). `loopCfg`, the run's config when its record shows a loop, reaches a session with no live child the same
   * way (a failed run, one stopped while idle, one from an earlier launch). Resolves to why Stop fell short, for the
   * run's error, and whether the record may still show a loop it could not confirm cancelled (its turn fell short, its
   * process did not exit, its record could not be read: Stop stays offered and a retry runs the restricted child
   * again); only a Stop that read the record says, and one whose record shows no loop settles it. A send or resume on
   * its way when it began is refused by its signal (the supervisor aborts it as the Stop begins), and no other child of
   * the run starts while the restricted one runs (assertNoStopSince). With no live child the record is read through the
   * config Orbit knows for the run (its session's, or a resume's on its way), so a loop there is still cancelled. A start
   * or send waiting on a keeper Orbit has not reached ends by its signal too, refused as never sent (untilAnswered).
   */
  async interrupt(runId: string, loopCfg?: RunConfig & { nativeRef: string }): Promise<StopOutcome | undefined> {
    const shortfall = await this.stopRun(runId, loopCfg)
    if (shortfall === false) return undefined
    return shortfall === undefined ? { unfinished: false } : { shortfall, unfinished: true }
  }

  /**
   * interrupt's work: why Stop fell short (a string), undefined when the record showed no loop left, or false when it
   * did not get to read the record (nothing to stop, or a turn interrupted with no loop question asked).
   */
  private async stopRun(runId: string, loopCfg?: RunConfig & { nativeRef: string }): Promise<string | undefined | false> {
    if (loopCfg && !this.sessions.get(runId)?.proc) {
      try {
        // A keeper still running the session from an earlier launch is taken back first: never two processes on it.
        await this.takeBackKept(loopCfg)
      } catch (err) {
        console.warn(`[orbit] claude run ${runId}: Stop could not take back its process to cancel its loop: ${errorMessage(err)}`)
        return `The loop may still be scheduled: Orbit could not reach the session to cancel it (${errorMessage(err)}).`
      }
    }
    const session = this.sessions.get(runId)
    const proc = session?.proc ?? null
    if (session && proc && session.busy) await this.interruptTurn(session, proc)
    const cfg = session?.cfg ?? loopCfg ?? this.resuming.get(runId)
    // Nothing Orbit knows of the run's session: nothing more to stop.
    if (!cfg) return false
    const jobs = await this.readJobs(cfg)
    // A record that cannot be read cannot say no loop is scheduled: Stop falls short, and says so.
    if (jobs === null) return LOOP_UNVERIFIED
    const loops = jobs.filter((j) => j.kind === 'loop')
    if (loops.length === 0) return
    const live = session?.proc ?? null
    // Another child took the session while the record was read: that path owns it now.
    if (live && live !== proc) return false
    if (live) {
      // A shell or agent still running in the child would end with it: the child stays, and so does its loop.
      if (jobs.length > loops.length) {
        console.warn(`[orbit] claude run ${runId}: ${LOOP_KEPT_FOR_JOBS}`)
        return LOOP_KEPT_FOR_JOBS
      }
      this.stopProc(session!)
    }
    // The child cancelling the loop resumes the session only once no other process of Orbit's has it: one that runs on,
    // even killed outright, leaves the loop where it is.
    if (!(await this.exitedForStop(runId))) {
      console.warn(`[orbit] claude run ${runId}: ${LOOP_PROCESS_STUCK}`)
      return LOOP_PROCESS_STUCK
    }
    return this.endLoops(cfg, loops)
  }

  private async interruptTurn(session: Session, proc: Proc): Promise<void> {
    session.busy = false
    this.opts.mcpProgress?.clear(session.cfg.runId)
    session.dropping = true
    session.heldText = null
    proc.requests.clear()
    this.storeState(session, proc)
    // Best effort once written: the local turn is already abandoned and the supervisor must
    // still mark the run interrupted, so a missing or failed ack is logged, not thrown.
    try {
      await this.control(proc, { subtype: 'interrupt' })
    } catch (err) {
      console.warn(`[orbit] claude interrupt for run ${session.cfg.runId} not acknowledged: ${(err as Error).message}`)
    }
  }

  /**
   * Has Claude cancel the session's loops in a child that can do nothing else (cancelLoopsInChild), then reads the
   * session's record: with no loop left Stop did all it does (the next send resumes the session as usual); with a loop
   * still there, or no record to tell, Stop fell short and the run's error says so (LOOP_STILL_SCHEDULED). Either way
   * what happened is logged.
   */
  private async endLoops(cfg: Session['cfg'], loops: BackgroundJob[]): Promise<string | undefined> {
    const runId = cfg.runId
    const turnError = await this.cancelLoopsInChild(cfg, loops).catch((err: unknown) => `the child could not start: ${errorMessage(err)}`)
    const left = await this.readJobs(cfg)
    const still = left === null ? null : left.filter((j) => j.kind === 'loop')
    if (still !== null && still.length === 0) {
      if (turnError) console.warn(`[orbit] claude run ${runId}: the turn cancelling its loop fell short (${turnError}), but its record shows no loop left`)
      return
    }
    const why = still === null ? 'its record could not be read' : `its record still shows ${still.map((j) => j.id).join(', ')}`
    console.warn(`[orbit] claude run ${runId}: ${LOOP_STILL_SCHEDULED} (${why}${turnError ? `; ${turnError}` : ''})`)
    return LOOP_STILL_SCHEDULED
  }

  /**
   * Resumes the session in a short-lived child restricted to cancelling loops (buildStopLoopArgs: only CronDelete and
   * ScheduleWakeup exist in it, no MCP server, no settings file's allow rule, default permission mode), sends it the
   * message that has Claude cancel them (stopLoopText, with a uuid of its own so its turn is known), and allows only
   * the exact cancel (stopLoopAllows) when it asks. Waits at most STOP_LOOP_MS for that turn to end, then stops the
   * child, whatever it was doing: a loop tick or anything queued in it ends with it, and none of it reaches the run.
   * Resolves to why the turn fell short, or null when it ended.
   */
  private async cancelLoopsInChild(cfg: Session['cfg'], loops: BackgroundJob[]): Promise<string | null> {
    const runId = cfg.runId
    const bin = await this.bin.get()
    // Orbit quitting (dispose) stops the restricted children it has and starts none.
    if (this.disposed) throw new Error('Orbit is quitting')
    // A restricted child, not the session: Orbit's own environment, without the artifact tools.
    const child = this.launchChild(bin, buildStopLoopArgs(cfg), cfg.folder, claudeChildEnv(this.env))
    const ms = this.opts.stopLoopMs ?? STOP_LOOP_MS
    const closed = closeOf(child)
    this.trackClosing(runId, child, closed)
    // Orbit's while it runs (hold, ownPids), and no other child of the run starts meanwhile (assertNoStopSince); its exit
    // is the session's release.
    this.stopChildren.set(runId, child)
    this.released.delete(runId)
    void closed.then(() => {
      if (this.stopChildren.get(runId) !== child) return
      this.stopChildren.delete(runId)
      this.noteReleased(runId, child, !this.sessions.get(runId)?.proc)
    })
    let exited!: () => void
    this.exiting.set(runId, new Promise<void>((resolve) => (exited = resolve)))
    const stderr = collectStderr(child.stderr)
    const ids = new Set(cronIds(loops))
    const uuid = randomUUID()
    let ours = false
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await new Promise<string | null>((resolve) => {
        timer = setTimeout(() => resolve(`its turn did not end within ${Math.ceil(ms / 1000)}s`), ms)
        child.on('error', (err) => resolve(`claude failed: ${err.message}`))
        child.on('close', (code, signal) =>
          resolve(withStderr(`claude exited (${signal ? `signal ${signal}` : `code ${code}`}) before its turn ended`, stderr.slice(-STDERR_TAIL))),
        )
        readMessages(child.stdout, (m) => {
          if (m.type === 'control_request') {
            const { request_id: id, request } = m as Extract<StreamMessage, { type: 'control_request' }>
            if (request.subtype !== 'can_use_tool') return writeMessage(child.stdin, controlError(id, `Orbit does not handle ${request.subtype}`))
            const req = request as CanUseToolRequest
            const allowed = stopLoopAllows(req.tool_name, req.input, ids)
            writeMessage(child.stdin, controlResponse(id, allowed ? { behavior: 'allow', updatedInput: allowed } : { behavior: 'deny', message: DECLINED }))
          } else if (m.type === 'command_lifecycle' && m['state'] === 'started') {
            // A loop tick may start first: only the turn answering Orbit's message settles the wait.
            ours = m['command_uuid'] === uuid
          } else if (m.type === 'result' && ours) {
            const r = m as Extract<StreamMessage, { type: 'result' }>
            const text = typeof r.result === 'string' ? r.result : ''
            resolve(r.is_error ? text || r.errors?.join('\n') || `claude turn failed (${r.subtype})` : null)
          }
        })
        writeMessage(child.stdin, { ...userMessage(stopLoopText(loops)), uuid })
      })
    } finally {
      clearTimeout(timer)
      child.stdin.end()
      child.kill()
      // Its record is read next: the child has exited by then, so it writes nothing more to it. One that runs on even
      // killed outright stays Orbit's, and nothing resumes the session, until it exits.
      const gone = await stoppedChild(child, closed)
      exited()
      if (!gone) console.warn(`[orbit] claude run ${runId}: the child cancelling its loop did not exit, even killed outright`)
    }
  }

  private readonly occurrences = new WeakMap<CanUseToolRequest, { generation: string; line?: number; rules?: AllowRule[] }>()

  currentRequest(runId: string, id: string) {
    const proc = this.sessions.get(runId)?.proc
    const request = proc?.requests.get(id)
    if (!proc || proc.stopped || proc.gone || proc.detached || !request || proc.answered.has(id)) return
    const occurrence = this.occurrences.get(request)
    if (!occurrence || (proc.child instanceof KeptChild && (!proc.child.hello?.guardedAnswers || !occurrence.line))) return
    return { request, generation: occurrence.generation }
  }

  async answer(runId: string, providerRequestId: string, answer: RequestAnswer, generation?: string): Promise<void> {
    const proc = this.sessions.get(runId)?.proc
    if (proc?.answered.has(providerRequestId)) return // a repeat answer is a no-op: the CLI got exactly one
    const req = proc?.requests.get(providerRequestId)
    if (!proc || !req) throw new RequestGoneError(`No open Claude request ${providerRequestId} for run ${runId}`)
    if (answer.kind === 'approval' && answer.decision === 'acceptAlways' &&
        this.currentRequest(runId, providerRequestId)?.generation !== answer.generation) throw new Error('Claude approval changed')
    const occurrence = this.occurrences.get(req)
    const result = permissionResult(providerRequestId, req, answer, occurrence?.rules)
    const response = controlResponse(providerRequestId, result)
    if (generation !== undefined && this.currentRequest(runId, providerRequestId)?.generation !== generation) throw new RequestGoneError('Approval changed')
    if (!(await this.respond(proc, occurrence?.line, response))) throw new RequestGoneError('Approval changed before it reached Claude')
    if (proc.requests.get(providerRequestId) !== req) return
    if (answer.kind === 'approval' && answer.decision === 'decline') {
      const operation = trackerWrite(req.tool_name, { input: req.input })
      if (operation) this.opts.trackerRefused?.(runId, operation)
    }
    proc.requests.delete(providerRequestId)
    proc.answered.add(providerRequestId)
    this.emit(runId, { type: 'request.closed', providerRequestId })
  }

  /**
   * Writes `response` to the child's permission request that came on its keeper's line `line`, resolving whether it
   * went on. A kept child's keeper takes an answer to a permission request only through its guarded answer, never on
   * raw input (keeper.ts rawInputRefusal); any other child's goes on its stdin.
   */
  private async respond(proc: Proc, line: number | undefined, response: object): Promise<boolean> {
    const child = proc.child
    if (!(child instanceof KeptChild && child.hello?.guardedAnswers)) {
      writeMessage(child.stdin, response)
      return true
    }
    return !!line && child.answerIfOpen(line, JSON.stringify(response))
  }

  /** respond, for an answer Orbit gives on its own (nobody waits on it): one that did not go on is logged. */
  private respondNow(runId: string, proc: Proc, line: number | undefined, response: object): void {
    const lost = (why: string) => console.warn(`[orbit] claude run ${runId}: Orbit's own answer to a request did not reach it (${why})`)
    this.respond(proc, line, response).then((sent) => sent || lost('it was no longer open'), (err: unknown) => lost(errorMessage(err)))
  }

  /**
   * Whether a child of Orbit's holds the run's session now (a keeper out of this Orbit's reach counts: unreachable),
   * and when the last one ended (epoch ms; null: none ended).
   */
  hold(runId: string): AdapterHold {
    return { live: this.runsAgent(runId), goneAt: this.released.get(runId) ?? null }
  }

  /** A child of the run's runs: the session's, a keeper's out of reach, or one cancelling its loops. ProviderAdapter.runsAgent. */
  runsAgent(runId: string): boolean {
    return !!this.sessions.get(runId)?.proc || this.unreachableRuns.has(runId) || this.stopChildren.has(runId)
  }

  /**
   * Every child's pid that may still show in the CLI session registry: the live ones, and those that ended within
   * RECENT_PID_MS (a stopped child's record outlives it for a moment). A registry holder with one of them is Orbit's.
   */
  ownPids(now = Date.now()): Set<number> {
    for (const [pid, at] of this.recentPids) if (now - at > RECENT_PID_MS) this.recentPids.delete(pid)
    const live = [...this.sessions.values()].flatMap((s) => (s.proc?.child.pid ? [s.proc.child.pid] : []))
    const away = [...this.unreachableRuns.values()].flatMap((pid) => (pid ? [pid] : []))
    const stopping = [...this.stopChildren.values()].flatMap((c) => (c.pid ? [c.pid] : []))
    return new Set([...live, ...away, ...stopping, ...this.recentPids.keys()])
  }

  /**
   * Another process holds the run's session: the idle child writes nothing more (a send resumes in a new child once
   * the supervisor stopped it), its open requests are declined, and it is stopped as soon as its turn is over and no
   * background job of its own runs, without the idle wait.
   */
  releaseWhenIdle(runId: string): void {
    const session = this.sessions.get(runId)
    if (!session?.proc || session.releasing) return
    session.releasing = true
    this.clearIdle(session)
    this.armIdle(session, 0)
  }

  /**
   * Orbit's terminal takes the run's session: its idle child is released (releaseWhenIdle: stopped once its turn and
   * background jobs are over) and this resolves once that child, and any stop child, has exited, so the TUI is the only
   * writer. Refused, at once, when background jobs the child started keep it running (they would end with it; it is
   * stopped once they end, and the terminal can open then), and when a child runs out of this Orbit's reach. Cancelled
   * (`signal`) while the child still waits to be stopped, the child stays Orbit's, as with its jobs; one already told to
   * stop is waited out first, and the next send resumes the session.
   */
  async stepAside(runId: string, signal?: AbortSignal): Promise<void> {
    if (this.unreachableRuns.has(runId)) throw new Error(processAwayMessage(this.unreachableRuns.get(runId)))
    if (this.sessions.get(runId)?.jobsPending) throw new Error(TERMINAL_JOBS)
    signal?.throwIfAborted()
    // Released here, not already for another writer (an Open in Claude handoff, a session taken up outside): only a
    // release of its own is undone when the terminal does not take the session after all.
    const before = this.sessions.get(runId)
    const ours = !!before?.proc && !before.releasing
    this.releaseWhenIdle(runId)
    // Waits on the child itself: its exit is what frees the session.
    while (this.sessions.get(runId)?.proc || this.stopChildren.has(runId)) {
      const session = this.sessions.get(runId)
      // Its jobs keep it, or the terminal no longer wants it (cancelled): the session stays Orbit's as it was, its open
      // requests answered here again, not declined.
      if (session?.jobsPending || signal?.aborted) {
        if (ours && session?.releasing) {
          session.releasing = false
          this.clearIdle(session)
          this.armIdle(session, this.opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS)
        }
        if (signal?.aborted) throw signal.reason
        throw new Error(TERMINAL_JOBS)
      }
      // A cancel wakes the wait at once.
      await sleep(STEP_ASIDE_POLL_MS, signal)
    }
    // The stopped children's own exits (killed outright when a stop is not enough), never the relaunch wait (`exiting`),
    // which gives up after RELAUNCH_EXIT_MS with the child still running. Not cut short by a cancel: until they exit,
    // the terminal's hold is what keeps a send from starting a second writer beside them.
    const exited = await Promise.all([...(this.closing.get(runId) ?? [])].map((c) => stoppedChild(c.child, c.closed)))
    if (exited.includes(false)) throw new Error(TERMINAL_CHILD_STUCK)
    // The next resume starts from the run as it is then (a model picked in the TUI, read back when Orbit takes it back),
    // not from the settings this one launched with.
    if (!this.sessions.get(runId)?.proc) this.sessions.delete(runId)
  }

  /**
   * Claude Code's TUI resuming the run's session with the run's settings (model, permission mode, effort, speed,
   * Chrome) and Orbit's injected skills and session tools, which a resume does not restore by itself.
   */
  async terminalLaunch(cfg: RunConfig & { nativeRef: string }): Promise<TerminalLaunch> {
    const injected = await this.inject(cfg)
    const args = buildClaudeArgs(cfg, { resume: true, interactive: true, ...(injected ? { skillsDir: injected.dir } : {}) }, this.env)
    return { file: await this.bin.get(), args, env: this.runEnv(cfg) }
  }

  /** A run's environment: a session's (claudeSessionEnv, the artifact tools on), or Orbit's own for a tool-less run. */
  private runEnv(cfg: { tools?: 'none' | undefined }): NodeJS.ProcessEnv {
    return cfg.tools === 'none' ? claudeChildEnv(this.env) : claudeSessionEnv(this.env)
  }

  /**
   * The run's extra folders changed to `extraFolders`. --add-dir is a launch argument, so a child launched with another
   * list is stopped as soon as that ends nothing, exactly as after a speed change (launchStale): an idle child at once,
   * so a turn Claude starts by itself (a scheduled wakeup) never runs with a removed folder, a busy one as its turn
   * ends, and one with a background job still running once the job ends (the idle path says so, FOLDERS_WAIT). The
   * next send resumes the session in a new child with the list. A change made and undone while the child runs
   * relaunches nothing. With no session, a no-op: the next launch reads the run's list.
   */
  foldersChanged(runId: string, extraFolders: string[]): void {
    const session = this.sessions.get(runId)
    if (session) this.relaunchAt(session, { ...session.cfg, extraFolders })
  }

  /**
   * Chad changed the run's speed. fastMode is a launch setting in `-p`, so a child at the other speed is stopped as soon
   * as stopping it ends nothing (the idle path's rules: no turn, no open request, no background job, see launchStale),
   * and the next send resumes the session in a new child at the new speed. Until then a send goes to the old child,
   * which the run log says once. With no session, a no-op: the next launch reads the run's speed.
   */
  setFast(runId: string, fast: boolean): void {
    this.relaunchWith(runId, { fast })
  }

  /**
   * Chad changed the run's effort. --effort is a launch argument, so it takes a new child exactly as a speed does
   * (setFast). Null (a switch to a model whose default effort is none) takes a new child launched without --effort.
   */
  setEffort(runId: string, effort: string | null): void {
    this.relaunchWith(runId, { effort })
  }

  /**
   * Chad switched the run to another Claude model. --model is a launch argument, so the session resumes in a new child
   * on it exactly as at a new speed (setFast): the transcript carries the conversation across.
   */
  setModel(runId: string, model: string): void {
    this.relaunchWith(runId, { model })
  }

  /**
   * The run's session asks for `change` from now (relaunchAt); with no session, or nothing new, a no-op. A null effort
   * drops it from the session's config, so the next child names none.
   */
  private relaunchWith(runId: string, change: { model?: string; fast?: boolean; effort?: string | null }): void {
    const session = this.sessions.get(runId)
    if (!session) return
    const { effort, ...rest } = change
    const next: Session['cfg'] = { ...session.cfg, ...rest }
    if (effort === null) delete next.effort
    else if (effort !== undefined) next.effort = effort
    const [now, asked] = [launchOf(session.cfg), launchOf(next)]
    if (now.model === asked.model && now.fast === asked.fast && now.effort === asked.effort) return
    this.relaunchAt(session, next)
  }

  /**
   * The session asks for `cfg` from now (setModel, setFast, setEffort, foldersChanged, resume): a child launched
   * otherwise is stopped once that is safe. A wait said for a change no longer pending is over. A model, speed or effort
   * change the child holds up (a turn, an open request, a background job) is said at once (SPEED_WAITS); a folder
   * change only while a job holds it (FOLDERS_WAIT), as the idle path says it.
   */
  private relaunchAt(session: Session, cfg: Session['cfg']): void {
    session.cfg = cfg
    const proc = session.proc
    const why = proc ? waitNotice(session, proc) : null
    if (isLaunchWait(session.speedNotice) && session.speedNotice !== why) session.speedNotice = null
    if (!proc || !why) return
    const held = session.jobsPending || (why === SPEED_WAITS && (session.busy || session.dropping || proc.requests.size > 0))
    if (held) this.speedNotice(session, why)
    // Checked now, then again as the turn ends and as jobs finish (armIdle skips the quiet wait for a stale child).
    this.clearIdle(session)
    this.armIdle(session, 0)
  }

  /**
   * The Remote Control setting changed (REMOTE_CONTROL_KEYS.claude): every session asks for it from now, and each live
   * child is brought to it at once. Off turns it off in every child that may have it, so no session stays reachable
   * from the phone; on turns it on in each that has tools and is not on yet.
   */
  setRemoteControl(on: boolean): void {
    this.remoteSetting = on
    for (const session of this.sessions.values()) {
      if (!session.proc) continue
      session.proc.remote.failure = null
      this.applyRemote(session, session.proc)
    }
    this.remoteChanged()
  }

  /**
   * Where Claude's Remote Control stands: error while a live child's failure matters (remoteFailure), else off by the
   * setting, unavailable once the latest initialize of a run with tools answered remote_control_available false, else on.
   */
  remoteControlStatus(): RemoteControlStatus {
    const failure = this.remoteFailure()
    // A turn-off that failed reads as one whatever else is so: its session may still be reachable from the phone.
    if (failure?.off) return { state: 'error', reason: failure.reason }
    if (!this.remoteSetting) return { state: 'off' }
    // The account has none, which says more than a turn-on that failed.
    if (this.remoteAvailable === false) return { state: 'unavailable', reason: REMOTE_CONTROL_UNAVAILABLE }
    if (failure) return { state: 'error', reason: failure.reason }
    return { state: 'on' }
  }

  /**
   * A live child's Remote Control failure that matters now: a turn-off that failed (first, whichever child), or, while
   * the setting is on, any failure of a run with tools. Null when none does.
   */
  private remoteFailure(): { reason: string; off: boolean } | null {
    let found: { reason: string; off: boolean } | null = null
    for (const session of this.sessions.values()) {
      const proc = session.proc
      const failure = proc && !proc.gone ? proc.remote.failure : null
      if (failure?.off) return failure
      if (failure && this.remoteSetting && session.cfg.tools !== 'none') found ??= failure
    }
    return found
  }

  /** Calls onRemoteControlChange when remoteControlStatus says something it did not last time. */
  private remoteChanged(): void {
    const now = JSON.stringify(this.remoteControlStatus())
    if (now === this.remoteTold) return
    this.remoteTold = now
    this.opts.onRemoteControlChange?.()
  }

  /** A child's initialize answered: its Remote Control availability is recorded, then brought to the setting. */
  private initialized(session: Session, proc: Proc, answer: unknown): void {
    if (session.proc !== proc) return
    const reported = isRecord(answer) ? answer['remote_control_available'] : undefined
    proc.remote.available = typeof reported === 'boolean' ? reported : null
    // A tool-less run starts in safe mode, so its answer is not the account's.
    if (typeof reported === 'boolean' && session.cfg.tools !== 'none') {
      this.remoteAvailable = reported
      this.remoteChanged()
    }
    this.applyRemote(session, proc)
  }

  /**
   * Asks the child for Remote Control as its session wants it (a run with tools, the setting on, the CLI not saying it
   * is unavailable), unless it was already asked that. Waits for its initialize's answer. A failure is logged and
   * shown as the status's error, never the run's: the session goes on without the phone.
   */
  private applyRemote(session: Session, proc: Proc): void {
    const remote = proc.remote
    if (session.proc !== proc || proc.gone || remote.available === undefined) return
    const want = session.cfg.tools !== 'none' && this.remoteSetting && remote.available !== false
    if (want === remote.on) return
    // Asked even of a CLI whose initialize does not report Remote Control, while it may be on (a child taken back, whose
    // replayed bridge_state says nothing now): one without it answers a turn-off harmlessly.
    remote.on = want
    const seq = ++remote.seq
    const runId = session.cfg.runId
    const request = want ? { enabled: true, name: session.cfg.title ?? basename(session.cfg.folder) } : { enabled: false }
    this.control(proc, { subtype: 'remote_control', ...request }).then(
      () => {
        if (seq !== remote.seq) return
        remote.failure = null
        this.remoteChanged()
      },
      (err: unknown) => {
        // A child that went took its connection with it.
        if (proc.gone || seq !== remote.seq) return
        // A CLI that does not report Remote Control and refuses it has none: off, and a refused turn-off is no failure (an
        // old CLI with no remote_control has no bridge to turn off, and is not asked again).
        const without = remote.available === null && err instanceof ControlRefused
        if (without && !want) {
          remote.on = false
          return
        }
        // Unknown now (an unanswered turn-on may still connect, and says so in bridge_state): the next change asks again.
        remote.on = without ? false : null
        const reason = `Claude Code could not turn Remote Control ${want ? 'on' : 'off'}: ${errorMessage(err)}`
        console.warn(`[orbit] claude run ${runId}: ${reason}`)
        remote.failure = { reason, off: !want }
        this.remoteChanged()
      },
    )
  }

  /**
   * A child's live bridge_state. Connected marks it on and ends its failure, and one the setting does not want (off, or
   * a tool-less run) is turned off at once: the CLI's own config can connect it at startup (remoteControlAtStartup),
   * and Orbit's setting decides for the sessions it runs. A failure says why it stopped.
   */
  private bridgeState(session: Session, proc: Proc, m: Record<string, unknown>): void {
    const state = m['state']
    if (state === 'connected') {
      // Connected is on, whatever Orbit thought (a turn-on answered after its timeout, or one the CLI made itself).
      proc.remote.on = true
      proc.remote.failure = null
      this.applyRemote(session, proc)
      this.remoteChanged()
      return
    }
    if (state === 'failed' || state === 'policy_disabled') {
      const detail = typeof m['detail'] === 'string' && m['detail'] ? m['detail'] : String(state)
      const reason = state === 'policy_disabled' ? `Your organization's policy turned Remote Control off: ${detail}` : `Remote Control lost its connection: ${detail}`
      proc.remote.failure = { reason, off: false }
      this.remoteChanged()
    }
  }

  /** Closes the run's child. The session lives on in the CLI's transcript for resume. */
  async stop(runId: string): Promise<void> {
    this.close(runId)
  }

  /**
   * On app quit. A kept child that is mid-turn, waiting on an answer, or running background jobs is let go and keeps
   * running under its keeper, for reattach to take back at launch; every other child is stopped. Runs are not failed:
   * their sessions resume later. Every keeper this launch started is waited for until it said hello (its launcher
   * check passed, so it runs on once Orbit is gone, and its queued writes went), up to CLAUDE_DISPOSE_MARGIN_MS before
   * `deadline` (letRunsGo passes it; QUIT_MS.claude from now by default); a let-go one that did not is marked
   * undelivered (detach). Resolves once each kept child is let go or told to stop.
   */
  async dispose(deadline = Date.now() + QUIT_MS.claude): Promise<void> {
    const by = deadline - CLAUDE_DISPOSE_MARGIN_MS
    // A child cancelling a loop for Stop ends with Orbit, and none starts after: what it did is in the session's record.
    this.disposed = true
    for (const child of this.stopChildren.values()) child.kill()
    const pending: Promise<unknown>[] = []
    for (const [runId, session] of [...this.sessions]) {
      const proc = session.proc
      if (!proc || !(proc.child instanceof KeptChild)) this.close(runId)
      else if (this.mustOutlive(session, proc)) pending.push(this.detach(runId, session, proc, proc.child, by))
      else pending.push(this.disposeIdle(runId, session, proc, proc.child, by))
    }
    // The rest (one stopped since it started, its stop still queued for it) too, so none is left to refuse.
    pending.push(waitAtMost(Promise.allSettled([...this.unconfirmed].map((c) => c.ready)), Math.max(0, by - Date.now())))
    await Promise.all(pending)
  }

  /** A child whose turn, open request or background jobs would end with it. Jobs known to run, without a read. */
  private mustOutlive(session: Session, proc: Proc): boolean {
    return session.busy || proc.requests.size > 0 || session.jobsPending
  }

  /** An idle kept child at quit: let go while its record shows background jobs running (stopping it ends them). */
  private async disposeIdle(runId: string, session: Session, proc: Proc, child: KeptChild, by: number): Promise<void> {
    const jobs = (await this.readJobs(session.cfg)) ?? []
    if (this.sessions.get(runId) !== session || session.proc !== proc) return
    if (jobs.length > 0 || this.mustOutlive(session, proc)) return this.detach(runId, session, proc, child, by)
    this.close(runId)
  }

  /**
   * Lets go of a kept child: it runs on under its keeper, and nothing more it says is this Orbit's. Waits, until `by`
   * (epoch ms), for its keeper to answer and what was written to reach it; what never will (a quit right after the
   * start, before the keeper passed its launcher check and answered) is marked on the keeper's folder, so the next
   * launch treats the run's delivery as uncertain.
   */
  private async detach(runId: string, session: Session, proc: Proc, child: KeptChild, by: number): Promise<void> {
    this.letGo(runId, session, proc)
    if (await child.detach(Math.max(0, by - Date.now()))) return
    try {
      markReleased(runId, child.gen, 'undelivered')
    } catch (err) {
      console.warn(`[orbit] could not mark the undelivered start of claude run ${runId}: ${errorMessage(err)}`)
    }
  }

  /** Orbit lets go of a kept child: the run's session goes, and nothing more the child says is this Orbit's. */
  private letGo(runId: string, session: Session, proc: Proc): void {
    this.sessions.delete(runId)
    this.opts.mcpProgress?.clear(runId)
    this.hub.forget(runId)
    this.clearIdle(session)
    session.proc = null
    proc.stopped = true
    proc.detached = true
    this.rejectControls(proc, new Error('Orbit let go of claude'))
  }

  private close(runId: string): void {
    const session = this.sessions.get(runId)
    if (!session) return
    this.sessions.delete(runId)
    this.hub.forget(runId)
    this.stopProc(session)
  }

  /** Ends the session's child, if any, without failing the run; the session can resume in a new child. */
  private stopProc(session: Session): void {
    this.opts.mcpProgress?.clear(session.cfg.runId)
    this.clearIdle(session)
    const proc = session.proc
    if (!proc) return
    // A new child for the run waits for this one to exit, even across a closed session (stop, then resume), at most
    // RELAUNCH_EXIT_MS; only Stop's loop path kills one that does not exit by then (exitedForStop).
    const closed = closeOf(proc.child)
    this.trackClosing(session.cfg.runId, proc.child, closed)
    session.proc = null
    this.noteReleased(session.cfg.runId, proc.child)
    proc.stopped = true
    if (proc.child instanceof KeptChild) {
      try {
        markReleased(session.cfg.runId, proc.child.gen, 'stopped')
      } catch (err) {
        // Nothing to mark once its folder is gone.
        if (!isMissing(err)) console.warn(`[orbit] could not mark the stopped keeper of run ${session.cfg.runId}: ${errorMessage(err)}`)
      }
    }
    this.rejectControls(proc, new Error('claude stopped'))
    proc.child.stdin.end()
    proc.child.kill()
    this.exiting.set(session.cfg.runId, waitAtMost(closed, RELAUNCH_EXIT_MS))
  }

  /** Keeps a stopped child of the run as closing until it closes (exitedForStop). */
  private trackClosing(runId: string, child: ChildLike, closed: Promise<void>): void {
    const entry = { child, closed }
    const set = this.closing.get(runId) ?? new Set()
    this.closing.set(runId, set.add(entry))
    void closed.then(() => {
      set.delete(entry)
      if (set.size === 0 && this.closing.get(runId) === set) this.closing.delete(runId)
    })
  }

  /**
   * Whether every child of the run Orbit stopped has exited, for Stop's loop path, where two processes on one session
   * must never be: one still running after RELAUNCH_EXIT_MS is killed outright and given KILL_WAIT_MS more
   * (stoppedChild); false if one runs on even then. Idle stops and relaunches only wait (stopProc).
   */
  private async exitedForStop(runId: string): Promise<boolean> {
    const waits = [...(this.closing.get(runId) ?? [])].map(({ child, closed }) => stoppedChild(child, closed))
    return (await Promise.all(waits)).every(Boolean)
  }

  /** Activity on the session: its idle clock starts over. One timer per session, re-armed only when it fires. */
  private touchIdle(session: Session): void {
    session.lastActivity = Date.now()
    if (!session.idleTimer) this.armIdle(session, this.opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS)
  }

  private armIdle(session: Session, ms: number): void {
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null
      const proc = session.proc
      if (!proc || this.sessions.get(session.cfg.runId) !== session) return
      const idleMs = this.opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS
      // A record that showed jobs running is read again each check; otherwise the clock runs from the later of the
      // last activity and the last job seen running. A released child skips only that quiet wait.
      const quiet = Date.now() - Math.max(session.lastActivity, session.jobsSeenAt)
      // A child at a stale speed or effort waits only STALE_GRACE_MS of quiet: enough for a message queued in its last
      // turn to start the next one (which makes it busy) before it is stopped.
      const wait = launchStale(session, proc) ? this.staleGraceMs : idleMs
      if (!session.releasing && !session.jobsPending && quiet < wait) return this.armIdle(session, wait - quiet)
      // A released child's open requests will never be answered in Orbit (the session runs elsewhere): declined, so
      // its turn can end and the child stop.
      if (session.releasing) this.declineOpen(session, proc)
      // Mid-turn or waiting on an answer is not idle, however quiet; check again later.
      if (session.busy || session.dropping || proc.requests.size > 0) return this.armIdle(session, this.recheckMs(session, idleMs))
      void this.stopUnlessJobs(session, proc, idleMs)
    }, ms)
    session.idleTimer.unref?.()
  }

  /**
   * The session's background jobs still running, from its record; null, logged, when it cannot be read. The idle paths
   * read that as none and stop the child (a record that stays unreadable must not keep a process alive for good); a
   * send never stops a child on it (dropStaleIdle).
   */
  private async readJobs(cfg: Session['cfg']): Promise<BackgroundJob[] | null> {
    try {
      return await this.pendingJobs(cfg.nativeRef)
    } catch (err) {
      console.warn(`[orbit] reading background jobs of run ${cfg.runId} failed: ${errorMessage(err)}`)
      return null
    }
  }

  /**
   * A quiet child is stopped only once its record shows no background job still running (stopping it would end them):
   * while one runs it is checked again every JOBS_CHECK_MS (at most the idle timeout), and the idle clock starts once
   * the last one ended or went stale (liveBackgroundJobs). A record that cannot be read is logged and the child is
   * stopped, as before: with no reading there is no job to wait for, and a record that stays unreadable must not keep
   * a process alive for good.
   */
  private async stopUnlessJobs(session: Session, proc: Proc, idleMs: number): Promise<void> {
    const jobs = (await this.readJobs(session.cfg)) ?? []
    // Something moved while the record was read (a send, a turn, a stop): that path owns the child now.
    if (session.proc !== proc || this.sessions.get(session.cfg.runId) !== session || session.idleTimer) return
    if (session.busy || proc.requests.size > 0) return this.armIdle(session, this.recheckMs(session, idleMs))
    const now = Date.now()
    session.jobsPending = jobs.length > 0
    if (session.jobsPending) {
      const why = waitNotice(session, proc)
      if (why) this.speedNotice(session, why)
      session.jobsSeenAt = now
      return this.armIdle(session, Math.min(this.recheckMs(session, idleMs), this.opts.jobsCheckMs ?? JOBS_CHECK_MS))
    }
    const quiet = now - Math.max(session.lastActivity, session.jobsSeenAt)
    const wait = launchStale(session, proc) ? this.staleGraceMs : idleMs
    if (!session.releasing && quiet < wait) return this.armIdle(session, wait - quiet)
    // A wait for a speed, effort or folder change ends here: a later one is said again.
    if (isLaunchWait(session.speedNotice)) session.speedNotice = null
    this.stopProc(session)
  }

  /** Declines every request the child has open, once each, as Orbit declines a tool call. */
  private declineOpen(session: Session, proc: Proc): void {
    for (const [id, req] of [...proc.requests]) {
      proc.requests.delete(id)
      proc.answered.add(id)
      this.respondNow(session.cfg.runId, proc, this.occurrences.get(req)?.line, controlResponse(id, { behavior: 'deny', message: DECLINED }))
      this.emit(session.cfg.runId, { type: 'request.closed', providerRequestId: id })
    }
  }

  /** When a child that may not stop yet (busy, or jobs running) is checked again: a released one every jobs check. */
  private recheckMs(session: Session, idleMs: number): number {
    return session.releasing ? (this.opts.jobsCheckMs ?? JOBS_CHECK_MS) : idleMs
  }

  private pendingJobs(nativeRef: string): Promise<BackgroundJob[]> {
    if (this.opts.pendingJobs) return this.opts.pendingJobs(nativeRef)
    return pendingClaudeJobs(nativeRef, this.env)
  }

  /**
   * A child of the run ended or was stopped: its pid is Orbit's for a moment longer, and the session was let go then,
   * unless another child of the run holds it (`released` false).
   */
  private noteReleased(runId: string, child: ChildLike, released = true): void {
    const now = Date.now()
    if (released) this.released.set(runId, now)
    if (child.pid) this.recentPids.set(child.pid, now)
  }

  private clearIdle(session: Session): void {
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.idleTimer = null
  }

  private newSession(cfg: RunConfig & { nativeRef: string }): Session {
    return { cfg, proc: null, busy: false, dropping: false, heldText: null, authFailed: false, speedNotice: null, lastActivity: 0, jobsSeenAt: 0, jobsPending: false, releasing: false, idleTimer: null, sentFiles: new Set() }
  }

  /** `skills`: the injection folder the child loads at launch, null with none. */
  private spawnProc(session: Session, resume: boolean, bin: string, skills: Injected | null): void {
    const { cfg } = session
    const launch: ClaudeLaunch = { resume, ...(skills ? { skillsDir: skills.dir } : {}) }
    // A kept child's command line is its keeper's to build; spawnKept checks its values by the same rule first.
    const args = () => buildClaudeArgs(cfg, launch, this.env)
    const child = this.opts.spawn || cfg.endsWithOrbit ? this.launchChild(bin, args(), cfg.folder, this.runEnv(cfg)) : this.spawnUnderKeeper(cfg, bin, launch)
    if (child instanceof KeptChild) {
      this.unconfirmed.add(child)
      child.ready.then(
        () => this.unconfirmed.delete(child),
        () => this.unconfirmed.delete(child),
      )
    }
    Object.assign(this.wire(session, child, `claude at ${bin}`), { skills: skills?.loaded ?? null, skillsDir: skills?.dir ?? null })
  }

  /** A child that ends with Orbit (the tests' spawn when given), in `folder` with `env`, sent initialize. */
  private launchChild(bin: string, args: string[], folder: string, env: NodeJS.ProcessEnv): ChildLike {
    const child = this.opts.spawn ? this.opts.spawn(bin, args, folder) : spawnChild(bin, args, { cwd: folder, stdio: ['pipe', 'pipe', 'pipe'], env })
    // Writes after the child died surface through 'close', not as unhandled stream errors.
    child.stdin.on('error', () => {})
    writeMessage(child.stdin, controlRequest('init', { subtype: 'initialize' }))
    return child
  }

  /**
   * A child under a run keeper of its own, detached from Orbit, so its turn survives Orbit quitting. The keeper gets the
   * run's typed fields and builds the command line itself (buildClaudeArgs, with the env it passes the child). A run
   * the keeper would refuse (a bin, session or child its rule rejects, or a config over its size limit) throws here,
   * from spawnKept, before it starts. Sent initialize.
   */
  private spawnUnderKeeper(cfg: Session['cfg'], bin: string, launch: ClaudeLaunch): KeptChild {
    const child = spawnKept({
      runId: cfg.runId,
      sessionId: cfg.nativeRef,
      title: cfg.title ?? basename(cfg.folder),
      bin,
      child: keptChildOf(cfg, launch),
      cwd: cfg.folder,
      jobsCheckMs: this.opts.jobsCheckMs ?? JOBS_CHECK_MS,
      env: this.runEnv(cfg),
      ...(this.opts.keeperLaunch ? { launch: this.opts.keeperLaunch } : {}),
    })
    writeMessage(child.stdin, controlRequest('init', { subtype: 'initialize' }))
    return child
  }

  /**
   * Makes the child the session's process: with a new turn state, or with the one stored for its keeper (reattach,
   * replay; `reopen` the requests its child still waits on), at the speed and effort it launched at (`launch`). A kept
   * child's lines are read numbered (onKeptLine) so each is handled once and acked; its stdout carries the same lines
   * and is drained.
   */
  private wire(session: Session, child: ChildLike, name: string, kept?: KeptState, reopen: readonly string[] = [], launch = launchOf(session.cfg)): Proc {
    const proc: Proc = {
      child,
      gone: false,
      stopped: false,
      requests: new Map(),
      answered: new Set(),
      controls: new Map(),
      stderrTail: collectStderr(child.stderr),
      gen: kept?.gen ?? (child instanceof KeptChild ? child.gen : null),
      handledN: kept ? (kept.handled[kept.gen] ?? 0) : 0,
      storedTurn: null,
      detached: false,
      reopen: new Set(reopen),
      busyUndelivered: false,
      unstarted: 0,
      commands: null,
      terminalCommands: null,
      skills: null,
      model: launch.model,
      fast: launch.fast,
      effort: launch.effort,
      skillsDir: launch.skillsDir,
      extraFolders: launch.extraFolders ?? [],
      blind: false,
      // A child taken back may have been turned on by the last Orbit.
      remote: { available: undefined, on: kept ? null : false, seq: 0, failure: null },
    }
    const turn = kept ? { busy: kept.busy, dropping: kept.dropping, heldText: kept.heldText, speedNotice: kept.speedNotice } : { busy: false, dropping: false, heldText: null }
    Object.assign(session, { proc, ...turn, authFailed: false, jobsSeenAt: 0, jobsPending: false, releasing: false })
    this.released.delete(session.cfg.runId)

    // Writes after the child died surface through 'close', not as unhandled stream errors.
    child.stdin.on('error', () => {})
    child.on('error', (err) => this.onProcGone(session, proc, `${name} failed: ${err.message}`))
    // 'close' (not 'exit') fires after stderr drained, so the tail holds the crash output.
    // A kept child's 'close' comes only once this client took its exit after every line before it (a detached one
    // takes neither), so its keeper's folder has nothing left to replay.
    child.on('close', (code, signal) => {
      this.onProcGone(session, proc, `claude exited (${signal ? `signal ${signal}` : `code ${code}`})`)
      if (child instanceof KeptChild && !proc.detached) this.removeKeeper(session.cfg.runId, proc)
    })
    if (child instanceof KeptChild) {
      child.stdout.resume()
      child.on('out', (n: number, line: string, buffered = false, at?: number) => {
        if (proc.detached) return
        this.onKeptLine(session, proc, n, line, buffered, at)
        child.ack(n)
      })
      child.on('delivered', () => {
        if (!proc.busyUndelivered) return
        proc.busyUndelivered = false
        this.storeState(session, proc)
      })
    } else {
      readMessages(child.stdout, (m) => this.onMessage(session, proc, m))
    }
    this.touchIdle(session)
    return proc
  }

  /**
   * A kept child's stdout line n, handled once. A line at or below the last one handled (by this Orbit, or the one
   * whose state was stored) was handled before and is only acked, except a request the keeper says its child still
   * waits on, which opens again here (the supervisor shows a request it already shows once). The line's events and
   * the state after it are stored in one commit, so a crash can neither lose nor repeat them. `at`: when its keeper
   * received it (epoch ms), if it says.
   */
  private onKeptLine(session: Session, proc: Proc, n: number, line: string, buffered: boolean, at?: number): void {
    if (session.proc !== proc) return
    const m = parseJsonObject<StreamMessage>(line)
    const seen = n <= proc.handledN
    if (seen && !(m && isCanUseTool(m) && proc.reopen.has(requestIdOf(m)))) return
    this.commitKept(session, proc, () => {
      if (m) this.whileReplaying(buffered ? { at } : null, () => this.onMessage(session, proc, m, n))
      proc.handledN = Math.max(proc.handledN, n)
      // A control request opens a request or answers the child: a replay would do either again.
      return m?.type === 'control_request'
    })
  }

  /** Runs `handle` with replayingKept set to `replaying`: the buffered line being handled, or null for a live one. */
  private whileReplaying(replaying: { at: number | undefined } | null, handle: () => void): void {
    const before = this.replayingKept
    this.replayingKept = replaying
    try {
      handle()
    } finally {
      this.replayingKept = before
    }
  }

  /** Stores the session's turn state for its keeper when a write or an interrupt changed it, for a reattach to start from. */
  private storeState(session: Session, proc: Proc): void {
    if (proc.gen === null || session.proc !== proc) return
    this.commitKept(session, proc)
  }

  /**
   * Runs `handle` and stores, in the same commit, the child's last line handled with its turn state when that changed,
   * or when `handle` did what a replay would do again: emitted an event, or says so (true).
   */
  private commitKept(session: Session, proc: Proc, handle: () => boolean = () => false): void {
    const out: { write: KeptWrite | null } = { write: null }
    this.keeperState.commit(session.cfg.runId, () => {
      const emitted = this.emitted
      const replayable = handle() || this.emitted !== emitted
      const turn: KeptTurn = {
        gen: proc.gen!,
        busy: session.busy && !proc.busyUndelivered,
        heldText: session.heldText,
        dropping: session.dropping,
        speedNotice: session.speedNotice,
      }
      const changed = !sameTurn(turn, proc.storedTurn)
      out.write = replayable || changed ? { gen: turn.gen, n: proc.handledN, ...(changed ? { turn } : {}) } : null
      return out.write
    })
    if (out.write?.turn) proc.storedTurn = out.write.turn
  }

  /** What is stored for the run, with the turn state of keeper `gen`; a new turn state when none was stored for it. */
  private storedState(runId: string, gen: string): KeptState {
    const s = readKeptState(this.keeperState.read(runId))
    return s.gen === gen ? s : { ...freshState(gen), handled: s.handled }
  }

  /**
   * A keeper whose child exited while Orbit was closed: the lines no Orbit handled are handled as they would have been
   * live, then the child's exit, as of when it happened. The folder goes, so nothing replays twice.
   */
  private replay(cfg: RunConfig & { nativeRef: string }, gen: string, dead: DeadKeeper & { exited: KeeperExit }): ReattachResult {
    const existing = this.sessions.get(cfg.runId)
    if (existing?.proc) return 'attached'
    const session = existing ?? this.newSession(cfg)
    this.sessions.set(cfg.runId, session)
    this.unreachableRuns.delete(cfg.runId)
    const proc = this.wire(session, exitedChild(), 'claude', this.storedState(cfg.runId, gen))
    for (const { n, line, at } of dead.lines) this.onKeptLine(session, proc, n, line, true, at)
    proc.stderrTail.push(...dead.stderrTail)
    const { code, signal, at } = dead.exited
    // The child exited while Orbit was closed: a turn it left running failed then, not now.
    this.onProcGone(session, proc, `claude exited (${signal ? `signal ${signal}` : `code ${code}`})`, at)
    const exitedAt = Date.parse(at)
    this.released.set(cfg.runId, exitedAt)
    if (dead.meta?.childPid) this.recentPids.set(dead.meta.childPid, exitedAt)
    this.removeKeeper(cfg.runId, proc)
    return 'replayed'
  }

  /** A kept child exited and every line it wrote was handled: its own keeper's folder has nothing left to replay. */
  private removeKeeper(runId: string, proc: Proc): void {
    if (proc.gen !== null) this.dropKeeperGen(runId, proc.gen)
  }

  /**
   * A message as the CLI's stream takes it: its images and PDFs read back inline (none read when it has none), held to
   * a message's limits (checkMessageFiles) once more as they go: past them, the transcript line the CLI writes would be
   * too long for the thread to read. Any other file goes as a fileLine after the text, for Claude to read from its
   * saved path; `byPath` are those paths, for the session to allow reading (sentFiles). Every send path comes here,
   * whatever checked the message before.
   */
  private async wireMessage(message: UserMessage): Promise<{ line: ReturnType<typeof userMessage>; byPath: string[] }> {
    const inline: StoredAttachment[] = []
    const byPath: StoredAttachment[] = []
    for (const f of message.images) (isInline(f) ? inline : byPath).push(f)
    // After the words, as an inbox post carries them: Claude's last-prompt line, cut short, keeps the words.
    const text = joinParagraphs(message.text, fileLines(byPath))
    const paths = byPath.map((f) => f.path)
    if (inline.length === 0) return { line: userMessage(text), byPath: paths }
    const files = await loadAttachments(inline)
    checkMessageFiles(files.map((f) => base64Bytes(f.data)))
    return { line: userMessage(text, files), byPath: paths }
  }

  private write(session: Session, msg: unknown): void {
    const proc = session.proc!
    const wasBusy = session.busy
    proc.unstarted++
    session.busy = true
    this.touchIdle(session)
    writeMessage(proc.child.stdin, msg)
    if (!wasBusy && proc.child instanceof KeptChild && !proc.child.delivered) proc.busyUndelivered = true
    this.storeState(session, proc)
  }

  /** Resolves with the answer's body (undefined when it has none). */
  private control(proc: Proc, request: { subtype: string; [field: string]: unknown }, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    const id = `orbit-${request.subtype}-${++this.controlSeq}`
    const timeoutMs = this.opts.controlTimeoutMs ?? CONTROL_TIMEOUT_MS
    const answer = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        proc.controls.delete(id)
        reject(new Error(`claude did not acknowledge ${request.subtype} within ${timeoutMs}ms`))
      }, timeoutMs)
      proc.controls.set(id, { resolve, reject, timer })
      writeMessage(proc.child.stdin, controlRequest(id, request))
    })
    return unlessAborted(answer, signal, () => {
      clearTimeout(proc.controls.get(id)?.timer)
      proc.controls.delete(id)
    })
  }

  private rejectControls(proc: Proc, err: Error): void {
    for (const c of proc.controls.values()) {
      clearTimeout(c.timer)
      c.reject(err)
    }
    proc.controls.clear()
  }

  /**
   * A busy run fails with the stderr tail; an idle run resumes in a new child on the next send. `exitedAt` (ISO): the
   * child exited then, while Orbit was closed, so the failure is replayed and carries that time.
   */
  private onProcGone(session: Session, proc: Proc, reason: string, exitedAt?: string): void {
    if (proc.gone) return
    proc.gone = true
    // Its Remote Control failure, if any, went with it.
    if (proc.remote.failure) this.remoteChanged()
    if (!proc.stopped) this.noteReleased(session.cfg.runId, proc.child)
    const tail = proc.stderrTail.slice(-STDERR_TAIL)
    const message = withStderr(reason, tail)
    this.rejectControls(proc, new Error(message))
    if (proc.stopped || session.proc !== proc) return
    session.proc = null
    this.clearIdle(session)
    if (!session.busy) return
    this.sessions.delete(session.cfg.runId)
    this.hub.forget(session.cfg.runId)
    const failure = LOGIN_RE.test(tail.join('\n')) ? NOT_LOGGED_IN : message
    this.fail(session, failure, exitedAt)
  }

  /**
   * Ends the turn as failed. `exitedAt` (ISO): the child exited then, while Orbit was closed, so the failure is stored
   * replayed and carries that time as its completedAt.
   */
  private fail(session: Session, message: string, exitedAt?: string): void {
    this.opts.mcpProgress?.clear(session.cfg.runId)
    session.busy = false
    session.heldText = null
    this.emit(session.cfg.runId, { type: 'run.failed', message, ...(exitedAt === undefined ? {} : { completedAt: exitedAt, replayed: true }) })
  }

  private onMessage(session: Session, proc: Proc, m: StreamMessage, line?: number): void {
    if (session.proc !== proc) return
    this.touchIdle(session)
    const runId = session.cfg.runId
    switch (m.type) {
      case 'system': {
        if (m['subtype'] === 'commands_changed') {
          proc.commands = claudeCommands(m['commands']) ?? proc.commands
          if (!this.replayingKept) proc.connectorServers = undefined
        }
        // Its Remote Control's connection, which is no turn's activity. A kept line replayed is an earlier connection's
        // news: the reattach's own initialize brings the child to the setting (attachLive).
        if (m['subtype'] === 'bridge_state') {
          if (!this.replayingKept) this.bridgeState(session, proc, m)
          return
        }
        // Each turn starts with system/init, whether Orbit's message began it or the CLI dequeued one.
        if (m['subtype'] === 'init') {
          this.opts.mcpProgress?.clear(runId)
          Object.assign(session, { busy: true, dropping: false, heldText: null, authFailed: false })
          proc.unstarted = Math.max(0, proc.unstarted - 1)
          if (Array.isArray(m['terminal_slash_commands'])) proc.terminalCommands = new Set(m['terminal_slash_commands'].filter((n): n is string => typeof n === 'string'))
          if (proc.gen !== null && !this.replayingKept && session.cfg.tools !== 'none') proc.connectorServers = m['mcp_servers']
          this.emit(runId, { type: 'turn.started' })
          // Judged against the speed the child launched at (proc.fast), not one Chad picked since (setFast).
          if (proc.fast) this.fastState(session, proc, m['fast_mode_state'])
        } else if (!session.dropping) {
          // Out of usage credits mid-session: the CLI retries each fast request at standard speed and says so here.
          if (proc.fast && m['subtype'] === 'notification' && m['key'] === FAST_OVERAGE_KEY && typeof m['text'] === 'string') {
            this.speedNotice(session, `${FAST_PAUSED} ${m['text']}`)
          }
          this.heartbeat(session)
        }
        return
      }
      case 'assistant': {
        if (session.dropping) return
        const msg = m as Extract<StreamMessage, { type: 'assistant' }>
        if (msg.error === 'authentication_failed') session.authFailed = true
        // A subagent's message is not the session's own step or answer: it only keeps the turn live, and the files it
        // writes are kept as files.written. A forked skill run as the prompt is the session's own work (Claude Code's
        // headless docs, "Follow subagent messages": its id starts with forked-command-).
        if (typeof msg.parent_tool_use_id === 'string' && !msg.parent_tool_use_id.startsWith(FORKED_PROMPT)) {
          for (const block of msg.message.content) {
            if (block.type !== 'tool_use' || !('name' in block)) continue
            const { paths } = writtenPaths(block.name, block.input)
            if (paths) this.emit(runId, { type: 'files.written', paths })
          }
          this.heartbeat(session)
          return
        }
        for (const block of msg.message.content) {
          if (block.type === 'text' && 'text' in block) {
            this.flushHeld(session)
            session.heldText = block.text
          } else if (block.type === 'tool_use' && 'name' in block) {
            this.flushHeld(session)
            if (this.replayingOlder !== runId && typeof block.name === 'string' && block.name.startsWith('mcp__')) {
              this.opts.mcpProgress?.start(runId, block.id, block.name)
            }
            this.emit(runId, { type: 'tool.started', name: block.name, summary: toolSummary(block.input), ...writtenPaths(block.name, block.input) })
          } else {
            // Summarized thinking (--thinking-display) shows as its headline while the turn runs; empty thinking only
            // keeps the turn live. Text held from before it is stored first, so the thought stays the newest.
            const headline = block.type === 'thinking' && 'thinking' in block ? latestHeadline(block.thinking) : null
            if (headline) {
              this.flushHeld(session)
              this.emit(runId, { type: 'thought', text: headline })
            } else this.heartbeat(session)
          }
        }
        return
      }
      case 'tool_progress': {
        // Ignore hook and subagent heartbeats. Only a recorded MCP tool use can own a status.
        const id = m['tool_use_id']
        const seconds = m['elapsed_time_seconds']
        if (!session.dropping && this.replayingOlder !== runId && typeof id === 'string' &&
            typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) {
          this.opts.mcpProgress?.update(runId, id, `${Math.floor(seconds)}s on tool`)
        }
        if (!session.dropping) this.heartbeat(session)
        return
      }
      case 'user': {
        const message = m.message
        if (!session.dropping && this.replayingOlder !== runId && isRecord(message) && Array.isArray(message.content)) {
          for (const block of message.content) {
            if (isRecord(block) && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
              this.opts.mcpProgress?.finish(runId, block.tool_use_id)
            }
          }
        }
        if (!session.dropping && 'session_id' in m) this.heartbeat(session)
        return
      }
      case 'control_request': {
        const { request_id: id, request } = m as Extract<StreamMessage, { type: 'control_request' }>
        if (request.subtype !== 'can_use_tool') {
          writeMessage(proc.child.stdin, controlError(id, `Orbit does not handle ${request.subtype}`))
          return
        }
        const req = request as CanUseToolRequest
        if (session.dropping) {
          this.respondNow(runId, proc, line, controlResponse(id, { behavior: 'deny', message: 'Interrupted in Orbit' }))
          return
        }
        if (readsSentFile(session, req)) {
          this.respondNow(runId, proc, line, controlResponse(id, { behavior: 'allow', updatedInput: req.input } satisfies PermissionResult))
          return
        }
        const generation = randomUUID()
        const grant = req.tool_name === QUESTION_TOOL ? undefined : projectGrant(req.permission_suggestions, homedir())
        this.occurrences.set(req, { generation, line, rules: grant?.rules })
        proc.requests.set(id, req)
        this.emit(runId, {
          type: 'request.opened',
          providerRequestId: id,
          kind: req.tool_name === QUESTION_TOOL ? 'question' : 'approval',
          // The card needs to know up front what "accept for session" would grant (null: nothing safe).
          prompt: { ...req, sessionScope: sessionScopeText(req), always: grant && { scope: grant.scope, generation } },
        })
        return
      }
      case 'control_cancel_request': {
        // Closed even when this child never opened it: a request cancelled while Orbit was away was opened by the
        // last Orbit, and its card would otherwise stay (the supervisor's close is a no-op for an id it does not have).
        const id = String(m['request_id'])
        proc.requests.delete(id)
        this.emit(runId, { type: 'request.closed', providerRequestId: id })
        return
      }
      case 'control_response': {
        const { response } = m as Extract<StreamMessage, { type: 'control_response' }>
        // An initialize's answer (the launch's, or one asked again after a reattach) lists the commands.
        if (typeof response.request_id !== 'string') return
        if (!response.request_id.startsWith('orbit-mcp_status-') && response.subtype === 'success' && isRecord(response.response)) {
          proc.commands = claudeCommands(response.response['commands']) ?? proc.commands
        }
        if (response.request_id === 'init') {
          if (response.subtype === 'error') this.fail(session, `claude failed to initialize: ${response.error ?? 'unknown error'}`)
          // A replayed answer is an earlier connection's: a child taken back is asked again (attachLive), a dead one is gone.
          else if (!this.replayingKept) this.initialized(session, proc, response.response)
          return
        }
        const control = proc.controls.get(response.request_id)
        if (!control) return
        proc.controls.delete(response.request_id)
        clearTimeout(control.timer)
        if (response.subtype === 'error') control.reject(new ControlRefused(response.error ?? 'claude control request failed'))
        else control.resolve(response.response)
        return
      }
      case 'result':
        this.opts.mcpProgress?.clear(runId)
        this.onResult(session, proc, m as Extract<StreamMessage, { type: 'result' }>)
        return
      default:
        if (!session.dropping && 'session_id' in m) this.heartbeat(session)
    }
  }

  private onResult(session: Session, proc: Proc, r: Extract<StreamMessage, { type: 'result' }>): void {
    const runId = session.cfg.runId
    // A CLI policy can deny a tool without sending Orbit an approval request.
    if (Array.isArray(r.permission_denials)) {
      for (const denial of r.permission_denials) {
        const operation = isRecord(denial) && trackerWrite(denial.tool_name, { input: denial.tool_input })
        if (operation) {
          this.opts.trackerRefused?.(runId, operation)
          break
        }
      }
    }
    const { dropping, heldText, authFailed } = session
    Object.assign(session, { busy: false, dropping: false, heldText: null, authFailed: false })
    // A turn billed at fast speed ends a temporary fallback: the next one is said again.
    if ((r as { usage?: { speed?: unknown } }).usage?.speed === 'fast') session.speedNotice = null
    // A child at a stale speed or effort is stopped soon after its turn ends (STALE_GRACE_MS, once no job runs), not at
    // the next idle check.
    if (launchStale(session, proc)) {
      this.clearIdle(session)
      this.armIdle(session, this.staleGraceMs)
    }
    // A request cannot outlive its turn.
    for (const id of proc.requests.keys()) this.emit(runId, { type: 'request.closed', providerRequestId: id })
    proc.requests.clear()
    if (dropping) return
    const text = typeof r.result === 'string' ? r.result : ''
    if (authFailed || (r.is_error && LOGIN_RE.test(text))) {
      this.fail(session, NOT_LOGGED_IN)
    } else if (r.is_error) {
      this.fail(session, text || r.errors?.join('\n') || `claude turn failed (${r.subtype})`)
    } else {
      const final = text || heldText
      if (final) this.emit(runId, { type: 'message', role: 'assistant', text: final, final: true })
      this.emit(runId, { type: 'turn.completed' })
    }
  }

  private flushHeld(session: Session): void {
    if (session.heldText === null) return
    this.emit(session.cfg.runId, { type: 'message', role: 'assistant', text: session.heldText, final: false })
    session.heldText = null
  }

  /**
   * A fast run's speed as each turn's init reports it (on, cooldown or off; a CLI that reports none says nothing).
   * Off is final: said once, and the CLI processes this session respawns (after idle) launch without fastMode.
   * Cooldown is said once per episode and fast mode stays on, since the CLI turns it back on by itself.
   */
  private fastState(session: Session, proc: Proc, state: unknown): void {
    if (state === 'cooldown') {
      this.speedNotice(session, FAST_COOLDOWN)
    } else if (state === 'off') {
      // The child runs standard now, as the session will: no relaunch follows. Refused only if Chad still asks fast.
      proc.fast = false
      if (!session.cfg.fast) return
      session.cfg = { ...session.cfg, fast: false }
      this.emit(session.cfg.runId, { type: 'speed.standard', message: FAST_DECLINED })
    }
  }

  /** A temporary standard-speed notice, said once until a turn runs fast again (onResult) or a different one comes. */
  private speedNotice(session: Session, message: string): void {
    if (session.speedNotice === message) return
    session.speedNotice = message
    this.emit(session.cfg.runId, { type: 'speed.standard', message, temporary: true })
  }

  private heartbeat(session: Session): void {
    this.hub.heartbeat(session.cfg.runId)
  }

  private emit(runId: string, e: NormalizedEvent): void {
    if (this.replayingOlder === runId) {
      if (e.type !== 'message' && e.type !== 'tool.started' && e.type !== 'files.written') return
      // files.written is never a turn's step, so it needs no historical mark.
      e = { ...e, replayed: true, ...(e.type === 'files.written' ? {} : { historical: true }) }
    }
    if (this.replayingKept) e = { ...withKeptTime(e, this.replayingKept.at), replayed: true }
    this.emitted++
    this.hub.emit(runId, e)
  }
}

function permissionResult(id: string, req: CanUseToolRequest, answer: RequestAnswer, rules?: AllowRule[]): PermissionResult {
  if (req.tool_name === QUESTION_TOOL) {
    if (answer.kind !== 'question') throw new Error(`Claude request ${id} needs answers, not a decision`)
    // AskUserQuestion reads answers keyed by question text, valued with the chosen option label.
    return { behavior: 'allow', updatedInput: { ...req.input, answers: answer.answers } }
  }
  if (answer.kind !== 'approval') throw new Error(`Claude request ${id} needs a decision, not answers`)
  if (answer.decision === 'acceptAlways') {
    if (!rules?.length) throw new Error('Claude did not offer a persistent rule')
    return { behavior: 'allow', updatedInput: req.input, updatedPermissions: rules }
  }
  if (!(APPROVAL_DECISIONS as readonly string[]).includes(answer.decision)) throw new Error(`Claude request ${id}: unknown decision ${String(answer.decision)}`)
  if (answer.decision === 'decline') return { behavior: 'deny', message: DECLINED }
  const rule = answer.decision === 'acceptForSession' ? sessionScopeFor(req.tool_name, req.input) : null
  // A session decision never applies suggestions that could change the whole permission mode.
  if (!rule) return { behavior: 'allow', updatedInput: req.input }
  return {
    behavior: 'allow',
    updatedInput: req.input,
    updatedPermissions: [{ type: 'addRules', rules: [rule], behavior: 'allow', destination: 'session' }],
  }
}

const FILE_PATH_KEYS: Record<string, string> = {
  Write: 'file_path',
  Edit: 'file_path',
  MultiEdit: 'file_path',
  NotebookEdit: 'notebook_path',
}
const READ_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS'])

/**
 * Whether a permission request is Claude reading, with Read, exactly a file this session was sent by path: allowed
 * without a card. Only that exact path: another file in the attachments folder (another session's) still asks.
 */
const readsSentFile = (session: Session, req: CanUseToolRequest): boolean =>
  req.tool_name === 'Read' && typeof req.input['file_path'] === 'string' && session.sentFiles.has(req.input['file_path'])
/** Rule contents are patterns: these would widen a path or command beyond what was approved. */
const PATH_PATTERN_CHARS = /[*?[\]{}!\\]/

/**
 * The narrowest session rule covering what this request asks for, or null when the tool has
 * no safe scope (accept for session is then a single accept). Formats verified live:
 * Bash(<exact command>), Edit(//<absolute path>) (also covers Write), WebFetch(domain:<host>).
 */
export function sessionScopeFor(toolName: string, input: Record<string, unknown> | undefined): PermissionRule | null {
  const str = (key: string) => (typeof input?.[key] === 'string' ? (input[key] as string) : '')
  if (toolName === 'Bash') {
    const command = str('command')
    // A '*' in Bash rule content is a wildcard, so such a command cannot be pinned exactly.
    if (!command.trim() || command.includes('*')) return null
    return { toolName: 'Bash', ruleContent: command }
  }
  const pathKey = FILE_PATH_KEYS[toolName]
  if (pathKey) {
    const path = str(pathKey)
    if (!path.startsWith('/') || PATH_PATTERN_CHARS.test(path)) return null
    // Edit rules cover every file-editing tool; a leading // marks an absolute path.
    return { toolName: 'Edit', ruleContent: `/${path}` }
  }
  if (toolName === 'WebFetch') {
    let host = ''
    try {
      const url = new URL(str('url'))
      if (url.protocol === 'https:' || url.protocol === 'http:') host = url.hostname
    } catch {
      return null
    }
    return host ? { toolName: 'WebFetch', ruleContent: `domain:${host}` } : null
  }
  if (READ_ONLY_TOOLS.has(toolName)) return { toolName }
  return null
}

/** The session rule as the card shows it, such as "Bash(npm test)" or "Read". Null when not offered. */
function sessionScopeText(req: CanUseToolRequest): string | null {
  if (req.tool_name === QUESTION_TOOL) return null
  const rule = sessionScopeFor(req.tool_name, req.input)
  if (!rule) return null
  return rule.ruleContent === undefined ? rule.toolName : `${rule.toolName}(${rule.ruleContent})`
}

/** The run log line for a tool call: its target, else its description. */
const toolSummary = (input: Record<string, unknown> | undefined): string => firstTargetString(input, TOOL_SUMMARY_KEYS) ?? ''

/** Claude tools that write a file, and the input key that names it. */
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

/** `{ paths }` for a file-writing tool call, so the run's changed files survive in the stored events. */
function writtenPaths(name: string, input: Record<string, unknown> | undefined): { paths?: string[] } {
  if (!WRITE_TOOLS.has(name)) return {}
  const path = firstTargetString(input, ['file_path', 'notebook_path'])
  return path ? { paths: [path] } : {}
}

/** The parent_tool_use_id prefix of a forked skill's messages when the skill was the prompt (no tool call started it). */
const FORKED_PROMPT = 'forked-command-'

const isCanUseTool = (m: StreamMessage): boolean =>
  m.type === 'control_request' && isRecord(m['request']) && m['request']['subtype'] === 'can_use_tool'

/** A control request's id, as the CLI wrote it. */
const requestIdOf = (m: StreamMessage): string => String((m as { request_id?: unknown }).request_id)

/** A run's injection folder brought up to date: the folder a child is launched with, and the set in it (each name and source, sorted). */
interface Injected {
  dir: string
  loaded: string
}

/** Where Claude Code says a command comes from, at the end of its description: ' (project)' and ' (user)' are dropped from it, the others kept. */
const SCOPE_LABEL = / \((project|user|dynamic workflow|claude\.ai sync)\)$/

/**
 * Where a command Claude reports comes from when not the CLI itself: its scope label, else a plugin's (`plugin:name`)
 * or an MCP server's prompt. A plugin-style name with no label stays scoped (never read as the CLI's own).
 */
function claudeScope(c: ReportedCommand): string | null {
  const label = SCOPE_LABEL.exec(c.description)?.[1]
  if (label) return label
  if (c.name.includes(':')) return 'plugin'
  return c.name.startsWith('mcp__') ? 'mcp' : null
}

/**
 * A command list as the CLI reports it (initialize, commands_changed), each command not the CLI's own scoped (claudeScope),
 * the ' (project)' and ' (user)' labels dropped. Null when it is not a list.
 */
const claudeCommands = (list: unknown): ReportedCommand[] | null =>
  reportedCommands(list)?.map((c) => {
    const scope = claudeScope(c)
    if (!scope) return c
    return { name: c.name, description: scope === 'project' || scope === 'user' ? c.description.replace(SCOPE_LABEL, '') : c.description, scope }
  }) ?? null

/** A new turn state of keeper `gen`, nothing handled. */
const freshState = (gen: string): KeptState => ({ gen, busy: false, heldText: null, dropping: false, speedNotice: null, handled: {} })

const sameTurn = (a: KeptTurn, b: KeptTurn | null): boolean =>
  b !== null && a.gen === b.gen && a.busy === b.busy && a.heldText === b.heldText && a.dropping === b.dropping && a.speedNotice === b.speedNotice

/** A stored state as KeptState; a missing or malformed one reads as a new turn state of no keeper, nothing handled. */
function readKeptState(state: unknown): KeptState {
  const s = isRecord(state) ? state : {}
  const text = (v: unknown) => (typeof v === 'string' ? v : null)
  return {
    gen: text(s['gen']) ?? '',
    busy: s['busy'] === true,
    heldText: text(s['heldText']),
    dropping: s['dropping'] === true,
    speedNotice: text(s['speedNotice']),
    handled: isRecord(s['handled']) ? Object.fromEntries(Object.entries(s['handled']).filter((e): e is [string, number] => Number.isInteger(e[1]))) : {},
  }
}

/**
 * An event of a buffered kept line with the time its keeper received that line (`at`, epoch ms), when it is a turn's
 * start (startedAt) or end (completedAt, unless it has its own): the provider's time for it, which the week's agent hours
 * count by. Unchanged with no time.
 */
function withKeptTime(e: NormalizedEvent, at: number | undefined): NormalizedEvent {
  if (at === undefined) return e
  const iso = new Date(at).toISOString()
  if (e.type === 'turn.started') return { ...e, startedAt: iso }
  if ((e.type === 'turn.completed' || e.type === 'run.failed') && e.completedAt === undefined) return { ...e, completedAt: iso }
  return e
}

/** The stand-in for a replayed keeper's child, which has exited: it says nothing, and what is written to it goes nowhere. */
function exitedChild(): ChildLike {
  const ended = () => {
    const stream = new PassThrough()
    stream.end()
    return stream
  }
  return Object.assign(new EventEmitter(), { stdin: ended(), stdout: ended(), stderr: ended(), kill: () => false })
}
