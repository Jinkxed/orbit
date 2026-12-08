import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../shared/errors'
import type { DetectedAgents } from '../shared/agents'
import { HOUSEKEEPING_BACKENDS, HOUSEKEEPING_KEY, HOUSEKEEPING_OFF, housekeepingChoice } from '../shared/housekeeping'
import { isComparisonAction } from '../shared/runs'
import type { NormalizedEvent, Run } from '../shared/types'
import { readPreferredAgent } from './agents'
import { createHousekeeper } from './housekeeping'
import type { Housekeeper, HousekeepingBackend } from './housekeeping'
import type { TitleOutput } from './housekeeping/types'
import { judgeWaiting } from './housekeeping/waiting'
import { fitsRunTitle, listEventsForRun, previousTurnEndSeq, runInstruction, setGeneratedTitle, setWaitsOnYou } from './store/runs'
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
    const { runs } = housekeepingChoice(value, readPreferredAgent(db, detected), detected)
    if (!runs) {
      if (value !== HOUSEKEEPING_OFF && warned !== value) {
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
function turnAnswer(events: NormalizedEvent[]): string | null {
  let answered: string | null = null
  let fallback: string | null = null
  for (const e of events) {
    if (e.type !== 'message') continue
    if (e.role === 'user') answered = fallback = null
    else if (e.final) answered = e.text
    else fallback = e.text
  }
  return answered ?? fallback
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
  private slots = new Slots(MAX_CONCURRENT_CALLS)
  private disposed = false
  private log: (message: string) => void

  constructor(
    private db: DatabaseSync,
    private getHousekeeper: () => Housekeeper | null,
    /** A job wrote to a run. */
    private broadcast: () => void,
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
    if (setWaitsOnYou(this.db, run.id, null)) this.broadcast()
  }

  onTurnCompleted(run: Run, uptoSeq: number): void {
    // A second opinion or review (kept in its goal from before goals were removed) weighs in on the main line: Chad
    // never replies to one, so its questions wait on no one.
    if (isComparisonAction(run.stepAction)) return
    // Current while no later turn ended in any way. Stored with the turn's end, now (the supervisor tells this as the
    // turn ends, on the clock runs start by): a step started since in the goal the run was in before goals were removed
    // stops it counting (RUN_WAITS_ON_YOU_SQL).
    const endedAt = Date.now()
    const stillLatest = () => this.latestEnded.get(run.id)?.uptoSeq === uptoSeq
    // It reads only this turn's messages: a turn Claude started itself (after a background task, no message from Chad)
    // that wrote no answer is not judged on the turn before it.
    // The first turn to end this launch reads its start from the stored turn endings instead.
    const span = this.latestEnded.get(run.id)
    const afterSeq = span?.uptoSeq === uptoSeq && span.afterSeq > 0 ? span.afterSeq : previousTurnEndSeq(this.db, run.id, uptoSeq)
    const ownMessages = () => listEventsForRun(this.db, run.id, { afterSeq, uptoSeq, type: 'message' })
    this.enqueue(run, 'waiting', () => this.waiting(run, ownMessages(), endedAt, stillLatest))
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
  }

  /** Chains a model job on the run's queue. The job returns true when it wrote, and the change is then broadcast. */
  private enqueue(run: Run, task: string, job: () => Promise<boolean>): void {
    const next = (this.queues.get(run.id) ?? Promise.resolve()).then(async () => {
      try {
        if (!this.disposed && (await job())) this.broadcast()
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
    const hk = this.housekeeper()
    if (!hk) return false
    const title = (await this.limited(() => hk.run<TitleOutput>('title', instruction))).value.title.trim()
    if (!title) return false
    setGeneratedTitle(this.db, run.id, title)
    return true
  }

  /**
   * Judges whether the turn (ended at `endedAt`) waits on Chad by its final message, and stores it when it does;
   * `stillLatest` is false once a later turn ended (that turn's end cleared it, and an older judgment must not set it
   * again). The housekeeper is resolved in the call's slot: with housekeeping off by then, nothing is sent or stored.
   */
  private async waiting(run: Run, messages: NormalizedEvent[], endedAt: number, stillLatest: () => boolean): Promise<boolean> {
    const answered = turnAnswer(messages)
    if (!answered || !stillLatest()) return false
    const waits = await this.limited(async () => {
      const hk = this.housekeeper()
      return hk !== null && judgeWaiting(hk, answered)
    })
    return waits && stillLatest() && setWaitsOnYou(this.db, run.id, endedAt)
  }
}
