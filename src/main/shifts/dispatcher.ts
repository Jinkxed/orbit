/**
 * The shift dispatcher: one per data root, beside the supervisor. It turns a confirmed shift into a fenced worker run,
 * checks the worker's result when its turn ends, and settles each item from recorded facts. Every transition is a
 * compare-and-set on the item's phase (store/shifts.ts moveItem), so a stop, an answer, a takeover and a turn end that
 * race act once. A provider turn end only wakes it to look at the evidence; nothing here trusts what the worker says.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import {
  ACTIVE_PHASES,
  answerProblem,
  canReview,
  ENDED_PHASES,
  SETTLED_PHASES,
  shiftDraftProblem,
  SHIFT_NOTE_CHARS,
  type ShiftBrief,
  type ShiftDraft,
  type ShiftReadiness,
  type ShiftView,
} from '../../shared/shifts'
import { isActive } from '../../shared/status'
import { oneLine } from '../../shared/text'
import type { Run } from '../../shared/types'
import { mayTouchInBackground } from '../backgroundAccess'
import { git } from '../git/cli'
import { gitDataMayBeTouched } from '../git/progress'
import { orbitHome, realOrResolved, sessionToolsSocketPath } from '../paths'
import { claudeConfigDir } from '../providers/claude/configDir'
import { scratchParent, workerWrites } from '../providers/codex/contained'
import { codexHome } from '../providers/codex/lockdown'
import type { ContainedExecution } from '../providers/types'
import { sessionToolsRelayPath } from '../sessionTools/launch'
import { serialByKey } from '../serial'
import type { RunSupervisor } from '../supervisor'
import { groupBy } from '../store/db'
import { getRun, isShiftRun } from '../store/runs'
import {
  addVerification,
  answerDecision,
  answeredSinceHold,
  bindAttemptRun,
  cancelShift,
  countRepair,
  createAttempt,
  createShift,
  endItemAttempts,
  finishShift,
  getDecision,
  getItem,
  getShift,
  getShiftRecord,
  itemByRun,
  itemsOfShift,
  latestAttemptOfRun,
  moveItem,
  openAttemptOfRun,
  openDecisionCount,
  openItems,
  releaseWorkspace,
  setItemRun,
  setItemWorkspace,
  setReview,
  type ShiftItemRecord,
  type ShiftRecord,
  unfinishedStops,
} from '../store/shifts'
import { ASK_TOOL, SUBMIT_TOOL } from './tools'
import { endLeftovers } from './sweep'
import { verifyResult } from './verify'
import { allocateWorkspace, evidenceDir, filteredPaths, type SourceHead, sourceHead, uncommittedPaths, workspaceRoot } from './workspace'

/** Workers at once: one in the pilot. */
const WORKER_SLOTS = 1
/** Repairs after a failed check before the item hands back its evidence. */
const REPAIRS = 1
/** How long the reporting relay waits for Orbit's answer (under Codex's 30 s per call: contained.ts). */
const REPORT_WAIT_S = 25
/** How Codex starts a worker's reporting relay (ContainedExecution.report). */
const relayLaunch = (runId: string) => ({ command: '/usr/bin/perl', args: [sessionToolsRelayPath(), sessionToolsSocketPath(), runId, String(REPORT_WAIT_S)] })
/** A launch's command line as `ps` shows it: the program and its arguments, space-joined. */
const commandLine = ({ command, args }: { command: string; args: string[] }): string => [command, ...args].join(' ')
/** The longest a timer is armed for (setTimeout's limit); a later due time is armed again when it fires. */
const MAX_TIMER_MS = 2 ** 31 - 1
/** How much of a failed check's log goes back to the worker for its repair. */
const REPAIR_LOG_CHARS = 4000
/** Why a folder cannot hold a shift's workspace (the sheet puts "Needs setup" before it). */
const NOT_A_REPOSITORY = 'The folder must be in a Git repository with at least one commit'
/** Why not: the commit the workspace is made from has no such folder (an untracked or ignored one). */
const NOT_IN_HEAD = 'The folder is not in the last commit, so the workspace would not have it: commit it first'
/** Why a confirmed item cannot start: its folder is not in the commit confirmed with it (the repository changed since). */
const GONE_FROM_BASE = 'The repository no longer has the folder at the commit confirmed with the shift'
/** Why not: the worker's fence lets it write /tmp (contained.ts), so a checkout there would be its to change. */
const IN_TMP = 'The project is in /tmp, where a shift worker can write: move it out of /tmp first'
/** Why not: Orbit stages a worker's result with every filter off (workspace.ts workspaceGitEnv), which would change these. */
const FILTERED = "Git passes some of the project's files through a filter (Git LFS, say), which a shift cannot check yet"
/** Why a due item waits: reading its folder now could set off a macOS privacy prompt with no one there to answer it. */
const WAITING_FOR_ACCESS = 'Waiting for macOS to let Orbit into its folder: open a session there once while you are here'
/** Why no worker starts or resumes and no check runs: there is no folder to make their scratch folders in (scratchParent). */
export const TEMP_UNUSABLE = "Orbit's temporary folder is missing, or in /tmp where a shift worker can write: check TMPDIR"
/** Why a worker does not resume: write is granted only on a scratch folder in the temp folder Orbit has now. */
export const SCRATCH_ELSEWHERE = "Its scratch folder is not in Orbit's temporary folder now, so Orbit cannot fence it again: start a new shift for it"

/** The path of a scratch folder named `name`, a worker's or a check's, in scratchParent; throws TEMP_UNUSABLE when none. */
function scratchPath(name: string): string {
  const parent = scratchParent()
  if (!parent) throw new Error(TEMP_UNUSABLE)
  return join(parent, name)
}

/**
 * Credential and personal-data stores in the home folder a shift worker can never read: what it reads goes to its model
 * provider in its context. Only stores no build or test reads, so denying them breaks no project's check.
 */
const DENIED_IN_HOME = [
  // Keys, tokens and sign-ins.
  '.ssh', '.gnupg', 'Library/Keychains', '.netrc', '.git-credentials', '.config/git/credentials', '.config/gh', '.config/hub',
  '.npmrc', '.pypirc', '.gem/credentials', '.cargo/credentials', '.cargo/credentials.toml', '.docker', '.kube',
  '.aws', '.azure', '.config/gcloud', '.oci', '.config/doctl', '.fly', '.boto', '.s3cfg', '.vault-token',
  '.terraform.d/credentials.tfrc.json', '.config/op', '.pgpass', '.my.cnf', '.config/github-copilot', '.orbit-signing',
  // The agent CLIs' own homes: sign-ins and other sessions.
  '.codex', '.claude', '.gemini',
  // Shell and REPL histories, where pasted tokens end up.
  '.zsh_history', '.zsh_sessions', '.bash_history', '.bash_sessions', '.node_repl_history', '.python_history', '.psql_history',
  // Mail, messages and browser profiles (cookies, saved sign-ins).
  'Library/Mail', 'Library/Messages', 'Library/Cookies', 'Library/Safari', 'Library/Application Support/Google/Chrome',
  'Library/Application Support/Firefox', 'Library/Application Support/BraveSoftware', 'Library/Application Support/Arc',
  'Library/Application Support/Microsoft Edge',
]

/**
 * What a shift worker can never read, beside everything its profile already keeps from it: the stores above, the agent
 * CLIs' homes where their environment moves them ($CODEX_HOME, $CLAUDE_CONFIG_DIR; agy's has no such variable) and
 * Orbit's data root (its database, sockets, other workspaces). The worker's own workspace, inside the data root, stays
 * writable: the more specific path wins. Everything else stays readable (feasibility.md, "Reads are fenced by a deny
 * list").
 */
export function deniedPaths(home = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set([...DENIED_IN_HOME.map((p) => join(home, p)), codexHome(env), claudeConfigDir(env), orbitHome()])]
}

/** What sourceCheck found: why the folder cannot hold a workspace (null when it can), and the real paths git reads for it. */
interface SourceCheck {
  reason: string | null
  /** The repository's root and common git folder, real paths: what a confirm, at the engineer's word, records access to. */
  reads: string[]
}

/**
 * Whether `folder` can hold a shift's workspace made from `source` (its repository root and the commit read for it);
 * read only. The project must be out of /tmp, repository and git folder alike, real paths compared: the worker may write
 * there. The folder must be in that commit, or the workspace made from it has no folder for the worker to start in. And
 * no file of that commit may pass through a filter the repository's config names (filteredPaths).
 */
async function sourceCheck(folder: string, source: SourceHead): Promise<SourceCheck> {
  const root = await realOrResolved(source.root)
  if (workerWrites(root)) return { reason: IN_TMP, reads: [root] }
  const [out, filtered] = await Promise.all([
    // `<commit>:./` names the tree at the folder's own place in that commit, read from the folder: no path is joined.
    // No time limit: a start waits on the process, not a clock.
    git(folder, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--verify', `${source.head}:./`], { timeout: 0 }).catch(() => null),
    filteredPaths(source.root, source.head),
  ])
  if (out === null) return { reason: NOT_IN_HEAD, reads: [root] }
  // The tree id is the last line; the git folder is everything before it, a newline in its name included.
  const common = await realOrResolved(out.slice(0, out.lastIndexOf('\n')))
  const reads = [...new Set([root, common])]
  if (workerWrites(common)) return { reason: IN_TMP, reads }
  return { reason: filtered.length > 0 ? `${FILTERED}: ${filtered[0]}` : null, reads }
}

export interface DispatcherDeps {
  db: DatabaseSync
  runs: Pick<RunSupervisor, 'startRun' | 'continueRun' | 'interrupt'>
  /** A shift changed: the windows read the shifts (and the board, for card links) again. */
  changed(): void
  codexBin(): string
  /** What a worker and its check can never read (deniedPaths by default). */
  denied?(): string[]
  /** Orbit's check of a result (verifyResult by default). */
  verify?: typeof verifyResult
  /** Ends what a worker left running (endLeftovers by default). */
  endLeftovers?: typeof endLeftovers
  /** Holds the Mac awake while called; the returned function lets go. */
  holdAwake?(): () => void
  /**
   * The engineer's own action read `path` (a confirm): records its guarded folder's grant once Orbit's check opens it
   * (checkGuardedRoot), so the shift's start in the background may touch it without anyone opening a session there.
   */
  folderReached?(path: string): void
  now?(): number
  log?(message: string): void
}

/** An open item, with its shift (store/shifts.ts openItems). */
type OpenItem = ReturnType<typeof openItems>[number]

/**
 * Whether an item lets its shift finish now: settled, and not a decision its answer would still resume (one held
 * while the window is open goes back to running on an answer, so its shift must stay open to be kept awake, cut off
 * at the window and reconciled).
 */
const finishable = (item: OpenItem, now: number): boolean => SETTLED_PHASES.has(item.phase) && !(item.phase === 'needs_decision' && now < item.shift.stopStartingAt)

/** The worker's first message: the confirmed brief, the bounds it works in, and how it reports. */
export function briefMessage(shift: Pick<ShiftRecord, 'title' | 'brief'>, item: Pick<ShiftItemRecord, 'outcome'>, folder: string, branch: string): string {
  const { brief } = shift
  const lines = [`You are working a shift: ${shift.title}. The engineer is away; work on your own within this brief.`, '', 'Outcome', item.outcome]
  if (brief.context.trim()) lines.push('', 'Context', brief.context.trim())
  if (brief.reserved.length) {
    lines.push('', `Decisions reserved for the engineer (ask each with ${ASK_TOOL}; never choose one yourself):`, ...brief.reserved.map((r) => `- ${r}`))
  }
  lines.push(
    '',
    brief.check.trim()
      ? `When your turn ends, Orbit runs this check on your files exactly as they are: ${brief.check.trim()}`
      : 'No check was confirmed: your result goes back to the engineer unverified.',
  )
  if (brief.pinned.length) lines.push(`Do not change these paths: ${brief.pinned.join(', ')}. A result that changes one is not verified.`)
  lines.push(
    '',
    `You work in an isolated copy of the project at ${folder} (branch ${branch}); nothing you do reaches the engineer's ` +
      'checkout, and Orbit commits your verified result there for review. Make reversible implementation choices within ' +
      "this brief, follow the project's conventions, test your work, and keep moving on what you can. You have no network " +
      `and cannot start other sessions. When the result is complete, call ${SUBMIT_TOOL} with a summary and end your turn.`,
  )
  return lines.join('\n')
}

/** The draft rules the sheet shows (shiftDraftProblem), refused with its words, and what needs the Mac to check. */
function checkDraft(d: ShiftDraft, now: number): void {
  const problem = shiftDraftProblem(d, now)
  if (problem) throw new Error(problem)
  if (!isAbsolute(d.folder)) throw new Error(`The folder must be an absolute path: ${d.folder}`)
}

export class ShiftDispatcher {
  private readonly db: DatabaseSync
  private readonly now: () => number
  private readonly log: (m: string) => void
  private readonly denied: () => string[]
  /** Each item's work after a turn, one at a time, in order. */
  private readonly perItem = serialByKey<string>()
  /** The check running per item, so a stop or takeover ends it. */
  private readonly checks = new Map<string, AbortController>()
  /** Shifts whose Stop is under way in this launch: a reconcile meanwhile leaves them to it, not to its own recovery. */
  private readonly stopping = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private awake: (() => void) | null = null
  private closed = false

  constructor(private readonly deps: DispatcherDeps) {
    this.db = deps.db
    this.now = deps.now ?? Date.now
    this.log = deps.log ?? ((m) => console.error(m))
    this.denied = deps.denied ?? (() => deniedPaths())
  }

  /** Whether `folder` can hold an isolated workspace now, and what it would leave out (read only: nothing is made). */
  async readiness(folder: string): Promise<ShiftReadiness> {
    const head = isAbsolute(folder) ? await sourceHead(folder) : null
    if (!head) return { reason: NOT_A_REPOSITORY, uncommitted: [] }
    // The status walk and the commit's check are independent starts: the sheet waits on both.
    const [uncommitted, { reason }] = await Promise.all([uncommittedPaths(head.root), sourceCheck(folder, head)])
    return { reason, uncommitted }
  }

  /**
   * Saves a confirmed shift (one item) and starts what is due. The source thread is only read: its own composer and
   * settings are left alone, and it keeps working.
   */
  async confirm(draft: ShiftDraft): Promise<ShiftView> {
    const now = this.now()
    checkDraft(draft, now)
    // Only whether the folder can hold a workspace: what it leaves out is the sheet's to show, not a reason to refuse.
    const head = await sourceHead(draft.folder)
    if (!head) throw new Error(`Needs setup: ${NOT_A_REPOSITORY}`)
    const { reason, reads } = await sourceCheck(draft.folder, head)
    if (reason) throw new Error(`Needs setup: ${reason}`)
    // Read here, at the engineer's word: a guarded folder macOS let in is recorded, and the start waits on none of them.
    for (const path of new Set([draft.folder, ...reads])) this.deps.folderReached?.(path)
    const source = draft.sourceRunId ? getRun(this.db, draft.sourceRunId) : null
    if (draft.sourceRunId && !source) throw new Error('The thread it was handed off from is gone')
    const brief: ShiftBrief = {
      outcome: draft.brief.outcome.trim(),
      context: draft.brief.context.trim(),
      reserved: draft.brief.reserved.map((r) => oneLine(r, SHIFT_NOTE_CHARS)),
      check: draft.brief.check.trim(),
      pinned: draft.brief.pinned.map((p) => normalize(p.trim())),
    }
    const { shiftId } = createShift(
      this.db,
      {
        title: draft.title.trim(),
        preset: draft.preset,
        timezone: draft.timezone,
        startsAt: draft.startsAt,
        stopStartingAt: draft.stopStartingAt,
        keepAwake: draft.keepAwake,
        sourceRef: source?.nativeRef ? `${source.provider}:${source.nativeRef}` : null,
        sourceRunId: source?.id ?? null,
        brief,
        // Its workspace is made from the commit confirmed here, not whatever the folder holds when it starts.
        items: [{ outcome: brief.outcome, sourceFolder: draft.folder, model: draft.model, effort: draft.effort, baseCommit: head.head }],
      },
      now,
    )
    // The new shift is a change the tick reports, whether or not anything of it is due yet.
    void this.tick(true)
    return getShift(this.db, shiftId, this.now())!
  }

  /**
   * The contained route of a worker run (SupervisorOptions.contained), for its start and every resume: its newest
   * attempt's scratch folder and reporting capability. Orbit's own resumes of a taken-over or stopped worker keep its
   * fence (its reports are refused once its attempt ended); the agent terminal's Codex is not counted on to (feasibility.md,
   * "A terminal or live voice on a worker takes it over"). Null when the run has no attempt: then it is not started or
   * resumed at all. Throws, saying why, when there is no temp folder to keep its scratch folder in, or its scratch folder
   * is elsewhere (in /tmp, or a temp folder Orbit no longer has), where it could be a link or a folder a worker put. Its
   * scratch folder is never swapped for a new one: a thread Codex still has loaded keeps the fence it was started with.
   */
  contained(run: Run): ContainedExecution | null {
    const attempt = latestAttemptOfRun(this.db, run.id)
    if (!attempt) return null
    const parent = scratchParent()
    if (!parent) throw new Error(TEMP_UNUSABLE)
    if (dirname(attempt.scratch) !== parent) throw new Error(SCRATCH_ELSEWHERE)
    mkdirSync(attempt.scratch, { recursive: true, mode: 0o700 })
    return { scratch: attempt.scratch, denied: this.denied(), report: { ...relayLaunch(run.id), env: { ORBIT_SHIFT_CAP: attempt.capability } } }
  }

  /** Whether a run is a shift worker's (it never gets Orbit's session tools). Asked of every relayed MCP message. */
  isWorker = (runId: string): boolean => isShiftRun(this.db, runId)

  /** A run's turn ended (RunHooks.onTurnEnded): a worker's item looks at the evidence. */
  turnEnded(run: Run): void {
    if (run.execution !== 'shift' || this.closed) return
    const item = itemByRun(this.db, run.id)
    if (!item || item.phase !== 'running') return
    void this.perItem(item.id, () => this.afterTurn(item.id, run.id)).catch((err: unknown) => this.log(`[orbit] shift item ${item.id}: ${errorMessage(err)}`))
  }

  /**
   * Stop shift: the cancellation is written first, then pending starts cancel and owned work is stopped, a worker held
   * on a decision too (no answer resumes it now). An item stopped mid-work is handed back with nothing to review, so its
   * attempt ends and its workspace is no longer held for one.
   */
  async stop(shiftId: string): Promise<void> {
    if (!cancelShift(this.db, shiftId, this.now())) return
    await this.stopItems(shiftId)
  }

  /**
   * The rest of a stop once its cancellation is written: each item stopped and its worker released, the shift finished.
   * Run again by reconcile for a stop a quit cut off, where an item it had already marked stopped may still have its
   * worker at work (a Codex turn outlives Orbit) or its processes left: that worker is released again. Only a stop's own
   * items are: a stopped worker of a finished shift the engineer replied to is theirs, and left running.
   */
  private async stopItems(shiftId: string): Promise<void> {
    this.stopping.add(shiftId)
    try {
      for (const item of itemsOfShift(this.db, shiftId)) {
        if (moveItem(this.db, item.id, ['queued'], 'stopped', 'Stopped before it started', this.now())) continue
        if (item.phase === 'stopped' || moveItem(this.db, item.id, ['running', 'checking', 'needs_decision'], 'stopped', 'Stopped by the engineer', this.now())) {
          await this.release(item)
          releaseWorkspace(this.db, item.id, this.now())
        }
      }
      finishShift(this.db, shiftId, this.now())
    } finally {
      this.stopping.delete(shiftId)
    }
    this.settled()
  }

  /**
   * The engineer takes the worker over (Take over, a manual message to it, its agent terminal or live voice): Orbit stops
   * dispatching it, its reports are refused, and a live turn is stopped so the engineer drives it from here. Orbit's own
   * resumes of it keep the fence; its workspace is the engineer's now, no longer held for a review.
   */
  async takeOver(itemId: string): Promise<boolean> {
    const item = getItem(this.db, itemId)
    if (!item) return false
    const live = item.phase === 'running' || item.phase === 'checking'
    // Broader than canTakeOver (what the windows offer): a manual message to a worker always takes it over, reviewed or not.
    if (!moveItem(this.db, itemId, ['queued', 'running', 'checking', 'needs_decision', 'check_failed', 'partial', 'interrupted', 'ready'], 'taken_over', 'Taken over by the engineer', this.now())) return false
    if (live) await this.release(item)
    else endItemAttempts(this.db, itemId, this.now())
    releaseWorkspace(this.db, itemId, this.now())
    this.settled()
    return true
  }

  /**
   * Before a message reaches a worker run (SupervisorOptions.beforeContinue): a thread reply, a Board reply or another
   * session's send_to_session is the engineer taking it over, so its item is taken over first and Orbit dispatches it no
   * further. The dispatcher's own messages never come here (send marks them byOrbit).
   */
  beforeContinue = async (run: Run): Promise<void> => {
    if (run.execution !== 'shift') return
    const item = itemByRun(this.db, run.id)
    if (item && !ENDED_PHASES.has(item.phase)) await this.takeOver(item.id)
  }

  /** Sends the dispatcher's own message to a worker (an answer, a repair): byOrbit, so it takes nothing over. */
  private send(runId: string, text: string): Promise<void> {
    return this.deps.runs.continueRun(runId, { text, images: [] }, { byOrbit: true })
  }

  /**
   * Records the engineer's answer to a reserved decision (once), only while its item waits on it (answerProblem): a
   * worker still finishing the turn it asked in is answered once that turn ends, or the answer would reach a turn that
   * already went on to be checked. With nothing else outstanding, the worker resumes with its answers while the window is
   * open and a worker slot is free; with none free it waits, answered (itemLabel's "Answered"), and the tick resumes it
   * before it starts queued work. After the window nothing resumes it, so the item is handed back (partial) for review or
   * take over.
   */
  async answer(decisionId: string, answer: string): Promise<void> {
    const text = answer.trim()
    if (!text || text.length > SHIFT_NOTE_CHARS) throw new Error(`An answer is a line or two (at most ${SHIFT_NOTE_CHARS} characters)`)
    const decision = getDecision(this.db, decisionId)
    if (!decision) throw new Error('That decision is gone')
    if (decision.answer !== null) throw new Error('That decision already has an answer')
    const item = getItem(this.db, decision.itemId)!
    const problem = answerProblem(item.phase)
    if (problem) throw new Error(problem)
    if (!answerDecision(this.db, decisionId, text, this.now())) throw new Error('That decision already has an answer')
    if (openDecisionCount(this.db, item.id) > 0) {
      this.deps.changed()
      return
    }
    const shift = getShiftRecord(this.db, item.shiftId)!
    if (shift.cancelledAt !== null || this.now() >= shift.stopStartingAt) {
      // In the same step as the last answer, so no item is held answered once nothing can resume it.
      if (moveItem(this.db, item.id, ['needs_decision'], 'partial', 'Answered after the shift stopped starting work: take over to continue', this.now())) {
        endItemAttempts(this.db, item.id, this.now())
      }
      this.settled()
      return
    }
    // The tick resumes it into a free slot (or leaves it answered, waiting for one), and says it changed either way.
    await this.tick(true)
  }

  /**
   * Resumes a worker held on decisions it has every answer to, with each question it asked and its answer. True when it
   * moved the item (false when something else moved it first). A resume that is refused hands the item back interrupted.
   * Callers hold the item's turn (perItem): its worker reads idle until the answer lands, and a reconcile meanwhile would
   * take that for a finished turn and check the result the answer was meant to change.
   */
  private async resume(itemId: string): Promise<boolean> {
    const item = getItem(this.db, itemId)
    if (!item?.runId) return false
    const { runId } = item
    // Read while it is still held: the move below ends the hold the answers are counted from.
    const answers = answeredSinceHold(this.db, itemId)
    if (!moveItem(this.db, itemId, ['needs_decision'], 'running', 'Resuming with your answer', this.now())) return false
    this.syncAwake()
    this.deps.changed()
    const text =
      answers.length === 1
        ? `The engineer answered your question "${answers[0]!.question}": ${answers[0]!.answer}`
        : `The engineer answered your questions:\n${answers.map((a) => `- "${a.question}": ${a.answer}`).join('\n')}`
    try {
      await this.send(runId, `${text}\n\nContinue the shift.`)
    } catch (err) {
      if (moveItem(this.db, itemId, ['running'], 'interrupted', `Could not resume: ${errorMessage(err)}`, this.now())) {
        endItemAttempts(this.db, itemId, this.now())
        this.settled()
      }
    }
    return true
  }

  /** The engineer's review of a handed-back result; accepting it releases its workspace, the work being theirs now. */
  review(itemId: string, review: 'accepted' | 'rework'): void {
    const item = getItem(this.db, itemId)
    // Only what the Shifts page offers a review for (canReview): a result handed back and not reviewed yet.
    if (!item || !canReview(item)) throw new Error('Only a handed-back item awaiting review is reviewed')
    setReview(this.db, itemId, review, this.now())
    if (review === 'accepted') releaseWorkspace(this.db, itemId, this.now())
    this.deps.changed()
  }

  /**
   * Brings every open item up to date with what happened while Orbit was closed, asleep or locked (launch, resume,
   * unlock): a check cut off is run again, a worker whose turn ended meanwhile is checked, the elapsed cutoff is
   * applied; then whatever is due starts. Runs after the supervisor's own launch check.
   */
  async reconcile(): Promise<void> {
    let moved = false
    // A stop a quit cut off (its cancellation written, its shift never finished): finished now, every worker it holds
    // released again (stopItems). One still under way in this launch (a wake mid-stop) is left to finish itself.
    for (const shiftId of unfinishedStops(this.db)) {
      if (this.stopping.has(shiftId)) continue
      await this.stopItems(shiftId)
      moved = true
    }
    // A check run again below is work under way: a keep-awake shift holds the Mac awake for it, not only from the tick.
    this.syncAwake()
    for (const item of openItems(this.db)) {
      // A check still running in this launch (a wake from sleep) goes on; only one a quit cut off is run again.
      if (this.checks.has(item.id)) continue
      if (item.phase === 'checking' && moveItem(this.db, item.id, ['checking'], 'running', 'Checking again after a restart', this.now())) moved = true
      if (item.phase !== 'running' && item.phase !== 'checking') continue
      const run = item.runId ? getRun(this.db, item.runId) : null
      if (!run) {
        // Read again behind a start under way in this launch (a wake from sleep): its worker has no run until the start
        // writes one, and is not one that never started.
        const never = await this.perItem(item.id, async () => {
          const current = getItem(this.db, item.id)
          if (!current || (current.runId !== null && getRun(this.db, current.runId))) return false
          if (!moveItem(this.db, item.id, ['running'], 'interrupted', 'Its worker never started', this.now())) return false
          // By the item: a quit before its run was written left its attempt bound to no run.
          endItemAttempts(this.db, item.id, this.now())
          return true
        })
        if (never) moved = true
      } else if (run.status !== 'starting' && run.status !== 'running') {
        // One item that cannot be brought up to date is logged, and the rest still are.
        await this.perItem(item.id, () => this.afterTurn(item.id, run.id)).catch((err: unknown) => this.log(`[orbit] shift item ${item.id}: ${errorMessage(err)}`))
      }
    }
    await this.tick(moved)
  }

  /**
   * Starts what is due, applies elapsed cutoffs, finishes shifts with nothing left, and arms the next timer. The windows
   * hear of it only when something moved: here, or just before (`moved`, from a caller that changed a shift itself).
   */
  async tick(moved = false): Promise<void> {
    if (this.closed) return
    let items = openItems(this.db)
    let active = items.filter((i) => ACTIVE_PHASES.has(i.phase)).length
    let stale = false
    /** Held on decisions it has every answer to. */
    const answered = (item: OpenItem) => item.phase === 'needs_decision' && openDecisionCount(this.db, item.id) === 0
    // A worker held on decisions it has every answer to resumes first, into the first free slot: it is work under way.
    for (const item of items) {
      if (active >= WORKER_SLOTS) break
      if (this.now() >= item.shift.stopStartingAt || !answered(item)) continue
      active++
      // Read again after: the resume moved the item, and anything else may have moved while it ran.
      stale = true
      if (await this.perItem(item.id, () => this.resume(item.id))) moved = true
    }
    for (const item of items) {
      if (active >= WORKER_SLOTS) break
      const now = this.now()
      if (item.phase !== 'queued' || now < item.shift.startsAt || now >= item.shift.stopStartingAt) continue
      // A start reads the folder and everything git reads for it as it is now (its .git read afresh: the repository and
      // git folder, the tree status walks, borrowed object stores): one macOS guards and Orbit may not open on its own yet
      // waits, saying so, rather than set off a privacy prompt with no one there to answer it. Each tick looks again.
      if (!mayTouchInBackground(item.sourceFolder) || !(await gitDataMayBeTouched(item.sourceFolder, undefined))) {
        if (item.phaseDetail !== WAITING_FOR_ACCESS && moveItem(this.db, item.id, ['queued'], 'queued', WAITING_FOR_ACCESS, now)) moved = stale = true
        continue
      }
      active++
      stale = true
      if (await this.perItem(item.id, () => this.dispatch(item.id))) moved = true
    }
    if (stale) items = openItems(this.db)
    // Read after every start and resume above: one that went on past its cutoff is caught here, not left unattended.
    const at = this.now()
    stale = false
    for (const item of items) {
      if (at < item.shift.stopStartingAt) continue
      // One that waited for access keeps why it never started.
      if (moveItem(this.db, item.id, ['queued'], 'interrupted', item.phaseDetail ?? 'The window closed before it started', at)) {
        moved = stale = true
      } else if (
        answered(item) &&
        moveItem(this.db, item.id, ['needs_decision'], 'partial', 'Answered, but no worker was free before the shift stopped starting work: take over to continue', at)
      ) {
        endItemAttempts(this.db, item.id, at)
        moved = stale = true
      } else if (item.phase === 'running' && item.runId) {
        // A worker still at it past the cutoff is asked to stop; its turn end then settles it.
        void this.deps.runs.interrupt(item.runId).catch(() => {})
      }
    }
    if (stale) items = openItems(this.db)
    // openItems holds every item of each open shift, so a shift's group is all of it.
    for (const [shiftId, shiftItems] of groupBy(items, (i) => i.shiftId)) {
      if (shiftItems.every((i) => finishable(i, at)) && finishShift(this.db, shiftId, at)) moved = true
    }
    // A shift finished here has every item settled: it holds nothing awake and arms nothing, read before or not.
    this.syncAwake(items)
    this.arm(items, at)
    if (moved) this.deps.changed()
  }

  /** Settles once the work queued for an item so far (its start, a turn's check) is done, for tests. */
  drain(itemId: string): Promise<void> {
    return this.perItem(itemId, async () => {})
  }

  /** Quit: no timer, nothing new starts; workers and their turns go on under Codex's app-server for the next launch. */
  close(): void {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    for (const check of this.checks.values()) check.abort(new Error('Orbit is quitting'))
    this.awake?.()
    this.awake = null
  }

  /**
   * Starts an item's worker: workspace, attempt, then a fresh fenced Codex run linked under the source thread. Only a
   * queued item starts, and queued is an item's first phase, so nothing of a workspace or an attempt exists for it yet.
   * True when it moved the item (the tick that called it reports it), false when the item was not queued.
   */
  private async dispatch(itemId: string): Promise<boolean> {
    const item = getItem(this.db, itemId)
    if (!item || !moveItem(this.db, itemId, ['queued'], 'running', 'Starting', this.now())) return false
    const shift = getShiftRecord(this.db, item.shiftId)!
    this.syncAwake()
    // Shown at once: making the workspace and starting the worker are process starts, slow on this Mac.
    this.deps.changed()
    try {
      const base = item.baseCommit
      if (!base) throw new Error('It has no confirmed commit to start from')
      const source = await sourceHead(item.sourceFolder)
      if (!source) throw new Error('The folder is no longer in a Git repository with a commit')
      // Checked again: the repository may have moved into /tmp, or lost the folder or the commit, since the confirm.
      const { reason } = await sourceCheck(item.sourceFolder, { root: source.root, head: base })
      if (reason) throw new Error(reason === NOT_IN_HEAD ? GONE_FROM_BASE : reason)
      // Before anything is made: a temp folder a worker writes refuses the start.
      const scratch = scratchPath(`orbit-shift-${randomBytes(6).toString('hex')}`)
      // The commit confirmed with the brief, not the folder's HEAD now: the engineer may have moved on since.
      const ws = await allocateWorkspace(item.sourceFolder, source, item.id, base)
      setItemWorkspace(this.db, item.id, { workspace: ws.folder, branch: ws.branch, baseCommit: base }, this.now())
      // Stopped or taken over while the workspace was made: no worker starts.
      if (getItem(this.db, itemId)?.phase !== 'running') return true
      const capability = randomBytes(32).toString('base64url')
      const id = createAttempt(this.db, { itemId: item.id, briefRevision: shift.briefRevision, capability, scratch }, this.now())
      await this.deps.runs.startRun('codex', { text: briefMessage(shift, item, ws.folder, ws.branch), images: [] }, {
        execution: 'shift',
        folder: ws.folder,
        model: item.model ?? undefined,
        effort: item.effort,
        ...(shift.sourceRef ? { parentRef: shift.sourceRef } : {}),
        onCreated: (run) => {
          bindAttemptRun(this.db, id, run.id)
          setItemRun(this.db, item.id, run.id, this.now())
        },
      })
      // A stop or takeover that landed while the worker started found no run to stop (release needs one), so the worker
      // would work on unattended: it is released now that it exists, its attempt ended, its turn stopped and swept.
      const after = getItem(this.db, itemId)!
      if (after.phase !== 'running') await this.release(after)
    } catch (err) {
      endItemAttempts(this.db, itemId, this.now())
      moveItem(this.db, itemId, ['running'], 'interrupted', `Could not start its worker: ${errorMessage(err)}`, this.now())
      // The tick that called this reports the failure; another starts what the freed slot allows.
      void this.tick()
    }
    return true
  }

  /** After a worker's turn: a decision holds the item; a completed turn is checked (one repair); anything else interrupts. */
  private async afterTurn(itemId: string, runId: string): Promise<void> {
    const item = getItem(this.db, itemId)
    const run = getRun(this.db, runId)
    if (!item || !run || item.phase !== 'running' || item.runId !== runId) return
    // A turn under way is not over: a repair or an answer resumed the worker after whatever queued this read it idle.
    if (isActive(run.status)) return
    const shift = getShiftRecord(this.db, item.shiftId)!
    if (openDecisionCount(this.db, item.id) > 0) {
      if (moveItem(this.db, item.id, ['running'], 'needs_decision', null, this.now())) this.settled()
      return
    }
    if (run.status !== 'idle') {
      // Interrupted once nothing of the worker's runs on: a turn cut off by a lost process leaves its commands running.
      await this.sweep(item.id, runId)
      if (moveItem(this.db, item.id, ['running'], 'interrupted', run.error ?? 'Its turn ended before it finished', this.now())) {
        endItemAttempts(this.db, item.id, this.now())
        this.settled()
      }
      return
    }
    // Dispatch opens the attempt before the worker starts, and only a settlement ends it: a running item always has one.
    const attempt = openAttemptOfRun(this.db, runId)
    if (!attempt) throw new Error(`its run ${runId} is running with no open attempt`)
    if (!moveItem(this.db, item.id, ['running'], 'checking', null, this.now())) return
    // Known before anything is awaited: a stop, a takeover or a quit from here on ends the check, and a reconcile
    // meanwhile sees a check under way, not one a quit cut off.
    const check = new AbortController()
    this.checks.set(item.id, check)
    let startedAt: number
    let scratch: string | null = null
    let verified
    try {
      this.deps.changed()
      // Nothing of the worker's runs while Orbit checks its result.
      await this.sweep(item.id, runId)
      // Stopped, taken over or quitting while the sweep ran: their phase is set and told already, and nothing is checked.
      if (check.signal.aborted || this.closed || getItem(this.db, item.id)?.phase !== 'checking') return
      // A TMPDIR of the check's own, never the worker's scratch folder: what the worker left there (a tool's cache) is
      // an input the result tree does not bind. Made fresh, so a temp folder macOS cleared holds the check up nowhere.
      scratch = await mkdtemp(scratchPath('orbit-shift-check-'))
      startedAt = this.now()
      verified = await (this.deps.verify ?? verifyResult)({
        bin: this.deps.codexBin(),
        root: workspaceRoot(item.id),
        folder: item.workspace!,
        branch: item.branch!,
        baseCommit: item.baseCommit!,
        fence: { scratch, denied: this.denied() },
        check: shift.brief.check,
        pinned: shift.brief.pinned,
        logPath: join(evidenceDir(), `${item.id}-${startedAt}.log`),
        message: `Shift: ${shift.title}\n\nVerified by Orbit: ${shift.brief.check || 'no check'}`,
        signal: check.signal,
      })
    } catch (err) {
      // Stopped or taken over meanwhile (their phase is set and told already), or the result could not be read.
      if (!check.signal.aborted && moveItem(this.db, item.id, ['checking'], 'partial', `The result could not be checked: ${errorMessage(err)}`, this.now())) {
        endItemAttempts(this.db, item.id, this.now())
        this.settled()
      }
      return
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true }).catch((err: unknown) => this.log(`[orbit] shift item ${item.id}: could not remove its check's scratch folder: ${errorMessage(err)}`))
      // Registered until here, with nothing awaited between this and the settlement below: a reconcile meanwhile sees a
      // check under way, never one a quit cut off, which it would run again.
      if (this.checks.get(item.id) === check) this.checks.delete(item.id)
    }
    addVerification(this.db, {
      itemId: item.id,
      attemptId: attempt.id,
      command: shift.brief.check,
      cwd: item.workspace!,
      baseCommit: item.baseCommit,
      startedAt,
      endedAt: this.now(),
      ...verified,
    })
    // A settlement from this check keeps no detail of its own: the verification row says what the check found (a pass
    // that changed nothing, why it could not run, why it failed) and the windows show it from there.
    if (verified.result === 'passed') {
      moveItem(this.db, item.id, ['checking'], verified.snapshotCommit ? 'ready' : 'partial', null, this.now())
    } else if (verified.result === 'unavailable') {
      moveItem(this.db, item.id, ['checking'], 'partial', null, this.now())
    } else if (item.repairs < REPAIRS && shift.cancelledAt === null && this.now() < shift.stopStartingAt) {
      if (moveItem(this.db, item.id, ['checking'], 'running', 'Repairing after the check failed', this.now())) {
        countRepair(this.db, item.id, this.now())
        this.deps.changed()
        await this.repair(item, runId, shift, verified)
        return
      }
    } else {
      moveItem(this.db, item.id, ['checking'], 'check_failed', null, this.now())
    }
    if (getItem(this.db, item.id)?.phase !== 'running') endItemAttempts(this.db, item.id, this.now())
    this.settled()
  }

  /** Sends the worker its failed check, once, while its item still repairs. */
  private async repair(item: ShiftItemRecord, runId: string, shift: ShiftRecord, v: { result: string; detail: string | null; logPath: string | null }): Promise<void> {
    const log = v.logPath ? (await readFile(v.logPath, 'utf8').catch(() => '')).slice(-REPAIR_LOG_CHARS) : ''
    // Stopped or taken over while the log was read: that settled the item (and ended its one attempt), and no repair
    // goes to its worker.
    if (getItem(this.db, item.id)?.phase !== 'running') return
    const why = v.result === 'failed' ? `The check failed: ${shift.brief.check}` : (v.detail ?? 'The result could not be verified')
    const text = `${why}\n\n${log ? `Its output (the end):\n${log}\n\n` : ''}Fix the result within the brief (pinned paths stay unchanged), then call ${SUBMIT_TOOL} and end your turn. Orbit checks it once more.`
    try {
      await this.send(runId, text)
    } catch (err) {
      // The verification row says why the check failed; this says why no repair followed.
      if (moveItem(this.db, item.id, ['running'], 'check_failed', `The repair could not be sent: ${errorMessage(err)}`, this.now())) {
        endItemAttempts(this.db, item.id, this.now())
        this.settled()
      }
    }
  }

  /**
   * Ends an item's live work: its check, its attempt (reports refused from now), then its turn. The worker is stopped
   * even when its run reads idle: a repair or an answer on its way to it is still idle until it lands, and only the
   * gate a Stop closes keeps it from landing (RunSupervisor.interrupt).
   */
  private async release(item: ShiftItemRecord): Promise<void> {
    this.checks.get(item.id)?.abort(new Error('Stopped'))
    endItemAttempts(this.db, item.id, this.now())
    if (!item.runId) return
    if (getRun(this.db, item.runId)) {
      await this.deps.runs.interrupt(item.runId).catch((err: unknown) => this.log(`[orbit] could not stop shift worker ${item.runId}: ${errorMessage(err)}`))
    }
    await this.sweep(item.id, item.runId)
  }

  /** Ends what the worker left running in its workspace (sweep.ts). A failure is logged: the check's binding still holds. */
  private async sweep(itemId: string, runId: string | null): Promise<void> {
    const scratch = runId ? (latestAttemptOfRun(this.db, runId)?.scratch ?? null) : null
    try {
      // The reporting relay runs in the folder too, but belongs to Codex's own process group: spared by its exact command
      // line, so it is not reported as left, and a command that only names the relay is not spared.
      const relay = runId ? [commandLine(relayLaunch(runId))] : []
      const { ended, left } = await (this.deps.endLeftovers ?? endLeftovers)(workspaceRoot(itemId), scratch, relay)
      const shown = (commands: string[]) => commands.map((c) => c.slice(0, 160)).join(' | ')
      if (ended.length) this.log(`[orbit] shift item ${itemId}: ended ${ended.length} process group(s) its worker left running: ${shown(ended)}`)
      if (left.length) this.log(`[orbit] shift item ${itemId}: left ${left.length} process(es) it did not end: ${shown(left)}`)
    } catch (err) {
      this.log(`[orbit] shift item ${itemId}: could not end what its worker left running: ${errorMessage(err)}`)
    }
  }

  /** An item moved (settled, stopped, taken over): the tick reports it, and the awake hold, finished shifts and next start follow. */
  private settled(): void {
    void this.tick(true)
  }

  /** Holds the Mac awake while an item of a keep-awake shift is active, and lets go once none is. */
  private syncAwake(items: readonly OpenItem[] = openItems(this.db)): void {
    const want = !this.closed && items.some((i) => i.shift.keepAwake && ACTIVE_PHASES.has(i.phase))
    if (want && !this.awake && this.deps.holdAwake) this.awake = this.deps.holdAwake()
    else if (!want && this.awake) {
      this.awake()
      this.awake = null
    }
  }

  /**
   * One timer, for the soonest start or cutoff ahead: the cutoff of work under way, and of a decision held in its
   * window (the shift finishes then: finishable).
   */
  private arm(items: readonly OpenItem[], now: number): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    let next = Infinity
    for (const item of items) {
      if (item.phase === 'queued' && item.shift.startsAt > now) next = Math.min(next, item.shift.startsAt)
      if (item.shift.stopStartingAt > now && !finishable(item, now)) next = Math.min(next, item.shift.stopStartingAt)
    }
    if (next === Infinity) return
    this.timer = setTimeout(() => void this.tick(), Math.min(Math.max(0, next - now), MAX_TIMER_MS))
    this.timer.unref?.()
  }
}

