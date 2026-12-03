import { spawn as spawnChild } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { firstTargetString, TOOL_SUMMARY_KEYS } from '../../../shared/toolTarget'
import { errorMessage } from '../../../shared/errors'
import { APPROVAL_DECISIONS, type BackgroundJob } from '../../../shared/types'
import { collectStderr, EventHub, retryingLookup, STDERR_TAIL, withStderr } from '../common'
import type { ChildLike } from '../common'
import { base64Bytes, checkMessageFiles, type UserMessage } from '../../../shared/attachments'
import { loadAttachments } from '../../attachments'
import { RequestGoneError } from '../types'
import type { AdapterHold, NormalizedEvent, ProviderAdapter, ProviderHistory, RequestAnswer, RunConfig } from '../types'
import { pendingClaudeJobs, readClaudeHistory, SESSION_ID_RE } from './history'
import { assertClaudeBin, claudeChildEnv, resolveClaudeBin } from './binary'
import { claudeVersionReader, runClaudeVersion } from './version'
import { fastUnavailable, findModel } from '../../../shared/models'
import {
  controlError,
  controlRequest,
  controlResponse,
  readMessages,
  userMessage,
  writeMessage,
  type CanUseToolRequest,
  type PermissionResult,
  type PermissionRule,
  type StreamMessage,
} from './stream'

export interface ClaudeAdapterOptions {
  /** Defaults to ORBIT_CLAUDE_BIN, then the first `claude` on Orbit's PATH. */
  binPath?: string
  env?: NodeJS.ProcessEnv
  spawn?: (bin: string, args: string[], cwd: string) => ChildLike
  /** Orbit picks the Claude session id; tests pin it. */
  newSessionId?: () => string
  /** The installed Claude Code version; default: `claude --version`, read again when the install changes. */
  cliVersion?: () => Promise<string | null>
  /** How long to wait for the CLI to acknowledge a control request. */
  controlTimeoutMs?: number
  /** How long an idle child (no turn, no open request, no background job) lives without activity before it is stopped. */
  idleTimeoutMs?: number
  /** The quiet a child at a stale speed gets before it is stopped. Default: STALE_GRACE_MS. */
  staleGraceMs?: number
  /**
   * The background jobs (shells, agents) the session's record shows still running, by liveBackgroundJobs' rule; an
   * idle child is kept while there are any, since stopping it ends them. Default: read from the session's transcript.
   */
  pendingJobs?: (nativeRef: string) => Promise<BackgroundJob[]>
  /** How often a quiet child with jobs running (or a released one) is checked again. Default: JOBS_CHECK_MS. */
  jobsCheckMs?: number
}

/** A stopped child's pid stays Orbit's this long (ownPids), while its registry record may outlive it. */
export const RECENT_PID_MS = 2 * 60_000

/** While a quiet child's record shows background jobs running, it is checked again this often. */
export const JOBS_CHECK_MS = 60_000

export const NOT_LOGGED_IN = 'claude is not logged in. Run `claude` in a terminal and sign in.'
export const DECLINED = 'Declined in Orbit'
const LOGIN_RE = /not logged in|please run \/login/i
const QUESTION_TOOL = 'AskUserQuestion'
const CONTROL_TIMEOUT_MS = 10_000
const IDLE_TIMEOUT_MS = 10 * 60_000

/** What a run asked for fast mode hears when Claude Code runs it at standard speed. */
export const FAST_DECLINED =
  'Claude Code is running this session at standard speed: fast mode is not available on this account (check usage credits, and that your organization allows fast mode).'
/** What a fast run on a model this Claude Code is too old for hears: it runs at standard speed until the CLI updates. */
export const fastNeedsCli = (needs: string, has: string): string =>
  `Claude Code is running this session at standard speed: fast mode on this model needs Claude Code ${needs} or later, and this Mac has ${has}.`
/** Said once when a speed change cannot relaunch the child yet: it applies after the turn and background jobs end. */
export const SPEED_WAITS =
  'Claude Code keeps its current speed until this turn and any background jobs end; the speed you picked applies to the message after that.'
/** The child runs at another speed than its session asks (setFast since it launched): it is stopped once that is safe. */
const speedStale = (session: Session, proc: Proc): boolean => proc.fast !== (session.cfg.fast === true)
/** The quiet a child at a stale speed gets after a turn before it is stopped: a message queued in that turn starts within it. */
export const STALE_GRACE_MS = 3_000
/** How long a relaunch waits for the old child to exit before resuming the session anyway. */
const RELAUNCH_EXIT_MS = 3_000
/** Leads a temporary standard-speed notice; fast mode stays on for the run and comes back once the cause clears. */
export const FAST_PAUSED = 'Claude Code is at standard speed for now:'
export const FAST_COOLDOWN = `${FAST_PAUSED} fast mode hit its rate limit and turns back on by itself after a cooldown.`
/** The key of the notification Claude Code sends each turn a fast request is retried at standard speed for want of usage credits. */
const FAST_OVERAGE_KEY = 'fast-mode-overage-rejected'

export function buildClaudeArgs(
  cfg: RunConfig,
  opts: { resume: boolean },
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (!cfg.nativeRef) throw new Error('buildClaudeArgs needs a session id in cfg.nativeRef')
  const fork = !opts.resume && cfg.forkFrom !== undefined
  if (fork && (!SESSION_ID_RE.test(cfg.forkFrom!) || cfg.forkFrom === cfg.nativeRef)) {
    throw new Error(`Cannot fork Claude session ${JSON.stringify(cfg.forkFrom)} into ${cfg.nativeRef}`)
  }
  const toolless = cfg.tools === 'none'
  const mode = toolless
    ? 'manual'
    : env['ORBIT_FORCE_PROMPTS'] === '1'
      ? 'default'
      : cfg.permissionProfile === 'full'
        ? 'bypassPermissions'
        : 'auto'
  return [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    cfg.model,
    '--permission-prompts',
    'host',
    '--permission-prompt-tool',
    'stdio',
    '--permission-mode',
    mode,
    ...(cfg.effort ? ['--effort', cfg.effort] : []),
    // Always explicit, so a fastMode saved by /fast in a terminal session never makes an Orbit run fast (and costly).
    // Per launch: --settings fast mode applies to this session only and is not saved (code.claude.com/docs/en/fast-mode).
    '--settings',
    JSON.stringify({ fastMode: cfg.fast === true }),
    // No tools: an empty string disables the built-ins (`claude --help`: --tools ""); safe mode drops hooks, MCP
    // servers, plugins and CLAUDE.md (not --bare, which drops OAuth); strict config loads no MCP server file.
    ...(toolless ? ['--tools', '', '--safe-mode', '--strict-mcp-config'] : []),
    // A fork resumes the original into a new session under the id Orbit picked; once started, it resumes as itself.
    ...(opts.resume ? ['--resume', cfg.nativeRef] : fork ? ['--resume', cfg.forkFrom!, '--fork-session', '--session-id', cfg.nativeRef] : ['--session-id', cfg.nativeRef]),
  ]
}

interface Control {
  resolve: () => void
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
  /** The fastMode it launched with: a child at another speed than its session asks is stopped once safe (speedStale). */
  fast: boolean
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
}

/** Drives `claude -p` in stream-json mode: one long-lived child per live run. */
export class ClaudeAdapter implements ProviderAdapter {
  readonly provider = 'claude' as const
  private sessions = new Map<string, Session>()
  /** When each run's last child ended or was stopped (epoch ms), until a new child starts for it. */
  private released = new Map<string, number>()
  /** Per run, until its last stopped child exited (at most RELAUNCH_EXIT_MS): a new child for the run waits for it. */
  private exiting = new Map<string, Promise<void>>()
  /** Pids of children that ended lately, by when (epoch ms): still Orbit's while they finish exiting (ownPids). */
  private recentPids = new Map<number, number>()
  private hub = new EventHub()
  private env: NodeJS.ProcessEnv
  /** The claude binary: opts.binPath, else looked up once (resolveClaudeBin) and again after a failed lookup. */
  private bin = retryingLookup(() => (this.opts.binPath ? Promise.resolve(this.opts.binPath) : resolveClaudeBin(this.env)))
  private controlSeq = 0

  constructor(private opts: ClaudeAdapterOptions = {}) {
    this.env = opts.env ?? process.env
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
   * version it needs, so the run is recorded standard whichever path started it (the picker greys it, but a
   * comparison, an adopt or a resume does not pass the picker).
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

  onEvent(cb: (runId: string, e: NormalizedEvent) => void): () => void {
    return this.hub.onEvent(cb)
  }

  async start(cfg: RunConfig, firstMessage: UserMessage): Promise<{ nativeRef: string }> {
    const bin = await this.bin.get()
    const fastGap = await this.fastNeeds(cfg)
    // Read before anything spawns: an image that cannot be read refuses the start.
    const message = await this.wireMessage(firstMessage)
    // One child per run: a second start would orphan the first child, so it is refused.
    if (this.sessions.has(cfg.runId)) throw new Error(`Claude run ${cfg.runId} already has a session; use send or resume`)
    const nativeRef = (this.opts.newSessionId ?? randomUUID)()
    const session = this.newSession({ ...this.fastSlowed(cfg, fastGap), nativeRef })
    this.spawnProc(session, false, bin)
    this.sessions.set(cfg.runId, session)
    this.emit(cfg.runId, { type: 'run.started', nativeRef })
    this.write(session, message)
    return { nativeRef }
  }

  /** Written immediately, even mid-turn: the CLI folds it into the running turn or queues it. */
  async send(runId: string, message: UserMessage): Promise<void> {
    const session = this.sessions.get(runId)
    if (!session) throw new Error(`No live Claude session for run ${runId}`)
    // Read before writing: an image that cannot be read refuses the send.
    const line = await this.wireMessage(message)
    if (this.sessions.get(runId) !== session) throw new Error(`No live Claude session for run ${runId}`)
    if (!session.proc) await this.respawn(session)
    if (this.sessions.get(runId) !== session) throw new Error(`No live Claude session for run ${runId}`)
    this.write(session, line)
  }

  async resume(cfg: RunConfig & { nativeRef: string }): Promise<void> {
    if (this.sessions.get(cfg.runId)?.proc) return // idempotent: the live process stands
    const existing = this.sessions.get(cfg.runId)
    if (existing) return this.respawn(existing)
    await this.exiting.get(cfg.runId)
    const bin = await this.bin.get()
    const fastGap = await this.fastNeeds(cfg)
    // Synchronous from here: a concurrent resume that got here first stands.
    const raced = this.sessions.get(cfg.runId)
    if (raced) return raced.proc ? undefined : this.respawn(raced)
    const session = this.newSession(this.fastSlowed(cfg, fastGap))
    this.spawnProc(session, true, bin)
    this.sessions.set(cfg.runId, session)
  }

  /**
   * A new child for a session whose child is gone (stopped for idle or for a speed change, or exited): it waits for
   * the old child to exit (so two never write the transcript at once), gates its speed like a launch (fastNeeds), and
   * resumes the session. Concurrent callers share the one spawn: whoever finds a child after the awaits uses it.
   */
  private async respawn(session: Session): Promise<void> {
    await this.exiting.get(session.cfg.runId)
    const bin = await this.bin.get()
    let asked = session.cfg
    let fastGap = await this.fastNeeds(asked)
    // The speed changed while that was read (setFast): gate the one it asks for now.
    if (session.cfg.fast !== asked.fast) fastGap = await this.fastNeeds((asked = session.cfg))
    if (session.proc || this.sessions.get(session.cfg.runId) !== session) return
    session.cfg = this.fastSlowed(session.cfg, session.cfg.fast === asked.fast ? fastGap : null)
    this.spawnProc(session, true, bin)
  }

  async interrupt(runId: string): Promise<void> {
    const session = this.sessions.get(runId)
    const proc = session?.proc
    if (!session || !proc || !session.busy) return
    session.busy = false
    session.dropping = true
    session.heldText = null
    proc.requests.clear()
    // Best effort once written: the local turn is already abandoned and the supervisor must
    // still mark the run interrupted, so a missing or failed ack is logged, not thrown.
    try {
      await this.control(proc, { subtype: 'interrupt' })
    } catch (err) {
      console.warn(`[orbit] claude interrupt for run ${runId} not acknowledged: ${(err as Error).message}`)
    }
  }

  async answer(runId: string, providerRequestId: string, answer: RequestAnswer): Promise<void> {
    const proc = this.sessions.get(runId)?.proc
    if (proc?.answered.has(providerRequestId)) return // a repeat answer is a no-op: the CLI got exactly one
    const req = proc?.requests.get(providerRequestId)
    if (!proc || !req) throw new RequestGoneError(`No open Claude request ${providerRequestId} for run ${runId}`)
    const result = permissionResult(providerRequestId, req, answer)
    proc.requests.delete(providerRequestId)
    proc.answered.add(providerRequestId)
    writeMessage(proc.child.stdin, controlResponse(providerRequestId, result))
    this.emit(runId, { type: 'request.closed', providerRequestId })
  }

  /** Whether a child of Orbit's holds the run's session now, and when the last one ended (epoch ms; null: none ended). */
  hold(runId: string): AdapterHold {
    return { live: !!this.sessions.get(runId)?.proc, goneAt: this.released.get(runId) ?? null }
  }

  /**
   * Every child's pid that may still show in the CLI session registry: the live ones, and those that ended within
   * RECENT_PID_MS (a stopped child's record outlives it for a moment). A registry holder with one of them is Orbit's.
   */
  ownPids(now = Date.now()): Set<number> {
    for (const [pid, at] of this.recentPids) if (now - at > RECENT_PID_MS) this.recentPids.delete(pid)
    const live = [...this.sessions.values()].flatMap((s) => (s.proc?.child.pid ? [s.proc.child.pid] : []))
    return new Set([...live, ...this.recentPids.keys()])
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
   * Chad changed the run's speed. fastMode is a launch setting in `-p`, so a child at the other speed is stopped as soon
   * as stopping it ends nothing (the idle path's rules: no turn, no open request, no background job, see speedStale),
   * and the next send resumes the session in a new child at the new speed. Until then a send goes to the old child,
   * which the run log says once. With no session, a no-op: the next launch reads the run's speed.
   */
  setFast(runId: string, fast: boolean): void {
    const session = this.sessions.get(runId)
    if (!session || session.cfg.fast === fast) return
    session.cfg = { ...session.cfg, fast }
    const proc = session.proc
    if (!proc || !speedStale(session, proc)) {
      // Back to the speed the child runs at: a wait said for the change is over.
      if (session.speedNotice === SPEED_WAITS) session.speedNotice = null
      return
    }
    if (session.busy || session.dropping || proc.requests.size > 0 || session.jobsPending) this.speedNotice(session, SPEED_WAITS)
    // Checked now, then again as the turn ends and as jobs finish (armIdle skips the quiet wait for a stale child).
    this.clearIdle(session)
    this.armIdle(session, 0)
  }

  /** Closes the run's child. The session lives on in the CLI's transcript for resume. */
  async stop(runId: string): Promise<void> {
    this.close(runId)
  }

  /** Closes every child on app quit. Runs are not failed: their sessions resume later. */
  dispose(): void {
    for (const runId of [...this.sessions.keys()]) this.close(runId)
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
    this.clearIdle(session)
    const proc = session.proc
    if (!proc) return
    // A new child for the run waits for this one to exit, even across a closed session (stop, then resume).
    this.exiting.set(
      session.cfg.runId,
      new Promise<void>((resolve) => {
        proc.child.on('close', () => resolve())
        setTimeout(resolve, RELAUNCH_EXIT_MS).unref?.()
      }),
    )
    session.proc = null
    this.noteReleased(session, proc)
    proc.stopped = true
    this.rejectControls(proc, new Error('claude stopped'))
    proc.child.stdin.end()
    proc.child.kill()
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
      // A child at a stale speed waits only STALE_GRACE_MS of quiet: enough for a message queued in its last turn to
      // start the next one (which makes it busy) before it is stopped.
      const wait = speedStale(session, proc) ? this.staleGraceMs : idleMs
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
   * A quiet child is stopped only once its record shows no background job still running (stopping it would end them):
   * while one runs it is checked again every JOBS_CHECK_MS (at most the idle timeout), and the idle clock starts once
   * the last one ended or went stale (liveBackgroundJobs). A record that cannot be read is logged and the child is
   * stopped, as before: with no reading there is no job to wait for, and a record that stays unreadable must not keep
   * a process alive for good.
   */
  private async stopUnlessJobs(session: Session, proc: Proc, idleMs: number): Promise<void> {
    let jobs: BackgroundJob[] = []
    try {
      jobs = await this.pendingJobs(session.cfg.nativeRef)
    } catch (err) {
      console.warn(`[orbit] reading background jobs of run ${session.cfg.runId} failed; stopping its idle claude: ${errorMessage(err)}`)
    }
    // Something moved while the record was read (a send, a turn, a stop): that path owns the child now.
    if (session.proc !== proc || this.sessions.get(session.cfg.runId) !== session || session.idleTimer) return
    if (session.busy || proc.requests.size > 0) return this.armIdle(session, this.recheckMs(session, idleMs))
    const now = Date.now()
    session.jobsPending = jobs.length > 0
    if (session.jobsPending) {
      if (speedStale(session, proc)) this.speedNotice(session, SPEED_WAITS)
      session.jobsSeenAt = now
      return this.armIdle(session, Math.min(this.recheckMs(session, idleMs), this.opts.jobsCheckMs ?? JOBS_CHECK_MS))
    }
    const quiet = now - Math.max(session.lastActivity, session.jobsSeenAt)
    const wait = speedStale(session, proc) ? this.staleGraceMs : idleMs
    if (!session.releasing && quiet < wait) return this.armIdle(session, wait - quiet)
    // A wait for a speed change ends here: a later one is said again.
    if (session.speedNotice === SPEED_WAITS) session.speedNotice = null
    this.stopProc(session)
  }

  /** Declines every request the child has open, once each, as Orbit declines a tool call. */
  private declineOpen(session: Session, proc: Proc): void {
    for (const id of [...proc.requests.keys()]) {
      proc.requests.delete(id)
      proc.answered.add(id)
      writeMessage(proc.child.stdin, controlResponse(id, { behavior: 'deny', message: DECLINED }))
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

  /** A child of the session ended or was stopped: when, and its pid as Orbit's for a moment longer. */
  private noteReleased(session: Session, proc: Proc): void {
    const now = Date.now()
    this.released.set(session.cfg.runId, now)
    if (proc.child.pid) this.recentPids.set(proc.child.pid, now)
  }

  private clearIdle(session: Session): void {
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.idleTimer = null
  }

  private newSession(cfg: RunConfig & { nativeRef: string }): Session {
    return { cfg, proc: null, busy: false, dropping: false, heldText: null, authFailed: false, speedNotice: null, lastActivity: 0, jobsSeenAt: 0, jobsPending: false, releasing: false, idleTimer: null }
  }

  private spawnProc(session: Session, resume: boolean, bin: string): void {
    const args = buildClaudeArgs(session.cfg, { resume }, this.env)
    const child = this.opts.spawn
      ? this.opts.spawn(bin, args, session.cfg.folder)
      : defaultSpawn(bin, args, session.cfg.folder, this.env)
    const proc: Proc = {
      child,
      gone: false,
      stopped: false,
      requests: new Map(),
      answered: new Set(),
      controls: new Map(),
      stderrTail: collectStderr(child.stderr),
      fast: session.cfg.fast === true,
    }
    Object.assign(session, { proc, busy: false, dropping: false, heldText: null, authFailed: false, jobsSeenAt: 0, jobsPending: false, releasing: false })
    this.released.delete(session.cfg.runId)

    // Writes after the child died surface through 'close', not as unhandled stream errors.
    child.stdin.on('error', () => {})
    child.on('error', (err) => this.onProcGone(session, proc, `claude at ${bin} failed: ${err.message}`))
    // 'close' (not 'exit') fires after stderr drained, so the tail holds the crash output.
    child.on('close', (code, signal) =>
      this.onProcGone(session, proc, `claude exited (${signal ? `signal ${signal}` : `code ${code}`})`),
    )
    readMessages(child.stdout, (m) => this.onMessage(session, proc, m))
    writeMessage(child.stdin, controlRequest('init', { subtype: 'initialize' }))
    this.touchIdle(session)
  }

  /**
   * A message as the CLI's stream takes it: its saved files read back inline (none read when it has none), held to a
   * message's limits (checkMessageFiles) once more as they go: past them, the transcript line the CLI writes would be too
   * long for the thread to read. Every send path comes here, whatever checked the message before.
   */
  private async wireMessage(message: UserMessage): Promise<ReturnType<typeof userMessage>> {
    if (message.images.length === 0) return userMessage(message.text)
    const files = await loadAttachments(message.images)
    checkMessageFiles(files.map((f) => base64Bytes(f.data)))
    return userMessage(message.text, files)
  }

  private write(session: Session, msg: unknown): void {
    session.busy = true
    this.touchIdle(session)
    writeMessage(session.proc!.child.stdin, msg)
  }

  private control(proc: Proc, request: { subtype: string }): Promise<void> {
    const id = `orbit-${request.subtype}-${++this.controlSeq}`
    const timeoutMs = this.opts.controlTimeoutMs ?? CONTROL_TIMEOUT_MS
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        proc.controls.delete(id)
        reject(new Error(`claude did not acknowledge ${request.subtype} within ${timeoutMs}ms`))
      }, timeoutMs)
      proc.controls.set(id, { resolve, reject, timer })
      writeMessage(proc.child.stdin, controlRequest(id, request))
    })
  }

  private rejectControls(proc: Proc, err: Error): void {
    for (const c of proc.controls.values()) {
      clearTimeout(c.timer)
      c.reject(err)
    }
    proc.controls.clear()
  }

  /** A busy run fails with the stderr tail; an idle run resumes in a new child on the next send. */
  private onProcGone(session: Session, proc: Proc, reason: string): void {
    if (proc.gone) return
    proc.gone = true
    if (!proc.stopped) this.noteReleased(session, proc)
    const tail = proc.stderrTail.slice(-STDERR_TAIL)
    const message = withStderr(reason, tail)
    this.rejectControls(proc, new Error(message))
    if (proc.stopped || session.proc !== proc) return
    session.proc = null
    this.clearIdle(session)
    if (!session.busy) return
    this.sessions.delete(session.cfg.runId)
    this.hub.forget(session.cfg.runId)
    this.fail(session, LOGIN_RE.test(tail.join('\n')) ? NOT_LOGGED_IN : message)
  }

  private fail(session: Session, message: string): void {
    session.busy = false
    session.heldText = null
    this.emit(session.cfg.runId, { type: 'run.failed', message })
  }

  private onMessage(session: Session, proc: Proc, m: StreamMessage): void {
    if (session.proc !== proc) return
    this.touchIdle(session)
    const runId = session.cfg.runId
    switch (m.type) {
      case 'system': {
        // Each turn starts with system/init, whether Orbit's message began it or the CLI dequeued one.
        if (m['subtype'] === 'init') {
          Object.assign(session, { busy: true, dropping: false, heldText: null, authFailed: false })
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
        for (const block of msg.message.content) {
          if (block.type === 'text' && 'text' in block) {
            this.flushHeld(session)
            session.heldText = block.text
          } else if (block.type === 'tool_use' && 'name' in block) {
            this.flushHeld(session)
            this.emit(runId, { type: 'tool.started', name: block.name, summary: toolSummary(block.input), ...writtenPaths(block.name, block.input) })
          } else {
            this.heartbeat(session)
          }
        }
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
          writeMessage(proc.child.stdin, controlResponse(id, { behavior: 'deny', message: 'Interrupted in Orbit' }))
          return
        }
        proc.requests.set(id, req)
        this.emit(runId, {
          type: 'request.opened',
          providerRequestId: id,
          kind: req.tool_name === QUESTION_TOOL ? 'question' : 'approval',
          // The card needs to know up front what "accept for session" would grant (null: nothing safe).
          prompt: { ...req, sessionScope: sessionScopeText(req) },
        })
        return
      }
      case 'control_cancel_request': {
        const id = String(m['request_id'])
        if (proc.requests.delete(id)) this.emit(runId, { type: 'request.closed', providerRequestId: id })
        return
      }
      case 'control_response': {
        const { response } = m as Extract<StreamMessage, { type: 'control_response' }>
        if (response.request_id === 'init' && response.subtype === 'error') {
          this.fail(session, `claude failed to initialize: ${response.error ?? 'unknown error'}`)
          return
        }
        const control = proc.controls.get(response.request_id)
        if (!control) return
        proc.controls.delete(response.request_id)
        clearTimeout(control.timer)
        if (response.subtype === 'error') control.reject(new Error(response.error ?? 'claude control request failed'))
        else control.resolve()
        return
      }
      case 'result':
        this.onResult(session, proc, m as Extract<StreamMessage, { type: 'result' }>)
        return
      default:
        if (!session.dropping && 'session_id' in m) this.heartbeat(session)
    }
  }

  private onResult(session: Session, proc: Proc, r: Extract<StreamMessage, { type: 'result' }>): void {
    const runId = session.cfg.runId
    const { dropping, heldText, authFailed } = session
    Object.assign(session, { busy: false, dropping: false, heldText: null, authFailed: false })
    // A turn billed at fast speed ends a temporary fallback: the next one is said again.
    if ((r as { usage?: { speed?: unknown } }).usage?.speed === 'fast') session.speedNotice = null
    // A child at a stale speed is stopped soon after its turn ends (STALE_GRACE_MS, once no job runs), not at the next
    // idle check.
    if (speedStale(session, proc)) {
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
    this.hub.emit(runId, e)
  }
}

function permissionResult(id: string, req: CanUseToolRequest, answer: RequestAnswer): PermissionResult {
  if (req.tool_name === QUESTION_TOOL) {
    if (answer.kind !== 'question') throw new Error(`Claude request ${id} needs answers, not a decision`)
    // AskUserQuestion reads answers keyed by question text, valued with the chosen option label.
    return { behavior: 'allow', updatedInput: { ...req.input, answers: answer.answers } }
  }
  if (answer.kind !== 'approval') throw new Error(`Claude request ${id} needs a decision, not answers`)
  if (!(APPROVAL_DECISIONS as readonly string[]).includes(answer.decision)) throw new Error(`Claude request ${id}: unknown decision ${String(answer.decision)}`)
  if (answer.decision === 'decline') return { behavior: 'deny', message: DECLINED }
  const rule = answer.decision === 'acceptForSession' ? sessionScopeFor(req.tool_name, req.input) : null
  // The CLI's own permission_suggestions can change the whole mode (setMode acceptEdits), so they
  // are never forwarded. A tool with no safe scope gets a single accept; the UI says so up front.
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

function defaultSpawn(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildLike {
  assertClaudeBin(bin)
  return spawnChild(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: claudeChildEnv(env) })
}
