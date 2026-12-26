import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../shared/errors'
import { AGENT_PREFERRED_KEY, backgroundAgent, defaultAgent, HIDDEN_KEY, type DetectedAgents } from '../shared/agents'
import { HOUSEKEEPING_BACKENDS, HOUSEKEEPING_KEY, HOUSEKEEPING_OFF, SUGGESTED_REPLIES_KEY, housekeepingChoice, isHousekeepingBackend } from '../shared/housekeeping'
import { type NormalizedEvent, type Run } from '../shared/types'
import { createHousekeeper } from './housekeeping'
import type { Housekeeper, HousekeepingBackend } from './housekeeping'
import { HousekeepingOffError, type TitleOutput } from './housekeeping/types'
import { ContextualReplies } from './housekeeping/contextualReplies'
import { assessWaiting } from './housekeeping/waiting'
import { fitsRunTitle, getRun, hasNewerTurnActivity, listEventsForRun, previousTurnEndSeq, reportsToAgent, runInstruction, setGeneratedTitle, setWaitsOnYou } from './store/runs'
import { getSetting } from './store/settings'
import type { RunHooks } from './supervisor'

/** Housekeeping model calls in flight at once, across every run. */
export const MAX_CONCURRENT_CALLS = 2

/** The housekeeper for the setting as it reads now, and the disposal (for quit) of every one it made. */
export type HousekeeperSource = (() => Housekeeper | null) & { dispose(): Promise<void> }

/**
 * The housekeeper for the setting as it reads now (housekeepingChoice against `agents`, the latest detection), so a
 * pick takes effect without a restart; null while housekeeping is off. One housekeeper per backend, reused, and shared
 * by every caller (jobs, the watcher, the ticket refresher), so dispose() reaches each one any of them used; by
 * default its connector tasks run only while Claude is not missing.
 */
export function housekeeperFromSettings(
  db: DatabaseSync,
  agents: () => DetectedAgents | null,
  create: (backend: HousekeepingBackend) => Housekeeper | null = (backend) =>
    createHousekeeper(backend, { claudeInstalled: () => agents()?.claude !== 'missing' }),
): HousekeeperSource {
  const cache = new Map<HousekeepingBackend, Housekeeper | null>()
  let warned: string | null = null
  const get = () => {
    const value = getSetting(db, HOUSEKEEPING_KEY)
    const detected = agents()
    const stored = getSetting(db, AGENT_PREFERRED_KEY)
    const preferred = backgroundAgent(stored, defaultAgent(getSetting(db, HIDDEN_KEY), stored, detected))
    const { runs } = housekeepingChoice(value, preferred, detected)
    if (!runs) {
      if (value !== null && value !== HOUSEKEEPING_OFF && !isHousekeepingBackend(value) && warned !== value) {
        warned = value
        console.warn(`[orbit] ${HOUSEKEEPING_KEY} is "${value}", not ${HOUSEKEEPING_BACKENDS.join(', ')} or off: housekeeping is off`)
      }
      return null
    }
    if (!cache.has(runs)) cache.set(runs, create(runs))
    return cache.get(runs) ?? null
  }
  return Object.assign(get, { dispose: () => Promise.all([...cache.values()].map((hk) => hk?.dispose?.())).then(() => {}) })
}

export interface JobDeps {
  log?: (message: string) => void
}

/** The turn's final assistant message (else its last one), from events up to the turn's end. */
function turnMessages(events: NormalizedEvent[]) {
  let request: string | null = null
  let answered: string | null = null
  let fallback: string | null = null
  for (const e of events) {
    if (e.type !== 'message' || e.historical) continue
    if (e.role === 'user') {
      answered = fallback = null
      request = e.automaticCorrection || e.requiresFreshInputs ? null : e.text
    }
    else if (e.final) answered = e.text
    else fallback = e.text
  }
  return { answer: answered ?? fallback, request }
}

/** A counting semaphore: at most `size` holders at once, the rest wait in order. */
class Slots {
  private waiting: (() => void)[] = []
  private used = 0
  constructor(private size: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.used >= this.size) await new Promise<void>((r) => this.waiting.push(r))
    else this.used++
    try {
      return await fn()
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.used--
    }
  }
}

/**
 * After-turn housekeeping: a generated title when a run starts, and whether it waits on Chad when a turn completes.
 * Each run's jobs wait in one queue of their own. At most MAX_CONCURRENT_CALLS model calls run at once across runs.
 * Everything is off the supervisor's path (it never awaits these). A failed job is logged with its task and run and
 * leaves the plain form; nothing here throws to a caller.
 */
export class HousekeeperJobs implements RunHooks {
  private queues = new Map<string, Promise<void>>()
  /**
   * Per run, the event sequences of its latest turn to end in any way: after the turn before it ended (0 when none
   * ended this launch), up to its own end. The supervisor tells onTurnEnded before onTurnCompleted with the same
   * sequence, so a waiting judgment is current while no later turn has ended since.
   */
  private latestEnded = new Map<string, { afterSeq: number; uptoSeq: number }>()
  readonly replies = new ContextualReplies(
    () => this.housekeeper(), () => getSetting(this.db, SUGGESTED_REPLIES_KEY) !== 'off',
  )
  private slots = new Slots(MAX_CONCURRENT_CALLS)
  private disposed = false
  private readonly pendingNotices = new Map<string, () => void>()
  private log: (message: string) => void

  constructor(
    private db: DatabaseSync,
    private getHousekeeper: () => Housekeeper | null,
    /** A job wrote to a run. */
    private broadcast: (runId: string) => void,
    deps: JobDeps = {},
  ) {
    this.log = deps.log ?? ((m) => console.warn(m))
  }

  onRunStarted(run: Run): void {
    // An instruction the plain title shows whole is its own title: nothing is marked Generated. A longer one loses its tail there.
    const instruction = runInstruction(this.db, run.id)
    if (instruction && !fitsRunTitle(instruction)) this.enqueue(run, 'title', () => this.title(run, instruction))
  }

  onTurnEnded(run: Run, uptoSeq: number): void {
    // Whatever the run's earlier turn asked was answered or overtaken by this one: only this turn, once judged, can
    // wait on Chad. Cleared before the judging, so a failed or interrupted turn keeps no older question.
    this.latestEnded.set(run.id, { afterSeq: this.latestEnded.get(run.id)?.uptoSeq ?? 0, uptoSeq })
    this.replies.forget({ type: 'run', id: run.id })
    if (setWaitsOnYou(this.db, run.id, false)) this.broadcast(run.id)
  }

  onTurnCompleted(run: Run, uptoSeq: number): void {
    // Current while no later turn ended in any way.
    const stillLatest = () => this.latestEnded.get(run.id)?.uptoSeq === uptoSeq
    // It reads only this turn's messages: a turn Claude started itself (after a background task, no message from Chad)
    // that wrote no answer is not judged on the turn before it.
    // The first turn to end this launch reads its start from the stored turn endings instead.
    const span = this.latestEnded.get(run.id)
    const afterSeq = span?.uptoSeq === uptoSeq && span.afterSeq > 0 ? span.afterSeq : previousTurnEndSeq(this.db, run.id, uptoSeq)
    const ownMessages = () => listEventsForRun(this.db, run.id, { afterSeq, uptoSeq, type: 'message' })
    this.enqueue(run, 'waiting', () => this.waiting(run, uptoSeq, ownMessages(), stillLatest))
  }

  /** A completion alert belongs to this turn only. Wait for its existing question assessment
   * and use the stored result, since the supervisor snapshot can still describe the previous turn. */
  afterWaiting(runId: string, seq: number, ready: (run: Run) => void): void {
    if (this.disposed) return
    const finish = () => {
      if (this.pendingNotices.get(runId) !== finish) return
      this.pendingNotices.delete(runId)
      try {
        if (hasNewerTurnActivity(this.db, runId, seq)) return
        const run = getRun(this.db, runId)
        if (run?.status === 'idle' && !run.waitsOnYou) ready(run)
      } catch (err) {
        this.log(`[orbit] completion alert failed: ${errorMessage(err)}`)
      }
    }
    this.pendingNotices.set(runId, finish)
    void (this.queues.get(runId) ?? Promise.resolve()).then(finish)
  }

  /** Runs `fn` in one of the shared MAX_CONCURRENT_CALLS model-call slots (other housekeeping callers use this too). */
  limited<T>(fn: () => Promise<T>): Promise<T> {
    return this.slots.run(fn)
  }

  /** Resolves when every queued job has settled (tests and shutdown). */
  async idle(): Promise<void> {
    while (this.queues.size > 0) await Promise.all(this.queues.values())
  }

  /** Quit: starts no further model job. The housekeepers themselves are disposed by their source (housekeeperFromSettings). */
  dispose(): void {
    this.disposed = true
    // The app already received these outcomes. Finish once using known state before
    // canceling housekeeping, without waiting on a model or replaying on restart.
    for (const finish of this.pendingNotices.values()) finish()
    this.replies.clear()
  }

  /** Chains a model job on the run's queue. The job returns true when it wrote, and the change is then broadcast. */
  private enqueue(run: Run, task: string, job: () => Promise<boolean>): void {
    const next = (this.queues.get(run.id) ?? Promise.resolve()).then(async () => {
      try {
        if (!this.disposed && (await job())) this.broadcast(run.id)
      } catch (err) {
        this.log(`[orbit] housekeeping ${task} failed for run ${run.id}: ${errorMessage(err)}`)
      }
    })
    this.queues.set(run.id, next)
    void next.then(() => {
      if (this.queues.get(run.id) === next) this.queues.delete(run.id)
    })
  }

  /** The housekeeper now, or null when housekeeping is off or Orbit is quitting (other housekeeping callers use this too). */
  housekeeper(): Housekeeper | null {
    return this.disposed ? null : this.getHousekeeper()
  }

  private async title(run: Run, instruction: string): Promise<boolean> {
    const title = await this.limited(async () => {
      const hk = this.housekeeper()
      return hk ? (await hk.run<TitleOutput>('title', instruction)).value.title.trim() : null
    })
    if (!title) return false
    setGeneratedTitle(this.db, run.id, title)
    return true
  }

  /** Assess the latest completed turn once a shared model-call slot opens. */
  private async waiting(run: Run, endSeq: number, messages: NormalizedEvent[], stillLatest: () => boolean): Promise<boolean> {
    const { answer, request } = turnMessages(messages)
    if (!answer?.trim() || reportsToAgent(this.db, run.id)) return false
    return this.limited(async () => {
      const scope = this.replies.scope()
      const hk = scope.housekeeper
      const current = () => scope === this.replies.scope() && stillLatest()
      if (!hk || !current()) return false
      try {
        const revision = this.replies.revision
        const suggest = () => revision === this.replies.revision && this.replies.enabled() &&
          !hasNewerTurnActivity(this.db, run.id, endSeq)
        const assessment = await assessWaiting(hk, answer, request, { current, suggest })
        if (!current()) return false
        const changed = assessment.waiting && setWaitsOnYou(this.db, run.id, true)
        if (!assessment.reply || !suggest()) return changed
        this.replies.keep({ type: 'run', id: run.id }, { endSeq, endedAt: run.lastEventAt }, answer, assessment.reply)
        return true
      } catch (err) {
        if (err instanceof HousekeepingOffError) return false
        throw err
      }
    })
  }
}
