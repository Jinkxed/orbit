import { mkdtempSync, rmSync } from 'node:fs'
import { readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HousekeepingBackend } from '../../shared/housekeeping'
import { GEMINI_FASTEST } from '../../shared/models'
import type { TicketState } from '../../shared/tickets'
import type { ScreenVerdict } from '../../shared/types'
import type { ChildLike } from '../providers/common'
import { withDeadline } from '../timeout'

export type HousekeepingTask =
  | 'title'
  | 'waiting'
  | 'tickets'
  | 'group_tasks'
  | 'screen_tasks'
  | 'kind_tasks'
  | 'draft_reviewer'
  | 'test_reviewer'
  | 'screen_slack'
export type { HousekeepingBackend } from '../../shared/housekeeping'

export interface HousekeepingResult<T> {
  value: T
  model: string
  /** The backend that actually ran the call: the only attribution. The Codex pick runs ticket refreshes on Claude. */
  backend: HousekeepingBackend
  ms: number
}

/**
 * Small model calls that never write: titles, waiting checks, task grouping and screening, and read-only Linear ticket
 * refreshes. Every call runs in a fresh empty temp folder (never a project folder, whose settings could widen
 * permissions), and rejects on failure or after HOUSEKEEPING_TIMEOUT_MS; callers log it and keep the plain form.
 */
export interface Housekeeper {
  /** The model a proposed task would use, so Orbit can disclose it before sending any text. */
  modelFor?(task: HousekeepingTask): string
  /** Recheck a conditional input after setup, immediately before writing to the provider. */
  run<T>(task: HousekeepingTask, input: string, atSend?: () => string): Promise<HousekeepingResult<T>>
  /**
   * Stops every call in flight (its child and temp folder) and refuses later calls. For quit. A backend with cleanup
   * left after its calls (Gemini's saved conversations) resolves once it is done.
   */
  dispose?(): void | Promise<void>
}

/** A housekeeping call found housekeeping off (or Orbit quitting) once its model-call slot was free, and sent nothing. */
export class HousekeepingOffError extends Error {
  constructor() {
    super('housekeeping is off')
  }
}

/** A connector task (a ticket refresh) with Claude not installed: only Claude housekeeping has connectors. */
export class ConnectorsUnavailableError extends Error {
  constructor(task: HousekeepingTask) {
    super(`housekeeping ${task}: connector lookups need Claude, which is not installed`)
  }
}

export const HOUSEKEEPING_TIMEOUT_MS = 60_000
/** After SIGTERM, a child still running this long later gets SIGKILL. */
export const KILL_GRACE_MS = 2_000

export const HOUSEKEEPING_MODELS: Record<HousekeepingBackend, string> = {
  claude: 'claude-haiku-5-5',
  codex: 'gpt-6.1-terra',
  // As agy records it: the model with its thinking level.
  gemini: `${GEMINI_FASTEST.model}-${GEMINI_FASTEST.effort}`,
}

export interface TitleOutput {
  title: string
}
export interface WaitingOutput {
  waiting: boolean
  /** Older responses may omit the hint. It is validated separately from waiting. */
  reply?: unknown
}
/** Current Linear workflow states of the tickets asked about; a ticket the lookup could not find is left out. */
export interface TicketsOutput {
  tickets: TicketState[]
}
/** One screen verdict as asked for: `rewrite` is a clearer text, meant only for needs_detail. */
export interface ScreenTaskVerdict {
  id: string
  verdict: ScreenVerdict
  reason: string
  rewrite: string | null
}
/**
 * A screen_tasks answer: one verdict per task asked. validate checks only that `verdicts` is a list; each entry is
 * checked on its own (acceptVerdicts), so one malformed verdict costs only its task.
 */
export interface ScreenTasksOutput {
  verdicts: unknown[]
}

/** A kind_tasks answer: one kind per task asked. validate checks only that `tasks` is a list; each entry is checked on its own. */
export interface KindTasksOutput {
  tasks: unknown[]
}

/**
 * Tracks a child's exit; the returned stop() sends SIGTERM, then SIGKILL if it still runs KILL_GRACE_MS later.
 * Calling it again while the child is stopping does nothing. The child counts as gone at 'close', or sooner when
 * `exited` settles (its 'exit', which a grandchild holding the pipes does not hold back): a gone child gets no signal.
 */
export function stopper(
  child: { on(event: 'close', cb: () => void): unknown; kill(signal?: NodeJS.Signals): boolean },
  exited?: Promise<unknown>,
): () => void {
  let closed = false
  let stopping = false
  child.on('close', () => (closed = true))
  void exited?.then(() => (closed = true))
  return () => {
    if (closed || stopping) return
    stopping = true
    child.kill('SIGTERM')
    const timer = setTimeout(() => {
      if (!closed) child.kill('SIGKILL')
    }, KILL_GRACE_MS)
    timer.unref?.()
  }
}

/** Every housekeeping call's temp folder is named with this prefix under os.tmpdir(). */
export const SCRATCH_PREFIX = 'orbit-housekeeping-'
/** A scratch folder this old at launch was left by a quit or crash mid-call. */
export const STALE_SCRATCH_MS = 3_600_000

/** A fresh empty folder for one call, and its removal. */
export function scratchFolder(): { path: string; remove: () => void } {
  const path = mkdtempSync(join(tmpdir(), SCRATCH_PREFIX))
  return { path, remove: () => rmSync(path, { recursive: true, force: true }) }
}

/** Removes `orbit-housekeeping-*` folders in `dir` last modified over STALE_SCRATCH_MS ago; returns how many. */
export async function removeStaleScratchFolders(dir = tmpdir(), now = Date.now()): Promise<number> {
  let removed = 0
  const names = await readdir(dir).catch(() => [] as string[])
  for (const name of names) {
    if (!name.startsWith(SCRATCH_PREFIX)) continue
    const path = join(dir, name)
    try {
      if (now - (await stat(path)).mtimeMs < STALE_SCRATCH_MS) continue
      await rm(path, { recursive: true, force: true })
      removed++
    } catch {
      // gone meanwhile, or not ours to remove
    }
  }
  return removed
}

/**
 * The calls a housekeeper has in flight, each with a cancel that stops its child and removes its temp folder.
 * dispose() cancels them all and makes `open` refuse new calls.
 */
export class LiveCalls {
  private live = new Set<() => void>()
  private disposed = false

  /** Registers a call's cancel; returns the handle that unregisters it. Throws once disposed. */
  open(task: HousekeepingTask, cancel: () => void): () => void {
    if (this.disposed) throw new Error(`housekeeping ${task}: disposed (Orbit is quitting)`)
    this.live.add(cancel)
    return () => this.live.delete(cancel)
  }

  dispose(): void {
    this.disposed = true
    for (const cancel of this.live) cancel()
    this.live.clear()
  }
}

/** What a backend supplies for one call; runCall owns everything else. */
export interface CallSteps {
  /** Setup before the child starts (binary path, server listing), inside the timeout. */
  prepare?(): Promise<void>
  /** Starts the child for a call whose scratch folder is `cwd`. */
  spawn(cwd: string): ChildLike
  /** Reads the task output from the running child. */
  parse(child: ChildLike, cwd: string): Promise<unknown>
  /**
   * Removes what the CLI left for the scratch folder `cwd` outside it (Claude's project folder), once the call ended
   * and the folder is gone. Best effort: it never rejects, and the call does not wait for it.
   */
  cleanup?(cwd: string): Promise<void>
}

/**
 * One housekeeping call: registers it with `calls` (so dispose cancels it), runs it in a fresh scratch folder, and
 * bounds the whole call, prepare included, by `timeoutMs`. A call stopped during prepare spawns nothing; a timeout
 * or a cancel stops the child (SIGTERM, then SIGKILL). The child is stopped and the folder removed however it ends,
 * then the backend's cleanup runs for it.
 */
export async function runCall(calls: LiveCalls, task: HousekeepingTask, timeoutMs: number, steps: CallSteps): Promise<unknown> {
  let stopped = false
  let stopChild: (() => void) | undefined
  const stop = () => {
    stopped = true
    stopChild?.()
  }
  const folder = scratchFolder()
  let close: () => void
  try {
    close = calls.open(task, () => {
      stop()
      folder.remove()
    })
  } catch (err) {
    folder.remove()
    throw err
  }
  const work = (async () => {
    await steps.prepare?.()
    if (stopped) throw new Error(`housekeeping ${task}: stopped`)
    const child = steps.spawn(folder.path)
    stopChild = stopper(child)
    return steps.parse(child, folder.path)
  })()
  try {
    return await withDeadline(work, timeoutMs, `housekeeping ${task}: timed out after ${Math.round(timeoutMs / 1000)}s`, stop)
  } finally {
    close()
    stopChild?.()
    folder.remove()
    void steps.cleanup?.(folder.path)
  }
}
