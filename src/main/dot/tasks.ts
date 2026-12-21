import { errorMessage } from '../../shared/errors'
import type { BackgroundJob } from '../../shared/types'
import { type DotMirror, sameTask } from '../providers/dot/mirror'
import { taskIdsOf, TASK_STATUS_WORDS } from '../providers/dot/source'
import { type DotApi, DotError, type DotMessage, type DotTask } from '../providers/dot/types'
import { coalesced } from '../serial'
import { type DotUpdatesClock, SYSTEM_CLOCK } from '../clock'

/** How soon a task still running is read again after a read that found it changed. */
export const DOT_TASK_POLL_MS = 30_000
/** The longest wait between reads of one task: the wait doubles from DOT_TASK_POLL_MS while it is unchanged or failing. */
export const DOT_TASK_POLL_MAX_MS = 10 * 60_000

/** A task in one of these has ended: it is never read again. */
const ENDED: ReadonlySet<DotTask['status']> = new Set(['done', 'failed', 'cancelled'])

export const taskEnded = (task: DotTask): boolean => ENDED.has(task.status)

/** What a running task's job says it is doing. */
const ACTIVITY: Record<DotTask['status'], string> = { ...TASK_STATUS_WORDS, queued: 'Queued', running: 'Running', 'needs-input': 'Needs input' }

/**
 * A read that will fail the same way however often it is tried (ChatGPT refused that task: 403, 404, ...): the task is
 * not read again this launch. A refused sign-in, a timeout or a rate limit may pass, and is tried again.
 */
const refusedForGood = (err: unknown): boolean => err instanceof DotError && err.status !== undefined && err.status >= 400 && err.status < 500 && ![401, 408, 429].includes(err.status)

export interface DotTasksDeps {
  api: Pick<DotApi, 'task'>
  mirror: Pick<DotMirror, 'read' | 'tasks' | 'markTask'>
  /** The running tasks, or a task's title or status, changed. */
  onChange(): void
  /** The room names a task not named before (its id), said as soon as it is found, before it is read. */
  onNamed?(id: string): void
  /** A read failed (said once per task and reason), or the mirror could not be read; null: reads work again. */
  onError(message: string | null): void
  pollMs?: number
  clock?: DotUpdatesClock
}

/**
 * The tasks the ChatGPT dot delegated (spec item 7), from its room's mirror: each message naming a task (taskIdsOf) is
 * where that task started. Each task not known to have ended is read (DotApi.task), and what is read is recorded in the
 * mirror (markTask), so the thread names it and an ended task is never read again, this launch or the next. A scan (on
 * each mirror change) reads only the tasks not read yet this launch, and those whose wait is up; a timer reads the rest
 * as each one's wait ends. A task's wait is DOT_TASK_POLL_MS after a read that found it changed, and doubles, up to
 * DOT_TASK_POLL_MAX_MS, after each read that found it the same or failed. Running tasks are the dot's background jobs
 * (jobs). A failed read is reported once per task and reason until that task reads again; the error clears once no task
 * is failing.
 */
export class DotTasks {
  private readonly clock: DotUpdatesClock
  private readonly pollMs: number
  /** Each task the room names, with when the first message naming it was written (ISO). */
  private readonly named = new Map<string, string>()
  /** The mirror's messages as last walked for task ids: the same list again has none new. */
  private walked: readonly DotMessage[] | null = null
  /** What was last read of each task. */
  private readonly known = new Map<string, DotTask>()
  /** When each task was last read (epoch ms), this launch. */
  private readonly readAt = new Map<string, number>()
  /** When each task read this launch is read next, and the wait that set it. */
  private readonly pace = new Map<string, { due: number; wait: number }>()
  /** Tasks ChatGPT refused for good (refusedForGood): not read again this launch. */
  private readonly refused = new Set<string>()
  /** The tasks whose last read failed. */
  private readonly failed = new Set<string>()
  /** The reasons already reported for each task, until it reads again. */
  private readonly reported = new Map<string, Set<string>>()
  /** An error is showing (onError with a message, not yet cleared). */
  private failing = false
  private timer: unknown = null
  private stopped = false

  constructor(private readonly deps: DotTasksDeps) {
    this.clock = deps.clock ?? SYSTEM_CLOCK
    this.pollMs = deps.pollMs ?? DOT_TASK_POLL_MS
  }

  /** Every task id the room names. */
  ids(): ReadonlySet<string> {
    return new Set(this.named.keys())
  }

  /** The tasks still running (read, and not ended) as the dot's background jobs, the oldest first. */
  jobs(): BackgroundJob[] {
    return [...this.named]
      .flatMap(([id, startedAt]) => {
        const task = this.known.get(id)
        if (!task || taskEnded(task)) return []
        const at = new Date(this.readAt.get(id) ?? Date.parse(task.updatedAt)).toISOString()
        return [{ id, kind: 'agent' as const, name: task.title ?? null, startedAt, activity: { tool: null, text: ACTIVITY[task.status], at } }]
      })
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  }

  /** A manual refresh also rechecks live tasks whose poll is not due yet. */
  private forceNext = false

  /**
   * Reads the mirror for tasks (new ones, and what is recorded of each), then reads each task due (scanOnce). One scan
   * at a time; one asked for meanwhile runs after it. Never rejects.
   */
  scan(force = false): Promise<void> {
    if (force) this.forceNext = true
    if (this.stopped) return Promise.resolve()
    this.cancel()
    return this.scans()
  }

  /** Reads nothing more (the dot turned off or lost, or Orbit quitting). */
  stop(): void {
    this.stopped = true
    this.cancel()
  }

  private readonly scans = coalesced(() => this.scanOnce(), { stopped: () => this.stopped, settled: () => this.schedule() })

  private async scanOnce(): Promise<void> {
    const force = this.forceNext
    this.forceNext = false
    let changed = false
    try {
      const [messages, recorded] = await Promise.all([this.deps.mirror.read(), this.deps.mirror.tasks()])
      if (messages !== this.walked) {
        this.walked = messages
        for (const m of messages) {
          for (const id of taskIdsOf(m)) {
            if (this.named.has(id)) continue
            this.named.set(id, m.createdAt)
            this.deps.onNamed?.(id)
            changed = true
          }
        }
      }
      for (const [id, task] of recorded) if (!this.known.has(id)) this.known.set(id, task)
    } catch (err) {
      // Stopped while the mirror was read: nothing is reported.
      if (this.stopped) return
      this.failing = true
      this.deps.onError(`Orbit could not read your dot's tasks: ${errorMessage(err)}`)
      return
    }
    if (this.stopped) return
    // A task refused for good was said once, and is not failing any more: it is not read again.
    for (const id of this.refused) this.failed.delete(id)
    for (const id of this.due(force ? Infinity : this.clock.now())) {
      if (this.stopped) return
      if (await this.readTask(id)) changed = true
    }
    if (this.stopped) return
    if (this.failing && this.failed.size === 0) {
      this.failing = false
      this.deps.onError(null)
    }
    if (changed && !this.stopped) this.deps.onChange()
  }

  /** Reads one task and paces its next read; true when what it says changed. */
  private async readTask(id: string): Promise<boolean> {
    const wait = this.pace.get(id)?.wait
    const longer = Math.min((wait ?? this.pollMs) * 2, DOT_TASK_POLL_MAX_MS)
    try {
      const task = await this.deps.api.task(id)
      // Stopped while the read was out (the dot went off, or Orbit is quitting): nothing is recorded or reported.
      if (this.stopped) return false
      // A read moves the job's time (jobs reads it); only a new title, status or update is news, and is recorded, and
      // taken as known only once recorded: a failed write leaves it to be read (and written) again.
      const changed = !sameTask(this.known.get(id), task)
      if (changed) await this.deps.mirror.markTask(task)
      if (this.stopped) return false
      const now = this.clock.now()
      this.readAt.set(id, now)
      this.failed.delete(id)
      this.reported.delete(id)
      this.known.set(id, task)
      this.pace.set(id, changed || wait === undefined ? { due: now + this.pollMs, wait: this.pollMs } : { due: now + longer, wait: longer })
      return changed
    } catch (err) {
      if (this.stopped) return false
      this.pace.set(id, { due: this.clock.now() + longer, wait: longer })
      this.failed.add(id)
      if (refusedForGood(err)) this.refused.add(id)
      const reason = errorMessage(err)
      const said = this.reported.get(id) ?? new Set<string>()
      this.reported.set(id, said)
      if (!said.has(reason)) {
        said.add(reason)
        this.failing = true
        this.deps.onError(`Orbit could not read a task your dot started: ${reason}`)
      }
      return false
    }
  }

  /** Whether a task is read at all: named, not known to have ended, and not refused for good. */
  private live(id: string): boolean {
    const task = this.known.get(id)
    return !this.refused.has(id) && !(task && taskEnded(task))
  }

  /** The tasks to read at `now`: live, and not read yet this launch or with their wait up. */
  private due(now: number): string[] {
    return [...this.named.keys()].filter((id) => this.live(id) && (this.pace.get(id)?.due ?? now) <= now)
  }

  /** Reads again when the soonest wait of a live task ends. */
  private schedule(): void {
    this.cancel()
    if (this.stopped) return
    const dues = [...this.named.keys()].filter((id) => this.live(id)).map((id) => this.pace.get(id)?.due ?? 0)
    if (!dues.length) return
    this.timer = this.clock.setTimeout(
      () => {
        this.timer = null
        return this.scan()
      },
      Math.max(0, Math.min(...dues) - this.clock.now()),
    )
  }

  private cancel(): void {
    if (this.timer === null) return
    this.clock.clearTimeout(this.timer)
    this.timer = null
  }
}
