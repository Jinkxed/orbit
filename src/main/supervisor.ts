import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { attachmentsTitle, withImages, type UserMessage } from '../shared/attachments'
import { errorMessage } from '../shared/errors'
import { assertEffort, defaultEffort, DEFAULT_MODEL, effortChangeable, speedChangeable, supportsFast } from '../shared/models'
import { isActive, isTerminal } from '../shared/status'
import type { AnswerResult, HandoffRequest, PermissionProfile, Provider, RecoveryRecord, Run, RunStatus } from '../shared/types'
import { contextItems, renderContext } from '../shared/handoffText'
import { continueBlock, isObserved, OUTSIDE_PLACE, UNKNOWN_MODEL } from '../shared/outside'
import { CLOSED_WHILE_ACTIVE, runDisplayTitle, START_NEW_RUN } from '../shared/runs'
import { packetForSend, sourceRun } from './context/packet'
import { discardKeeper, listKeepers } from './keeper/client'
import { HISTORY_READ_TIMEOUT_MS, OLD_WATCHER_STOP_MS, ProcessAwayError, processAwayMessage, QUIT_MS, RequestGoneError, WriterHeldError } from './providers/types'
import type { NormalizedEvent, ProviderAdapter, ProviderHistory, RequestAnswer, RunConfig, StoredTurn } from './providers/types'
import { applyRecord, UNKNOWN_HOLD, type OrbitHold } from './outside/observe'
import { readHistoryCapped, reconcileRun, type Reconciled } from './recovery'
import { clearDrivenJobs, markDriven, unmarkDriven } from './store/external'
import { getSetting, setSetting } from './store/settings'
import {
  answerPending,
  appendEvent,
  closePendingByProviderId,
  createStepAndRun,
  expirePending,
  expirePendingById,
  getPending,
  getRun,
  keeperStateStore,
  lastEventSeq,
  latestRunFolder,
  lastRecoveryRecord,
  lastUserEvent,
  lastUserTurn,
  markRecoveryChecked,
  openDelivery,
  openPending,
  reopenPending,
  runsToReconcile,
  setNativeRef,
  setRunEffort,
  setRunFast,
  setRunModel,
  restoreRun,
  setRunError,
  setRunStatus,
  touch,
} from './store/runs'
import { afterCommit, transaction } from './store/db'
import { waitAtMost, withDeadline } from './timeout'
import { getGoalMeta } from './store/goals'
import { saveHandoff } from './store/handoffs'

export interface StartOptions {
  action?: string | null
  model?: string
  effort?: string | null
  /** Fast mode; refused on a model that does not offer it. */
  fast?: boolean
  permissionProfile?: PermissionProfile
  /** Where it works. Required for a goal-less run (absolute, and it must exist); a goal's run defaults to its last folder. */
  folder?: string
  /** Start with the previewed handoff packet as the first message, recorded against the source run's step. */
  handoff?: HandoffRequest
  /** The full text the agent receives, used instead of the instruction (the instruction stays the step's). */
  firstMessage?: string
  /** The step this one continues from, when not a handoff's. */
  parentStepId?: string
  /**
   * The session this run starts as a native fork of (its history carried into a new session id), so the original's
   * record is never written. Only a session of the run's own provider forks. Recorded on the run's first message;
   * later resumes use the run's own session.
   */
  forkFrom?: { provider: Provider; nativeRef: string }
  /** The session it was started under, as provider:native_ref, written with the run (runs.parent_ref). */
  parentRef?: string
  /** A run id chosen ahead, so a folder named after it can exist before the run starts. */
  runId?: string
  /**
   * Runs inside the transaction that creates the step and run, before anything starts; a throw rolls the step back
   * and rejects the start. For rows that must exist exactly when the run does.
   */
  onCreated?: (run: Run) => void
}

/** A run's folder can be moved or deleted between runs; say so instead of surfacing a raw spawn ENOENT. */
export function assertFolder(folder: string): void {
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Folder not found: ${folder}`)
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

/** A turn a status move ended, to announce once its writes commit. */
interface TurnEnd {
  runId: string
  uptoSeq: number
  completed: boolean
}

type StatusOptions = Parameters<typeof setRunStatus>[3]

/** How far back a launch checks runs an earlier launch already interrupted. */
const RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000

/** One run's check against its provider record at launch. */
interface RestartCheck {
  outcome: Reconciled
  /** The record as found; an unreadable one (a read that failed or timed out) is not a check and is retried. */
  record: RecoveryRecord
  stored: StoredTurn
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

/** How often a run whose process another Orbit holds is checked again, while there is any. */
export const AWAY_RECHECK_MS = 15_000

export interface SupervisorOptions {
  /** Default AWAY_RECHECK_MS; tests shorten it. */
  awayRecheckMs?: number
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
 * Owns the provider adapters, persists their events, and broadcasts run changes: by the run's goal, or null for a
 * goal-less run (the board's sessions).
 */
export class RunSupervisor {
  /** Runs whose current turn produced a final assistant message. */
  private finalSeen = new Set<string>()
  /** Observed outside runs a continue is taking over right now. */
  private takingOver = new Set<string>()
  /** A quit is under way (closeForQuit): no run starts, and nothing more is sent to one. */
  private quitting = false
  /**
   * When Orbit last quit before this launch (epoch ms; 0 when none was recorded). A Claude child kept past the quit is
   * reattached at launch, which holds its session again or dates when it ended; every other child of Orbit's ended at
   * the quit, so a session written after it, with no process of this launch holding it, was written by another process.
   */
  private readonly lastQuitAt: number
  /**
   * Runs whose process runs on out of this Orbit's reach (another Orbit holds its keeper), by run id, with the error
   * they show. Nothing is sent to one (takeBack); each is checked again every awayRecheckMs until taken back or settled.
   */
  private away = new Map<string, string>()
  private awayTimer: ReturnType<typeof setInterval> | null = null
  /** Each away run's check in flight, so the timer and a send never take one back twice at once. */
  private retaking = new Map<string, Promise<boolean>>()

  constructor(
    private db: DatabaseSync,
    private adapters: Record<Provider, ProviderAdapter>,
    private broadcast: (goalId: string | null) => void,
    private hooks: RunHooks = {},
    private readonly opts: SupervisorOptions = {},
  ) {
    const quit = Number(getSetting(this.db, LAST_QUIT_KEY))
    this.lastQuitAt = Number.isFinite(quit) && quit > 0 ? quit : 0
    for (const adapter of Object.values(adapters)) {
      adapter.onEvent((runId, e) => this.handle(runId, e))
    }
  }

  /**
   * Run once at launch, before any IPC call is answered. A turn Orbit left running goes on under its keeper (Claude)
   * or Orbit's Codex app-server, so each run that was active when Orbit closed is first taken back by its adapter, as is
   * every run a keeper folder names: its events continue from where the last Orbit left off, ordinary ones, with no
   * "Recovered" label. Each attempt is bounded like a history read, all in parallel. A run that cannot be taken back (its process
   * died with the machine or its keeper, an attempt failed or timed out), and each run an earlier launch interrupted
   * within RECOVERY_WINDOW_MS not yet checked, is settled from the provider's own record, read only: a turn that
   * finished while closed is recovered, a send the record cannot confirm is marked delivery uncertain, and anything else
   * is interrupted. A run whose process still runs but cannot be taken back (another Orbit holds its keeper, it speaks
   * another protocol, or it did not answer in time) is neither: it keeps its status, its error says it runs on in the
   * background, and its adapter counts it as held. A keeper folder nothing took back goes once its keeper is gone. No
   * message, answer or resend is ever sent to an agent here.
   */
  async reconcileAfterRestart(): Promise<void> {
    const runs = runsToReconcile(this.db, CLOSED_WHILE_ACTIVE, Date.now() - RECOVERY_WINDOW_MS)
    const keepers = await listKeepers().catch((err: unknown): string[] => {
      console.warn(`[orbit] could not list run keepers: ${errorMessage(err)}`)
      return []
    })
    // The runs active at the quit, and every run a keeper folder names: an interrupted one an earlier launch could not
    // take back, or an idle one whose background jobs kept its child going. Each is tried once.
    const kept = new Set(keepers)
    const listed = new Set(runs.map((r) => r.id))
    const tried = [
      ...runs.filter((r) => isActive(r.status) || kept.has(r.id)),
      ...keepers.filter((id) => !listed.has(id)).flatMap((id) => getRun(this.db, id) ?? []),
    ]
    const outcomes = await Promise.all(tried.map(async (run) => ({ run, ...(await this.checkBack(run)) })))
    const back = new Set(outcomes.filter((o) => o.back).map((o) => o.run.id))
    // A run whose process still runs out of reach (its keeper refused, spoke another protocol, or did not answer in
    // time) is not settled from its record: its turn goes on. It keeps its status, and its error says so (markAway).
    const away = new Map(outcomes.flatMap((o) => (o.away === null ? [] : [[o.run.id, o.away] as const])))
    const left = runs.filter((r) => !back.has(r.id) && !away.has(r.id))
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
    const checkOf = new Map(left.map((run, i) => [run.id, checks[i]!]))
    // The away runs' errors are written with the settlements, in one transaction; the goals are told once, below.
    const ends = transaction(this.db, () => {
      for (const [id, message] of away) setRunError(this.db, id, message)
      return runs.map((run) => {
        if (away.has(run.id)) return null
        const check = checkOf.get(run.id)
        if (check) return this.settleAfterRestart(run, check)
        // An interrupted run its keeper gave back: what its turn did came through as events, so no later launch reads
        // its record for it again. Its status stands, as for any late event on an ended run.
        if (!isActive(run.status)) markRecoveryChecked(this.db, run.id)
        return null
      })
    })
    // Only once their errors are committed are they held in memory and checked again.
    for (const [id, message] of away) this.holdAway(id, message)
    for (const goalId of new Set([...runs, ...tried].map((r) => r.goalId))) this.broadcast(goalId)
    for (const end of ends) this.announce(end)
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
    let check = this.retaking.get(runId)
    if (!check) {
      check = this.retakeOnce(runId)
        .catch((err: unknown) => {
          console.warn(`[orbit] checking run ${runId} held by another Orbit failed: ${errorMessage(err)}`)
          return this.away.has(runId)
        })
        .finally(() => this.retaking.delete(runId))
      this.retaking.set(runId, check)
    }
    return check
  }

  private async retakeOnce(runId: string): Promise<boolean> {
    const run = getRun(this.db, runId)
    const shown = this.away.get(runId)
    if (!run || shown === undefined) return false
    const { back, away } = await this.checkBack(run)
    if (away) return true
    const now = this.requireRun(runId)
    let end: TurnEnd | null = null
    if (!back && isActive(now.status)) {
      // Nothing of it runs any more and nothing replayed ended its turn: its record says what became of it.
      const check = await this.reconcileOne(now)
      end = transaction(this.db, () => this.settleAfterRestart(this.requireRun(runId), check))
    } else if (now.error === shown) {
      setRunError(this.db, runId, null)
    }
    this.away.delete(runId)
    this.broadcast(run.goalId)
    this.announce(end)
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
      if (await this.retake(run.id)) throw new ProcessAwayError(processAwayMessage())
      return
    }
    if (!leftover || !this.adapters[run.provider].unreachable) return
    const { away } = await this.checkBack(run)
    if (!away) return
    this.markAway(run.id, away)
    throw new ProcessAwayError(processAwayMessage())
  }

  /**
   * The run's process runs on out of reach (another Orbit holds it): its error says so and the board is told, nothing
   * is sent to it, and it is checked again every awayRecheckMs until taken back (retakeOnce clears that error) or
   * settled.
   */
  private markAway(runId: string, message: string): void {
    const run = getRun(this.db, runId)
    if (!run) return
    // Only the error: the run's status, end time and open requests stand, since its process runs on elsewhere.
    setRunError(this.db, runId, message)
    this.holdAway(runId, message)
    this.broadcast(run.goalId)
  }

  /** Holds a run whose away error is written: refused until taken back, and checked again every awayRecheckMs. */
  private holdAway(runId: string, message: string): void {
    this.away.set(runId, message)
    if (!this.quitting) this.armAwayRecheck()
  }

  /**
   * Takes the run back from a process of it that outlived the last Orbit (reattach), and when that took nothing back,
   * why it still runs out of this Orbit's reach (stillRunning): `away` is null once nothing of it does.
   */
  private async checkBack(run: Run): Promise<{ back: boolean; away: string | null }> {
    const { back, why } = await this.reattach(run)
    return { back, away: back ? null : await this.stillRunning(run, why) }
  }

  /**
   * Whether the run's adapter took it back from a process that outlived the last Orbit, and when not, why (a failed
   * or timed out attempt). Not back for an adapter with no such processes, a run with no session id or observed
   * elsewhere, and an attempt that failed or timed out. A timed out attempt is aborted, so the adapter undoes it rather
   * than take the run back after it was reconciled. A replay that leaves the run active with no process holding it
   * (its turn never ended where the replay could see it) is not back either: the run is settled from its record.
   */
  private async reattach(run: Run): Promise<{ back: boolean; why?: string }> {
    const adapter = this.adapters[run.provider]
    if (!adapter.reattach || !run.nativeRef || isObserved(run)) return { back: false }
    const cfg = { ...this.configFor(run), nativeRef: run.nativeRef }
    const message = `Reattach timed out after ${HISTORY_READ_TIMEOUT_MS} ms`
    const abort = new AbortController()
    const deadline = Date.now() + HISTORY_READ_TIMEOUT_MS
    try {
      const result = await withDeadline(
        Promise.resolve().then(() => adapter.reattach!(cfg, abort.signal, deadline)),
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
    }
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
    if (this.awayTimer) clearInterval(this.awayTimer)
    this.awayTimer = null
  }

  private assertOpen(): void {
    if (this.quitting) throw new Error(QUITTING)
  }

  /**
   * What became of the run's last turn, per its provider record. A run with no session id has no record. A read
   * that fails or times out is interrupted, and only a definitive read (a record, or definitely none) is a check.
   */
  private async reconcileOne(run: Run): Promise<RestartCheck> {
    let history: ProviderHistory | null = null
    if (run.nativeRef) {
      try {
        history = await readHistoryCapped(this.adapters[run.provider], run.nativeRef)
      } catch (err) {
        console.warn(`[orbit] history read failed for run ${run.id}: ${errorMessage(err)}`)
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
      return { runId: run.id, uptoSeq: lastEventSeq(this.db, run.id), completed: true }
    }
    if (outcome.kind === 'delivery_uncertain') {
      // The run's first message is sent again as a fresh start; a later one needs the session holding the turns
      // before it, so with no record it cannot be sent again at all.
      const resend = stored.isFirst ? 'fresh' : record === 'missing' ? 'none' : undefined
      appendEvent(this.db, run.id, { type: 'delivery.uncertain', text: outcome.text, ...(resend ? { resend } : {}) })
    }
    // A run an earlier launch already interrupted keeps its status and error; its turn end was announced then.
    return this.transition(run, 'interrupted', { error: CLOSED_WHILE_ACTIVE })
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
   * The provider's own record of a session, read only and bounded like a restart check. Sends nothing.
   */
  readHistory(provider: Provider, nativeRef: string): Promise<ProviderHistory | null> {
    return readHistoryCapped(this.adapters[provider], nativeRef)
  }

  /**
   * Starts a run in a goal, or with goalId null a goal-less run (a session from the board's composer): that one has no
   * goal folder to fall back on, so `opts.folder` is required, absolute and existing, checked before anything is
   * written; and it cannot start from a handoff, which reads a goal's record. The message's text is the step's
   * instruction; its images (already saved, acceptMessage) go with the first message. Rejects only before that message
   * is recorded: a start that fails after it is recorded on the run.
   */
  async startRun(goalId: string | null, provider: Provider, message: UserMessage, opts: StartOptions = {}): Promise<Run> {
    this.assertOpen()
    const instruction = message.text
    const goal = goalId === null ? null : getGoalMeta(this.db, goalId)
    if (goalId !== null && !goal) throw new Error(`Unknown goal ${goalId}`)
    if (goalId === null) {
      if (!opts.folder) throw new Error('A session needs a folder to work in')
      if (!isAbsolute(opts.folder)) throw new Error(`The folder must be an absolute path: ${opts.folder}`)
      assertFolder(opts.folder)
      if (opts.handoff) throw new Error('A handoff needs a goal')
    }
    if (opts.forkFrom && opts.forkFrom.provider !== provider) throw new Error('A session forks only into its own provider')
    const defaults = DEFAULT_MODEL[provider]
    const model = opts.model ?? defaults.model
    if (opts.fast && !supportsFast(model)) throw new Error(`Fast mode is not available on ${model}`)
    assertEffort(model, opts.effort)
    // Everything a handoff can reject is checked before any row is written.
    const handoff = opts.handoff && goalId !== null ? await this.prepareHandoff(goalId, opts.handoff) : null
    const context = handoff ? renderContext(handoff.packet, handoff.removed) : null
    const firstMessage = opts.firstMessage ?? (context ? `${instruction}\n\n${context}` : instruction)
    const run = transaction(this.db, () => {
      const created = createStepAndRun(this.db, {
        goalId,
        instruction,
        untitled: attachmentsTitle(message.images),
        action: opts.action ?? null,
        parentStepId: handoff?.parentStepId ?? opts.parentStepId ?? null,
        ...(opts.runId ? { runId: opts.runId } : {}),
        provider,
        model,
        effort: opts.effort === undefined ? defaultEffort(model) : opts.effort,
        fast: opts.fast === true,
        permissionProfile: opts.permissionProfile ?? 'auto',
        // A provider switch keeps working where the goal last worked.
        folder: opts.folder ?? (goalId === null ? null : latestRunFolder(this.db, goalId)) ?? goal?.homeFolder ?? '',
        parentRef: opts.parentRef ?? null,
      })
      opts.onCreated?.(created)
      if (!handoff) return created
      saveHandoff(this.db, { stepId: created.stepId, fromRunId: handoff.packet.fromRunId, packet: handoff.packet, removed: handoff.removed })
      return getRun(this.db, created.id)!
    })
    // The first user message is what the agent receives: the instruction, plus the packet on a handoff, or the
    // prepared first message, with the message's images.
    appendEvent(this.db, run.id, {
      type: 'message',
      role: 'user',
      text: firstMessage,
      final: true,
      ...withImages(message.images),
      ...(opts.forkFrom ? { forkedFrom: opts.forkFrom.nativeRef } : {}),
      ...(handoff && context ? { handoff: { instruction, context, items: contextItems(handoff.packet, handoff.removed) } } : {}),
    })
    this.broadcast(goalId)
    this.notify('onRunStarted', run)
    let ended: TurnEnd | null = null
    try {
      this.enterFolder(run)
      // The adapter emits run.started while start() is pending, so native_ref is
      // stored before start resolves; the explicit write below covers adapters that do not.
      const cfg = { ...this.configFor(run), ...(opts.forkFrom ? { forkFrom: opts.forkFrom.nativeRef } : {}) }
      const { nativeRef } = await this.adapters[provider].start(cfg, { text: firstMessage, images: message.images })
      await this.syncLaunch(run.id, cfg)
      if (setNativeRef(this.db, run.id, nativeRef)) this.notify('onCardMoved', run)
      const now = this.requireRun(run.id)
      if (now.status === 'starting') this.transition(now, 'running')
    } catch (err) {
      ended = this.fail(this.requireRun(run.id), err)
    }
    this.broadcast(goalId)
    this.announce(ended)
    return getRun(this.db, run.id)!
  }

  /**
   * Sends a message to an existing run, its images already saved (acceptMessage): text and images are recorded on the
   * user message, so Send again after a restart sends the same images. Rejects before the message is recorded, except
   * with WriterHeldError, which comes after it is (the run's log shows it; the caller hands it to the app that holds
   * the session).
   */
  async continueRun(runId: string, message: UserMessage): Promise<void> {
    this.assertOpen()
    // Effort picks made before this send reach the session first (settled either way: a refused pick fails no send).
    await this.effortChanges.get(runId)
    let run = this.requireRun(runId)
    const takenOver = isObserved(run) ? await this.takeOver(run) : null
    if (takenOver) run = takenOver.run
    const adapter = this.adapters[run.provider]
    // A takeover that fails before the adapter is touched wrote nothing to the session: it goes back to being observed.
    const undoTakeover = () => {
      if (!takenOver) return
      transaction(this.db, () => {
        unmarkDriven(this.db, runId)
        setRunModel(this.db, runId, takenOver.model)
      })
    }
    try {
      this.assertResumable(run)
      await this.takeBack(run, true)
      // A quit that began while the check ran refuses the send, as one before it would have.
      this.assertOpen()
    } catch (err) {
      undoTakeover()
      this.broadcast(run.goalId)
      throw err
    }
    // A check that took the run back may have moved it (a replayed turn end): what follows starts from now.
    run = this.requireRun(runId)
    // Sent while a turn runs, it is steered or queued into that turn rather than starting one (the card's step stays).
    appendEvent(this.db, runId, {
      type: 'message',
      role: 'user',
      text: message.text,
      final: true,
      ...withImages(message.images),
      ...(isActive(run.status) ? { steer: true as const } : {}),
    })
    // Continuing reopens a failed or interrupted run.
    this.transition(run, 'running', { error: null, allowTerminal: true })
    this.broadcast(run.goalId)
    let touched = false
    try {
      this.enterFolder(run)
      touched = true
      // A session taken back from another process: a child of Orbit's still holding it never saw what was written
      // there, so it is stopped and the resume reads the session afresh (a takeover waits for its jobs to end).
      if (takenOver && adapter.hold?.(runId).live) await adapter.stop(runId)
      // Always resume first: resume() is idempotent (adapters no-op on a live session), and after a relaunch or a
      // dead child an idle run has no live session in the adapter even though the database says idle.
      if (run.nativeRef) {
        const cfg = { ...this.configFor(run), nativeRef: run.nativeRef }
        await adapter.resume(cfg)
        await this.syncLaunch(run.id, cfg)
      }
      await adapter.send(runId, message)
    } catch (err) {
      // Another process holds the session (the Codex app has the thread open), so the resume was refused and nothing
      // reached it: the run goes back to how it was, observed again if it was taken over, and the caller says why.
      if (err instanceof WriterHeldError) {
        undoTakeover()
        restoreRun(this.db, runId, run)
        this.broadcast(run.goalId)
        throw err
      }
      if (!touched) undoTakeover()
      const ended = this.fail(this.requireRun(runId), err)
      this.broadcast(run.goalId)
      this.announce(ended)
      // Once resume was attempted the session may live on (a Codex thread/resume persists; a timed-out turn may still
      // run): the run stays driven, so the watcher never observes beside it. A Claude child is stopped, best effort,
      // after the failure is recorded so a stop's own events never replace the error. A Codex thread keeps its
      // mapping: a turn that started despite a timed-out turn/start still records its output into this run.
      if (touched && takenOver && run.provider === 'claude') await adapter.stop(runId).catch(() => {})
    }
  }

  /**
   * Makes a filed outside session Orbit's to drive, before the first continue resumes it. The record is read fresh
   * (read only) and applied, and the takeover is refused unless its last turn completed and nothing was written in
   * the last 2 minutes and no background job it started still runs (continueBlock), so Orbit never writes beside the
   * official app or terminal mid-turn. Then the
   * run is marked driven (an 'external.driven' event records the model; the provider's default when the outside
   * model is unknown). One takeover at a time per run: a second concurrent call is refused. Resolves to the run as
   * driven and the model it had before, so a continue that fails before resuming can undo the takeover.
   */
  private async takeOver(run: Run): Promise<{ run: Run; model: string }> {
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
        const block = continueBlock(fresh, Date.now())
        if (block) return { block, model: fresh.model }
        const defaultModel = fresh.model === UNKNOWN_MODEL
        const model = defaultModel ? DEFAULT_MODEL[fresh.provider].model : fresh.model
        if (!markDriven(this.db, fresh.id, Date.now())) throw new Error('Orbit is already taking this session over')
        if (defaultModel) setRunModel(this.db, fresh.id, model)
        appendEvent(this.db, fresh.id, { type: 'external.driven', model, defaultModel })
        return { block: null, model: fresh.model }
      })
      this.broadcast(run.goalId)
      if (outcome.block) throw new Error(outcome.block.message)
      return { run: this.requireRun(run.id), model: outcome.model }
    } finally {
      this.takingOver.delete(run.id)
    }
  }

  /**
   * Chad's choice on the run's open uncertain delivery: 'resend' sends its message again once, whole as stored (text,
   * images and handoff), resuming the session, or starting the run fresh when no session holds it; 'dismiss' only
   * records the choice. The resolution is stored before anything is sent, so a repeat or concurrent call finds
   * nothing open and is a no-op ({ ok: false }).
   */
  async resolveDelivery(runId: string, action: 'resend' | 'dismiss'): Promise<{ ok: boolean }> {
    if (action === 'resend') this.assertOpen()
    const run = this.requireRun(runId)
    // Claim synchronously: the read, the checks and the append share one transaction and no await sits between them.
    // A send that cannot start throws before the append, leaving the delivery open so it can still be dismissed.
    const open = transaction(this.db, () => {
      const delivery = openDelivery(this.db, runId)
      if (delivery === null) return null
      if (action === 'resend' && delivery.resend === 'none') throw new Error(START_NEW_RUN)
      if (action === 'resend' && delivery.resend !== 'fresh') this.assertResumable(run)
      // An open delivery is the run's last user message (one after it would have closed it): that message goes again.
      const sent = lastUserEvent(this.db, runId)!
      appendEvent(this.db, runId, { type: 'delivery.resolved' })
      return { resend: delivery.resend, sent }
    })
    if (open === null) return { ok: false }
    const message = { text: open.sent.text, images: open.sent.images ?? [] }
    if (action === 'dismiss') this.broadcast(run.goalId)
    else if (open.resend === 'fresh') await this.startFresh(run, message, open.sent.handoff)
    else await this.continueRun(runId, message)
    return { ok: true }
  }

  /**
   * Starts an existing run anew with `message` as its first message: a new provider session (a new Claude session id,
   * a new Codex thread) whose id replaces the run's. For a send no provider session ever received. A handoff's first
   * message keeps its `handoff`, so the log still shows the instruction with the context collapsed.
   */
  private async startFresh(run: Run, message: UserMessage, handoff: Extract<NormalizedEvent, { type: 'message' }>['handoff']): Promise<void> {
    appendEvent(this.db, run.id, {
      type: 'message',
      role: 'user',
      text: message.text,
      final: true,
      ...withImages(message.images),
      ...(handoff ? { handoff } : {}),
    })
    this.transition(run, 'starting', { error: null, allowTerminal: true })
    this.broadcast(run.goalId)
    let ended: TurnEnd | null = null
    try {
      this.enterFolder(run)
      const { nativeRef: _old, ...cfg } = this.configFor(run)
      const { nativeRef } = await this.adapters[run.provider].start(cfg, message)
      await this.syncLaunch(run.id, cfg)
      if (setNativeRef(this.db, run.id, nativeRef)) this.notify('onCardMoved', run)
      const now = this.requireRun(run.id)
      if (now.status === 'starting') this.transition(now, 'running')
    } catch (err) {
      ended = this.fail(this.requireRun(run.id), err)
    }
    this.broadcast(run.goalId)
    this.announce(ended)
  }

  /**
   * Holds a run's session in Orbit's own provider process for live voice, sending nothing: resumes it (a no-op when it
   * is live there already). Rejects with WriterHeldError when another app holds it, and with ProcessAwayError when
   * another Orbit holds its process.
   */
  async holdForVoice(runId: string, nativeRef: string): Promise<void> {
    this.assertOpen()
    const run = this.requireRun(runId)
    const cfg = { ...this.configFor(run), nativeRef }
    try {
      await this.adapters[run.provider].resume(cfg)
    } catch (err) {
      // Another Orbit holds the run's process: nothing was sent, and the run is checked again until taken back.
      if (err instanceof ProcessAwayError) this.markAway(runId, err.message)
      throw err
    }
    await this.syncLaunch(run.id, cfg)
  }

  private assertResumable(run: Run): void {
    if (isTerminal(run.status) && !run.nativeRef) throw new Error(`Run ${run.id} has no native session to resume`)
  }

  /** Delivers an answer to the CLI exactly once. A repeat, or a request that can no longer be answered, is a no-op. */
  async answer(pendingId: string, answer: RequestAnswer): Promise<AnswerResult> {
    const pending = getPending(this.db, pendingId)
    if (!pending) return { ok: false, reason: 'not_found' }
    if (pending.state === 'expired') return { ok: false, reason: 'expired' }
    await this.takeBack(this.requireRun(pending.runId))
    // Claim first: a second or concurrent call sees a non-open row and is a no-op.
    if (!answerPending(this.db, pendingId)) return { ok: false, reason: 'already_answered' }
    const run = this.requireRun(pending.runId)
    // An outside session's requests are answered in the app that holds them, never by Orbit.
    if (isObserved(run)) {
      expirePendingById(this.db, pendingId)
      this.broadcast(run.goalId)
      return { ok: false, reason: 'expired' }
    }
    try {
      await this.adapters[run.provider].answer(run.id, pending.providerRequestId, answer)
    } catch (err) {
      // The provider closed the request itself: it can never be answered, so offering it again would only fail.
      if (err instanceof RequestGoneError) {
        expirePendingById(this.db, pendingId)
        this.broadcast(run.goalId)
        return { ok: false, reason: 'expired' }
      }
      reopenPending(this.db, pendingId)
      this.broadcast(run.goalId)
      throw err
    }
    this.broadcast(run.goalId)
    return { ok: true }
  }

  async interrupt(runId: string): Promise<void> {
    const run = this.requireRun(runId)
    // Nothing to interrupt on a run that already ended; never overwrite failed or completed.
    if (run.status === 'failed' || run.status === 'completed') return
    // Orbit holds no process for an outside session; only the app or terminal running it can stop it.
    if (isObserved(run)) throw new Error(`This session runs outside Orbit. Stop it in ${OUTSIDE_PLACE[run.outside.startedIn]}`)
    await this.takeBack(run)
    await this.adapters[run.provider].interrupt(runId)
    // A run that failed or finished while the adapter call was pending keeps that outcome (setRunStatus refuses).
    // Interrupting an idle run ends no turn: its last turn already ended.
    const ended = this.transition(this.requireRun(runId), 'interrupted')
    this.broadcast(run.goalId)
    this.announce(ended)
  }

  /** The previewed packet for a handoff from a run of this goal, or a clear error. */
  private async prepareHandoff(goalId: string, req: HandoffRequest) {
    const source = sourceRun(this.db, goalId, req.fromRunId)
    const packet = await packetForSend(this.db, goalId, req)
    return { packet, removed: req.removed, parentStepId: source.stepId }
  }

  /**
   * Turns fast mode on or off for a run mid-session: stored, and its next message runs at it (the adapter relaunches a
   * Claude process or sets the next Codex turn's tier). Refused on a model without fast mode, or an outside session's
   * run, whose speed is its own app's.
   */
  setFast(runId: string, fast: boolean): void {
    const run = this.requireRun(runId)
    if (!speedChangeable(run)) throw new Error(`Fast mode is not available on ${run.model}`)
    if (run.fast === fast) return
    setRunFast(this.db, runId, fast)
    this.adapters[run.provider].setFast?.(runId, fast)
    this.broadcast(run.goalId)
    this.notify('onThreadChanged', run)
  }

  /**
   * Sets the effort of a run's next messages mid-session: stored, then told to the adapter (Codex sends it with every
   * turn from the next, Claude relaunches its process once that is safe, Gemini sets the live session's thought_level).
   * Stored first, as setFast, so a session being started or resumed meanwhile reads it (syncLaunch). A CLI that refuses
   * it rejects, and the run goes back to its effort before. Refused on a model outside the catalog, an outside session's
   * run (its effort is its own app's), and an effort the model does not take.
   */
  setEffort(runId: string, effort: string): Promise<void> {
    return this.inEffortOrder(runId, () => this.changeEffort(runId, effort))
  }

  /**
   * One effort change at a time per run (a pick, or the post-start sync), in the order asked, so a refused one goes
   * back to the effort in force when it began, never to another still on its way. A send waits for those asked before
   * it (continueRun), so it runs at the last pick.
   */
  private inEffortOrder(runId: string, change: () => Promise<void>): Promise<void> {
    // At once when none is under way, so a pick is stored before anything else runs (a start or resume reads it).
    const before = this.effortChanges.get(runId)
    const done = before ? before.then(change) : change()
    const settled = done.catch(() => {})
    this.effortChanges.set(runId, settled)
    void settled.then(() => {
      if (this.effortChanges.get(runId) === settled) this.effortChanges.delete(runId)
    })
    return done
  }

  /** Each run's effort changes under way (inEffortOrder), settled either way. */
  private readonly effortChanges = new Map<string, Promise<void>>()

  private async changeEffort(runId: string, effort: string): Promise<void> {
    const run = this.requireRun(runId)
    if (!effortChangeable(run)) throw new Error(`Effort is not available on ${run.model}`)
    assertEffort(run.model, effort)
    if (run.effort === effort) return
    this.storeEffort(run, effort)
    try {
      await this.adapters[run.provider].setEffort?.(runId, effort)
    } catch (err) {
      // Unless another change came in meanwhile, which is now the run's.
      if (getRun(this.db, runId)?.effort === effort) this.storeEffort(run, run.effort)
      throw err
    }
  }

  /** Stores a run's effort and tells its goal and its thread view. */
  private storeEffort(run: Run, effort: string | null): void {
    setRunEffort(this.db, run.id, effort)
    this.broadcast(run.goalId)
    this.notify('onThreadChanged', run)
  }

  /**
   * A speed or effort Chad changed while the run's session was being started or resumed (setFast and setEffort found
   * no session to tell) reaches it now: the session was made from the config read before. An effort the CLI refuses
   * here does not fail the run, whose turn already runs: the run goes back to the effort its session has, so the
   * picker shows what the CLI runs, and the refusal is logged.
   */
  private async syncLaunch(runId: string, cfg: RunConfig): Promise<void> {
    const run = getRun(this.db, runId)
    if (!run || run.origin !== 'orbit') return
    const adapter = this.adapters[run.provider]
    if (run.fast !== cfg.fast) adapter.setFast?.(runId, run.fast)
    // In order with picks: read in its turn, since one may have landed since.
    await this.inEffortOrder(runId, async () => {
      const wanted = getRun(this.db, runId)?.effort
      if (!wanted || wanted === cfg.effort) return
      try {
        await adapter.setEffort?.(runId, wanted)
      } catch (err) {
        console.warn(`[orbit] run ${runId} stays at effort ${cfg.effort ?? 'default'}: ${errorMessage(err)}`)
        this.storeEffort(run, cfg.effort ?? null)
      }
    })
  }

  /** The installed CLI's version for the provider; null when its adapter does not track one or it does not read. */
  cliVersion(provider: Provider): Promise<string | null> {
    return this.adapters[provider].cliVersion?.() ?? Promise.resolve(null)
  }

  private configFor(run: Run): RunConfig {
    return {
      runId: run.id,
      folder: run.folder,
      model: run.model,
      ...(run.effort ? { effort: run.effort } : {}),
      // Orbit's own runs name their speed both ways, so a speed turned off sticks across a resume.
      ...(run.origin === 'orbit' ? { fast: run.fast } : {}),
      permissionProfile: run.permissionProfile,
      ...(run.nativeRef ? { nativeRef: run.nativeRef } : {}),
      title: runDisplayTitle(run),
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
   * Every status move goes through here. `run` is the run as it was before the move. Returns the turn the move
   * ended (the run was active and no longer is; completed when it went idle), with the run's last event sequence,
   * for `announce` once the writes commit; null when the status did not move or no turn ended.
   */
  private transition(run: Run, status: RunStatus, opts: StatusOptions = {}): TurnEnd | null {
    const moved = setRunStatus(this.db, run.id, status, opts)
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
    this.notify('onTurnEnded', run, end.uptoSeq)
    if (end.completed) this.notify('onTurnCompleted', run, end.uptoSeq)
  }

  private handle(runId: string, e: NormalizedEvent): void {
    // The hottest event: a touch needs only the id (an unknown or observed run updates no row), so it skips the run read.
    if (e.type === 'heartbeat') {
      touch(this.db, runId)
      return
    }
    const run = getRun(this.db, runId)
    if (!run) return
    // A session continued elsewhere is observed from its record: a child of Orbit's still holding it (released once its
    // own jobs end) writes nothing to the run, so its turns are not recorded twice nor its status moved beside the
    // record (touch skips it too).
    if (isObserved(run)) return
    // One event's writes (event row, last_event_at, status, requests) land together in one commit.
    // record() runs inside the transaction (run.failed fails the run there), so hooks fire only after the commit. An
    // event emitted inside a caller's transaction (a kept line's commit, with its handled-line cursor) joins it, so the
    // broadcast and the hooks wait for that commit, and are never told of writes it rolls back.
    // A run.started's ref is stored whatever the run's status.
    let cardMoved = false
    const ended = transaction(this.db, () => {
      if (e.type === 'run.started') cardMoved = setNativeRef(this.db, runId, e.nativeRef)
      return this.record(run, e)
    })
    afterCommit(this.db, () => {
      this.broadcast(run.goalId)
      if (cardMoved) this.notify('onCardMoved', run)
      this.announce(ended)
    })
  }

  /** assertFolder for a run starting or resuming, then onFolderReached: Orbit got into its folder. */
  private enterFolder(run: Run): void {
    assertFolder(run.folder)
    this.notify('onFolderReached', run)
  }

  /** Tells a hook, after the writes committed; a hook that throws is logged and never reaches the run. */
  private notify(hook: keyof RunHooks, run: Run, uptoSeq = 0): void {
    try {
      this.hooks[hook]?.(run, uptoSeq)
    } catch (err) {
      console.error(`[orbit] ${hook} hook failed for run ${run.id}: ${errorMessage(err)}`)
    }
  }

  /** Stores one event and applies it to the run. Returns the turn it ended, if it did. */
  private record(run: Run, e: NormalizedEvent): TurnEnd | null {
    const runId = run.id
    appendEvent(this.db, runId, e)
    // What a child the run has moved on from said: part of the log, but neither the current turn's nor its status.
    if ((e.type === 'message' || e.type === 'tool.started') && e.historical) return null
    // Whatever the status: the run is recorded at the speed it really has, so a resume stops asking for fast mode.
    if (e.type === 'speed.standard') {
      if (!e.temporary) setRunFast(this.db, runId, false)
      // Its thread shows the notice (runNotices): an open view reloads, whatever goal the run is in.
      this.notify('onThreadChanged', run)
    }
    // A user message the agent reports (a request live voice handed to Codex; Orbit stores the ones it sends itself)
    // reopens an ended run, as continueRun does. The turn.started before it on the ended run was only recorded.
    if (e.type === 'message' && e.role === 'user' && isTerminal(run.status)) {
      this.transition(run, 'running', { error: null, allowTerminal: true })
      return null
    }
    // Late events never override failed, completed or interrupted; they are only recorded.
    if (!isTerminal(run.status)) {
      switch (e.type) {
        case 'run.failed':
          return this.fail(run, new Error(e.message))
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
