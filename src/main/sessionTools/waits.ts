/**
 * How a session waits on a side session's turn (TOOL-376: start_side_session and send_to_session with `wait`, and
 * wait_for_session): on the run, never on a clock of Orbit's. A wait ends when the side session's turn ends (it
 * finished, failed or was stopped), when it needs the user (an approval or a question card: blocking the caller then
 * would hold a Working card on work no agent can move), or when the caller's own turn ends (Stop, a failure), whose
 * relay no longer reads the answer. It is checked again whenever the supervisor says a run changed, and once at the
 * start, so a turn that ended before the wait began ends it at once. The one clock is the caller's CLI's: a call may
 * take only so long there (launch.ts CALL_LIMIT_S), so a wait that reaches it answers that the side session is still
 * working, rather than be cut off with nothing.
 */
import type { DatabaseSync } from 'node:sqlite'
import { runTurnLive } from '../../shared/runs'
import { isActive, runWaitingReason } from '../../shared/status'
import type { NeedsYouReason, Run } from '../../shared/types'
import { deliverySince, finalAnswerSince, getRun, lastEventSeq, lastMessageSeq, openPendingKinds } from '../store/runs'

/** What the user answers on a card mid-turn: an approval or a question (one asked in text is a turn that ended). */
export type CardReason = Exclude<NeedsYouReason, 'text'>

/** Where a waited-on turn stands once the wait ends. */
export type TurnOutcome =
  /** The turn ended: `reply` is its last final answer since the wait's message (null when it gave none). */
  | { kind: 'ended'; run: Run; reply: string | null }
  /** It waits on the user mid-turn. */
  | { kind: 'needs-user'; run: Run; reason: CardReason }
  /** Its turn was under way where Orbit only observes it (a terminal) and that process ended: it never finished it. */
  | { kind: 'lost'; run: Run }
  /** The message the wait is on was not sent (refused, or dropped by a Stop): no turn will answer it. */
  | { kind: 'not-sent'; run: Run }
  /** The side session is gone from Orbit's records. */
  | { kind: 'gone' }

/**
 * Why a wait ended without the side session's turn settling: the caller's turn ended, Orbit is quitting, or the wait
 * reached the longest one call of the caller's CLI may take (`still-working`, launch.ts waitBudgetMs): the agent waits
 * again with another call.
 */
export type WaitEnd = TurnOutcome | { kind: 'caller-ended' } | { kind: 'closed' } | { kind: 'still-working'; waitedMs: number }

interface Wait {
  caller: string
  child: string
  afterSeq: number
  done(end: WaitEnd): void
}

/** The waits under way, checked again on every run change (changed) and ended with their caller's turn (turnEnded). */
export class TurnWaits {
  private readonly waits = new Set<Wait>()
  private closed = false

  /**
   * `onItsWay` says whether a message to a run waits to go, not recorded on it yet (RunSupervisor.heldFor: one on its
   * way, or one behind a slash command): a turn still to come. `turnPending` says whether a run Orbit only observes
   * took a prompt its record does not show yet (RunSupervisor.terminalTurnPending): a caller in a turn Orbit has not
   * read.
   */
  constructor(
    private readonly db: DatabaseSync,
    private readonly onItsWay: (runId: string) => boolean,
    private readonly turnPending: (runId: string) => boolean = () => false,
  ) {}

  /**
   * What holds run `run`'s turn open: the user, on an approval or question card; its own work (`working`: a turn
   * running, a Stop under way, or a message on its way to it); or nothing (null). A send judges a side session by it.
   */
  held(run: Run): CardReason | 'working' | null {
    return this.holds(run) ?? (this.onItsWay(run.id) ? 'working' : null)
  }

  /**
   * Where a wait on run `run`'s turn begins (the event it follows): just before its latest message (its current or
   * last turn's), or its start when it has none. Between turns, with a message still on its way to it, now: the wait is
   * on that message's turn, never the last one's answer.
   */
  afterSeqFor(run: Run): number {
    if (this.onItsWay(run.id) && this.holds(run) === null) return lastEventSeq(this.db, run.id)
    return (lastMessageSeq(this.db, run.id) ?? 1) - 1
  }

  /** held, but for a message on its way: a wait is on one turn, and work queued behind it is not that turn's. */
  private holds(run: Run): CardReason | 'working' | null {
    const reason = runWaitingReason(run, openPendingKinds(this.db, [run.id]).get(run.id) ?? [])
    if (reason && reason !== 'text') return reason
    // As the board judges it: one Orbit only observes (a terminal's) works while its record and process say so.
    return runTurnLive(run, Date.now()) || run.stopping ? 'working' : null
  }

  /**
   * Where run `runId`'s turn stands for a wait that began after its event `afterSeq`: null while it is still to end.
   * The first turn to end after a message since then ends it, so a message queued behind that turn (released as it
   * ends) neither holds the wait nor answers it.
   */
  private outcome(runId: string, afterSeq: number): TurnOutcome | null {
    const run = getRun(this.db, runId)
    if (!run) return { kind: 'gone' }
    const held = this.holds(run)
    if (held === 'working') return null
    if (held) return { kind: 'needs-user', run, reason: held }
    // Its record still says a turn runs, but not live: the process Orbit observed it in ended (no answer), or its
    // liveness is unknown (a quiet turn may still run, so the wait goes on).
    if (isActive(run.status)) return run.outside?.processRunning === false ? { kind: 'lost', run } : null
    const delivery = deliverySince(this.db, runId, afterSeq)
    if (delivery === null) return null
    if (delivery === 'unsent') return { kind: 'not-sent', run }
    return { kind: 'ended', run, reply: finalAnswerSince(this.db, runId, afterSeq) }
  }

  /**
   * Waits for run `child`'s turn after its event `afterSeq`, for the caller run `caller`, at most `budgetMs` (the
   * longest call the caller's CLI allows); `signal` ends it early (the caller's connection closed).
   */
  wait(caller: string, child: string, afterSeq: number, budgetMs: number, signal?: AbortSignal): Promise<WaitEnd> {
    if (this.closed) return Promise.resolve({ kind: 'closed' })
    const now = this.outcome(child, afterSeq)
    if (now) return Promise.resolve(now)
    // A caller that is not in a turn ended it before the wait began (a Stop while the side session started), and
    // turnEnded will not come for it again.
    if (signal?.aborted || !this.callerInTurn(caller)) return Promise.resolve({ kind: 'caller-ended' })
    return new Promise((resolve) => {
      const wait: Wait = {
        caller,
        child,
        afterSeq,
        done: (end) => {
          if (!this.waits.delete(wait)) return
          clearTimeout(budget)
          signal?.removeEventListener('abort', aborted)
          resolve(end)
        },
      }
      const aborted = () => wait.done({ kind: 'caller-ended' })
      const budget = setTimeout(() => wait.done({ kind: 'still-working', waitedMs: budgetMs }), budgetMs)
      signal?.addEventListener('abort', aborted, { once: true })
      this.waits.add(wait)
    })
  }

  /**
   * Whether run `caller` is in a turn, as a caller blocked in a call is: its status running, however quiet, or a prompt
   * its TUI took that its record does not show yet (turnPending).
   */
  private callerInTurn(caller: string): boolean {
    const run = getRun(this.db, caller)
    return run !== null && (isActive(run.status) || this.turnPending(caller))
  }

  /** Whether run `caller` is blocked in a wait on run `child`'s turn now. */
  waitsOn(caller: string, child: string): boolean {
    for (const wait of this.waits) if (wait.caller === caller && wait.child === child) return true
    return false
  }

  /** How many waits are under way (a test reads it). */
  get size(): number {
    return this.waits.size
  }

  /** A run changed: every wait is checked again. One whose check throws ends with it, never leaving its caller blocked. */
  changed(): void {
    for (const wait of [...this.waits]) {
      try {
        // A caller Orbit only observes (Claude's TUI in a terminal) gets no turnEnded: its turn ending ends its waits here.
        if (!this.callerInTurn(wait.caller)) {
          wait.done({ kind: 'caller-ended' })
          continue
        }
        const outcome = this.outcome(wait.child, wait.afterSeq)
        if (outcome) wait.done(outcome)
      } catch (err) {
        console.warn(`[orbit] a side session wait could not read run ${wait.child}: ${String(err)}`)
        wait.done({ kind: 'gone' })
      }
    }
  }

  /**
   * Run `run`'s turn ended: its own waits end (nothing reads their answer now). Waits on it were checked already: the
   * supervisor broadcasts (changed) before it says a turn ended.
   */
  turnEnded(run: Pick<Run, 'id'>): void {
    for (const wait of [...this.waits]) if (wait.caller === run.id) wait.done({ kind: 'caller-ended' })
  }

  /** Orbit is quitting: every wait ends now, and none starts after. */
  close(): void {
    this.closed = true
    for (const wait of [...this.waits]) wait.done({ kind: 'closed' })
  }
}
