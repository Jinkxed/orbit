import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { type DetectedAgents, ONBOARDED_KEY, ONBOARDING_PENDING_KEY, setupAsking } from '../../shared/agents'
import type { StoredAttachment } from '../../shared/attachments'
import { readSetupState } from '../agents'
import { markRecorded } from '../attachments'
import { todayLocal } from '../../shared/dates'
import { errorMessage } from '../../shared/errors'
import { FOR_YOU_PROVIDER_KEY, FOR_YOU_PROVIDERS, type ForYouModel, type ForYouProvider, forYouEffort, isForYouProvider } from '../../shared/foryou'
import { forYouHome } from '../paths'
import type { NormalizedEvent, ProviderAdapter, RunConfig } from '../providers/types'
import { stmt, transaction } from '../store/db'
import { getSetting } from '../store/settings'
import { consumeInput, pendingInputs, type TodoInputRow } from '../store/followups'
import { withDeadline } from '../timeout'
import { recentScreenedOut, tasksForRef } from '../store/taskGroups'
import { closeChecksOfDoneSessions, listTodos, unlabeledTodoIds } from '../store/todos'
import { applyBatch, parseReply, validateOps } from './ops'
import { type BatchExtra, batchMessage, FOR_YOU_PROMPT_VERSION, type PromptTodo, type RecentEvent, seedMessage, tellMessage } from './prompt'
import { type ForYouSettings, pinForYouProvider, readForYouMode, readForYouSettings } from './settings'

/** A batch goes out as soon as this many turn endings are queued. */
export const BATCH_SIZE = 10
/** Fewer than BATCH_SIZE go out once this long has passed since the last batch. */
export const BATCH_WINDOW_MS = 2 * 60_000
/** A reply that has not finished by then fails its batch. */
export const REPLY_TIMEOUT_MS = 60_000
/** This many failed batches in a row pause batching until Chad retries. */
export const FAILURES_TO_PAUSE = 3
/** How often the queue is checked. */
const POLL_MS = 10_000
/** The longest a quit waits for Tasks' runs to stop before the adapters let go of theirs. */
export const FOR_YOU_STOP_MS = 2000
/** How many of the list's latest changes a fresh session is seeded with. */
const RECENT_EVENTS = 20
/** Every run id the runner makes starts with this, so other runs' events are ignored at once. */
const RUN_PREFIX = 'for-you:'
const newRunId = () => `${RUN_PREFIX}${randomUUID()}`

/** A run of the Tasks session's, not one of Chad's. */
export const isForYouRun = (runId: string): boolean => runId.startsWith(RUN_PREFIX)

/** The Tasks session as recorded (for_you_session); the newest unretired row is the current one. */
interface SessionRow {
  provider: ForYouProvider
  model: string
  native_ref: string
  started_at: number
  /** The prompt version (promptVersion) it was seeded with; null on a row from before versions. */
  prompt_version: string | null
}

/**
 * A run Orbit started or resumed on a Tasks session, under its own synthetic run id:
 * - starting: its start or resume has not come back yet;
 * - live: it holds the session, and batches are sent to it (at most one run is live);
 * - abandoned: a batch gave up on it, so it is stopped (again when a late start or resume comes back) and never used;
 * - retired: as abandoned, and its session is retired too.
 */
interface RunState {
  state: 'starting' | 'live' | 'abandoned' | 'retired'
  provider: ForYouProvider
  model: string
  /** The session's id: known at once for a resume, from run.started or start's result for a fresh session. */
  nativeRef: string | null
  /** Resumed from a stored row (already recorded) rather than started fresh. */
  resumed: boolean
  /** It said something or completed a turn, so its session works: an abandoned run that never did is retired. */
  spoke: boolean
  /** Its start or resume has come back (or failed); until then a given-up run waits to be stopped when it does. */
  back: boolean
}

/** One batch of queued turn endings and the settings it goes out under. */
interface Batch {
  settings: ForYouSettings
  items: TodoInputRow[]
}

/** What one turn has said so far, and how to settle it. */
interface Collector {
  final: string | null
  texts: string[]
  done(err: Error | null, text?: string): void
}

export interface ForYouRunnerDeps {
  adapters: Record<ForYouProvider, ProviderAdapter>
  /**
   * The latest agent detection (null before one finishes): a missing stored provider runs on the preferred agent, and
   * nothing runs while setup has no agent to run on yet.
   */
  agents: () => DetectedAgents | null
  /** Resolves once a detection has finished; tell() waits on it rather than failing in the first seconds after launch. */
  detected?: () => Promise<unknown>
  now?: () => number
  setTimeout?: (fn: () => void, ms: number) => NodeJS.Timeout
  clearTimeout?: (timer: NodeJS.Timeout) => void
  /** Batches go out only while an Orbit window is open; absent means always. */
  hasWindow?: () => boolean
  /** The follow-ups changed. */
  onChange(): void
  /** Batching paused or resumed (status() changed). */
  onStatus?(): void
  /** The last job on the batch chain ended (activeCount() fell to 0). */
  onIdle?(): void
  log?: (message: string) => void
}

/**
 * Drives the Tasks session: a persistent, tool-less agent session on the chosen provider that reads batches of
 * Chad's finished turns and replies with list edits, which Orbit validates and applies (spec section 7). It uses only
 * the ProviderAdapter interface, so it has no provider branches; one batch is in flight at a time, and a Tell Tasks
 * message is a batch of its own on the same line.
 */
export class ForYouRunner {
  private readonly now: () => number
  private readonly set: (fn: () => void, ms: number) => NodeJS.Timeout
  private readonly clear: (timer: NodeJS.Timeout) => void
  private readonly log: (message: string) => void
  private timer: NodeJS.Timeout | null = null
  private unsubscribe: (() => void)[] = []
  private collectors = new Map<string, Collector>()
  /** Every run Orbit started or resumed on a session, by run id; settle() is the only place one is dropped, recorded or retired. */
  private runs = new Map<string, RunState>()
  /** The last job on the batch chain while any job waits or runs; null when the chain is idle. */
  private last: Promise<unknown> | null = null
  private lastBatchAt = 0
  private failures = 0
  private paused: string | null = null
  private disposed = false
  /** This launch's one retry of the retired sessions still in their provider's app list, started by its first exchange. */
  private archiveRetry: Promise<void> | null = null

  constructor(
    private readonly db: DatabaseSync,
    private readonly deps: ForYouRunnerDeps,
  ) {
    this.now = deps.now ?? Date.now
    this.set = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms))
    this.clear = deps.clearTimeout ?? ((timer) => clearTimeout(timer))
    this.log = deps.log ?? ((message) => console.error(message))
  }

  /** Listens to Tasks adapters and starts checking the queue; the first window counts from now. */
  start(): void {
    if (this.disposed) return
    for (const provider of FOR_YOU_PROVIDERS) this.unsubscribe.push(this.deps.adapters[provider].onEvent((runId, e) => this.onEvent(runId, e)))
    this.lastBatchAt = this.now()
    this.arm()
  }

  /**
   * Sends Chad's words and the open list at once, as a batch of their own (after any batch in flight). Every op in
   * the reply counts as Chad's request, so it applies in either mode, manual todos included. Resolves to the reply
   * line; throws when Tasks is off or the batch fails. `images` (already saved) go with the message, as a session's do.
   */
  tell(text: string, images: StoredAttachment[] = []): Promise<{ reply: string | null }> {
    return this.serial(async () => {
      // In the first seconds after launch, waits for detection rather than failing; settings are read after it.
      if (!this.deps.agents()) await this.deps.detected?.()
      const settings = this.settings()
      const { provider, model } = settings
      if (this.disposed) throw new Error('Tasks has stopped')
      if (settings.mode === 'off') throw new Error('Tasks is off')
      if (provider === null || model === null) throw new Error('Copilot supports interactive sessions only. Choose a Tasks provider in Settings.')
      if (this.awaitingSetup()) throw new Error('Tasks waits for setup to pick an agent')
      let sent = false
      try {
        const raw = await this.exchange({ provider, model }, tellMessage(this.openList(), text), images, () => (sent = true))
        return { reply: this.apply(raw, { mode: settings.mode, fromChad: true }) }
      } catch (err) {
        // Once its message went to the adapter, the session's history may name its saved files.
        throw sent ? markRecorded(err) : err
      }
    })
  }

  /** Sends one batch of the queued turn endings now, after any job on the chain, due or not; resolves to whether it applied. */
  flushNow(): Promise<boolean> {
    return this.serial(() => this.queuedBatch({ settings: this.settings(), items: pendingInputs(this.db, BATCH_SIZE) }))
  }

  /** Retires the current session (stopping the run Orbit holds on it, archiving a Codex thread), after any job on the chain. */
  retireCurrent(): Promise<void> {
    return this.serial(async () => {
      const row = this.current()
      if (row) await this.retireSession(row)
    })
  }

  /** 1 while a job (a batch, a Tell, a retire) waits or runs on the batch chain, else 0. */
  activeCount(): number {
    return this.last === null ? 0 : 1
  }

  /** Why batching is paused, or null while it runs. */
  status(): { paused: string | null } {
    return { paused: this.paused }
  }

  /** Chad's Retry: clears the pause and the failure count, and checks the queue now. */
  resume(): void {
    if (this.paused === null && this.failures === 0) return
    const wasPaused = this.paused !== null
    this.paused = null
    this.failures = 0
    if (wasPaused) this.deps.onStatus?.()
    void this.tick()
  }

  /**
   * Stops checking and listening, and stops every run it holds (quit): Tasks' runs end with Orbit, and the adapters
   * may keep their other runs going, so they are stopped here, before the adapters let go of theirs. A turn still
   * waiting fails, and no session is retired. Resolves once every stop finished, or after `timeoutMs`, so a quit is
   * never held for long; never rejects. A start or resume still on its way is stopped again when it comes back.
   */
  async dispose(timeoutMs = FOR_YOU_STOP_MS): Promise<void> {
    this.disposed = true
    if (this.timer) this.clear(this.timer)
    this.timer = null
    for (const off of this.unsubscribe) off()
    this.unsubscribe = []
    for (const c of [...this.collectors.values()]) c.done(new Error('Tasks has stopped'))
    // Forgotten at once, so the failed turns' settle() finds nothing to retire.
    const stops = [...this.runs].map(([runId, run]) => this.stopAtQuit(run.provider, runId))
    this.runs.clear()
    await withDeadline(Promise.all(stops), timeoutMs, `stopping Tasks' runs took over ${timeoutMs} ms`).catch((err: unknown) =>
      this.log(`[orbit] ${errorMessage(err)}`),
    )
  }

  /** Stops a run as Orbit quits; resolves once it stopped or failed to (a failure is logged). */
  private stopAtQuit(provider: ForYouProvider, runId: string): Promise<void> {
    return this.deps.adapters[provider].stop(runId).catch((err: unknown) => this.log(`[orbit] Tasks could not stop run ${runId}: ${errorMessage(err)}`))
  }

  /** The settings a batch goes out under, read now against the latest detection. */
  private settings(): ForYouSettings {
    return readForYouSettings(this.db, this.deps.agents())
  }

  /**
   * Waits for the first detection (before it, a stored provider since uninstalled still reads as current), and while
   * first-run defaults are being reviewed, or setup asks with no Tasks provider stored.
   */
  private awaitingSetup(): boolean {
    const detected = this.deps.agents()
    if (!detected) return true
    if (getSetting(this.db, ONBOARDING_PENDING_KEY) === '1' && getSetting(this.db, ONBOARDED_KEY) === null) return true
    if (isForYouProvider(getSetting(this.db, FOR_YOU_PROVIDER_KEY))) return false
    return setupAsking(readSetupState(this.db, detected)) !== null
  }

  private arm(): void {
    if (this.disposed) return
    this.timer = this.set(() => {
      void this.tick()
      this.arm()
    }, POLL_MS)
    // The poll alone never keeps the process alive.
    this.timer.unref?.()
  }

  /**
   * The batch to send now, or null: a window is open, batching runs, the chain is idle, Tasks is on, and the queue
   * is due. The mode is read first, so an idle poll with Tasks off reads nothing else.
   */
  private due(): Batch | null {
    if (this.disposed || this.paused !== null || this.last !== null) return null
    if (!(this.deps.hasWindow?.() ?? true)) return null
    if (readForYouMode(this.db) === 'off') return null
    const items = pendingInputs(this.db, BATCH_SIZE)
    if (items.length === 0 || (items.length < BATCH_SIZE && this.now() - this.lastBatchAt < BATCH_WINDOW_MS)) return null
    const settings = this.settings()
    return settings.provider === null ? null : { settings, items }
  }

  /** Sends batches while one is due; after a success a backlog drains at once, after a failure it waits for the next window. */
  private async tick(): Promise<void> {
    try {
      for (let batch = this.due(); batch; batch = this.due()) {
        const next = batch
        if (!(await this.serial(() => this.queuedBatch(next)))) return
      }
    } catch (err) {
      this.log(`[orbit] Tasks check failed: ${errorMessage(err)}`)
    }
  }

  /** Runs `fn` after every job already on the chain. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = (this.last ?? Promise.resolve()).then(fn)
    const last = run.catch(() => undefined)
    this.last = last
    return run.finally(() => {
      if (this.last !== last) return
      this.last = null
      this.deps.onIdle?.()
    })
  }

  /**
   * One batch of queued turn endings: sent, parsed, validated and applied, and only then consumed (consumed_at set,
   * never deleted, since an accepted suggestion looks up its source later). Returns whether it applied; a failure
   * leaves the items queued and counts toward the pause.
   */
  private async queuedBatch({ settings, items }: Batch): Promise<boolean> {
    const { provider, model } = settings
    if (provider === null || model === null) return false
    if (settings.mode === 'off' || items.length === 0 || this.disposed || this.awaitingSetup()) return false
    this.lastBatchAt = this.now()
    try {
      const raw = await this.exchange({ provider, model }, batchMessage(this.openList(), items, this.batchExtra(items)))
      this.apply(raw, { mode: settings.mode, fromChad: false, inputs: new Map(items.map((i) => [i.id, i])) })
      this.failures = 0
      return true
    } catch (err) {
      this.failures++
      const reason = errorMessage(err)
      this.log(`[orbit] Tasks batch failed (${this.failures} in a row): ${reason}`)
      if (this.failures >= FAILURES_TO_PAUSE) {
        this.paused = reason
        this.deps.onStatus?.()
      }
      return false
    }
  }

  /**
   * Parses and validates a reply and applies it as one batch, with the batch's turn endings (`inputs`; a Tell has
   * none) consumed in the same transaction, so nothing is consumed unless its batch applied. Dropped ops are logged
   * once per batch. Returns the reply line.
   */
  private apply(raw: string, ctx: { mode: 'edits' | 'suggests'; fromChad: boolean; inputs?: Map<string, TodoInputRow> }): string | null {
    const parsed = parseReply(raw)
    if (!parsed) throw new Error('the reply was not one JSON object')
    const { valid, dropped } = validateOps(this.db, parsed.ops, ctx)
    if (dropped.length > 0) this.log(`[orbit] Tasks dropped ${dropped.length} of ${parsed.ops.length} ops: ${dropped.map((d) => d.why).join('; ')}`)
    const { applied, suggested } = transaction(this.db, () => {
      const result = applyBatch(this.db, valid, { fromChad: ctx.fromChad, batchId: randomUUID(), inputs: ctx.inputs })
      for (const id of ctx.inputs?.keys() ?? []) consumeInput(this.db, id, this.now())
      return result
    })
    // A check the batch made, or made a check, for a session already marked done closes now, in its own write. The
    // batch has committed whatever happens here, so a failed close is logged, not the batch's failure: the sweep closes
    // it later.
    let closed = 0
    try {
      closed = closeChecksOfDoneSessions(this.db)
    } catch (err) {
      this.log(`[orbit] Tasks could not close the checks of sessions marked done: ${errorMessage(err)}`)
    }
    if (applied + suggested + closed > 0) this.deps.onChange()
    return parsed.reply
  }

  /**
   * A batch's extras: the recent screened-out tasks, and for each turn ending from a sent session, the todos it was
   * sent for (read once per session, however many of its turn endings the batch holds).
   */
  private batchExtra(items: TodoInputRow[]): BatchExtra {
    const bySession = new Map<string, string[]>()
    const forTasks: Record<string, string[]> = {}
    for (const i of items) {
      const session = `${i.provider}:${i.native_ref}`
      let ids = bySession.get(session)
      if (!ids) bySession.set(session, (ids = tasksForRef(this.db, i.provider, i.native_ref)))
      if (ids.length) forTasks[i.id] = ids
    }
    return { screenedOut: recentScreenedOut(this.db, this.now()), forTasks }
  }

  /** The follow-ups, as the session's open list is built from them: one that never had a kind goes as kind null. */
  private openList(): PromptTodo[] {
    const unlabeled = unlabeledTodoIds(this.db)
    return listTodos(this.db, this.now(), []).todos.map((t) => (unlabeled.has(t.id) ? { ...t, kind: null } : t))
  }

  /** The list's latest changes, oldest first, for a fresh session. */
  private recentEvents(): RecentEvent[] {
    const rows = stmt(
      this.db,
      `SELECT e.at, e."by" AS "by", e.kind, t.text FROM todo_events e JOIN todos t ON t.id = e.todo_id ORDER BY e.rowid DESC LIMIT ?`,
    ).all(RECENT_EVENTS) as { at: number; by: RecentEvent['by']; kind: string; text: string }[]
    return rows.reverse().map((r) => ({ at: new Date(r.at).toISOString(), by: r.by, kind: r.kind, todo: r.text }))
  }

  private current(): SessionRow | null {
    return (stmt(
      this.db,
      'SELECT provider, model, native_ref, started_at, prompt_version FROM for_you_session WHERE retired_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1',
    ).get() as unknown as SessionRow | undefined) ?? null
  }

  private config(runId: string, provider: ForYouProvider, model: string): RunConfig {
    mkdirSync(forYouHome(), { recursive: true })
    const effort = forYouEffort(provider, model)
    return { runId, folder: forYouHome(), model, ...(effort ? { effort } : {}), permissionProfile: 'auto', tools: 'none', endsWithOrbit: true }
  }

  private stopped(): void {
    if (this.disposed) throw new Error('Tasks has stopped')
  }

  /** The run that holds the session now, if any. */
  private liveRun(): [string, RunState] | null {
    for (const entry of this.runs) if (entry[1].state === 'live') return entry
    return null
  }

  /** Gives up on a run that is starting or live; one already given up on stays as it is. */
  private abandon(run: RunState): void {
    if (run.state === 'starting' || run.state === 'live') run.state = 'abandoned'
  }

  /**
   * Sends one message to the session and resolves to its reply. Between batches the session rotates when the
   * provider or model setting changed, it was seeded with an older prompt version or it started on an earlier local day; a stored session Orbit does not hold is
   * resumed. A session that cannot be resumed or started, or whose run never says anything before it fails (Claude
   * reports a missing conversation only then), is retired, so the next batch starts a fresh one. A fresh session's
   * first message is seeded with the system prompt and the list's recent changes.
   */
  private async exchange(settings: ForYouModel, message: string, images: StoredAttachment[] = [], onSent?: () => void): Promise<string> {
    // Not awaited: a provider that never answers must not hold up the exchange.
    this.archiveRetry ??= this.archiveRetired()
    let row = this.current()
    if (row && (row.provider !== settings.provider || row.model !== settings.model || row.prompt_version !== FOR_YOU_PROMPT_VERSION || todayLocal(row.started_at) < todayLocal(this.now()))) {
      await this.retireSession(row)
      row = null
    }
    // A session kept from a provisional agent is pinned once setup settles on that same agent.
    if (row && !isForYouProvider(getSetting(this.db, FOR_YOU_PROVIDER_KEY))) this.pinIfSettled(row.provider)
    const held = this.liveRun()
    if (held && held[1].nativeRef !== row?.native_ref) {
      this.abandon(held[1])
      await this.settle(held[0])
    }
    if (!this.liveRun() && row) {
      const runId = newRunId()
      const run: RunState = { state: 'starting', provider: row.provider, model: row.model, nativeRef: row.native_ref, resumed: true, spoke: false, back: false }
      this.runs.set(runId, run)
      const up = this.launch(runId, this.deps.adapters[row.provider].resume({ ...this.config(runId, row.provider, row.model), nativeRef: row.native_ref }))
      try {
        await withDeadline(up, REPLY_TIMEOUT_MS, `resuming took longer than ${REPLY_TIMEOUT_MS / 1000} s`)
      } catch (err) {
        this.log(`[orbit] Tasks session ${row.native_ref} could not be resumed, starting a fresh one: ${errorMessage(err)}`)
        this.abandon(run)
        await this.settle(runId)
      }
      this.stopped()
    }
    const live = this.liveRun()
    if (live) {
      const [runId, run] = live
      return this.turn(runId, run, () => {
        onSent?.()
        return this.deps.adapters[run.provider].send(runId, { text: message, images })
      })
    }

    this.stopped()
    const { provider, model } = settings
    const runId = newRunId()
    const run: RunState = { state: 'starting', provider, model, nativeRef: null, resumed: false, spoke: false, back: false }
    this.runs.set(runId, run)
    const first = seedMessage(this.recentEvents(), message)
    onSent?.()
    const up = this.launch(
      runId,
      this.deps.adapters[provider].start(this.config(runId, provider, model), { text: first, images }).then(({ nativeRef }) => this.known(runId, nativeRef)),
    )
    return this.turn(runId, run, () => up)
  }

  /**
   * Follows a run's start or resume: one that comes back while still starting is live; one that comes back after the
   * batch gave up on it, or that fails, is settled. The returned promise settles after the run's state has moved.
   */
  private launch(runId: string, launching: Promise<void>): Promise<void> {
    const run = this.runs.get(runId)!
    return launching.then(
      () => {
        run.back = true
        if (this.disposed) void this.stopAtQuit(run.provider, runId)
        else if (run.state === 'starting') run.state = 'live'
        else void this.settle(runId)
      },
      (err: unknown) => {
        run.back = true
        this.abandon(run)
        void this.settle(runId)
        throw err
      },
    )
  }

  /** A fresh session's id is known (run.started or start's result): it is recorded at once, once. */
  private known(runId: string, nativeRef: string): void {
    const run = this.runs.get(runId)
    if (!run || run.nativeRef !== null) return
    run.nativeRef = nativeRef
    void this.settle(runId)
  }

  /** Rotation: retires a stored session, with the run Orbit holds on it if any. */
  private async retireSession(row: SessionRow): Promise<void> {
    if (!isForYouProvider(row.provider)) return
    let entry = [...this.runs].find(([, r]) => r.nativeRef === row.native_ref && (r.state === 'starting' || r.state === 'live'))
    if (!entry) {
      entry = [newRunId(), { state: 'retired', provider: row.provider, model: row.model, nativeRef: row.native_ref, resumed: true, spoke: false, back: true }]
      this.runs.set(...entry)
    }
    entry[1].state = 'retired'
    await this.settle(entry[0])
  }

  /**
   * The one place a run is dropped, recorded or retired. A fresh session is recorded as soon as its id is known (so a
   * thread that exists is never lost, even when its start then fails). A run still starting or live is left there.
   * Otherwise it is never used again: it is stopped (bounded; the session stays and can be resumed), and an abandoned
   * run that never spoke has its session retired: the row is marked retired (so it is never resumed again, and stays
   * in the watcher's exclusion set), and a provider that lists sessions in its app archives it (Codex), bounded; one
   * that fails is retried by a later launch's first exchange. A run given up on before its start or resume came back is settled again when it does, which stops it too.
   */
  private async settle(runId: string): Promise<void> {
    const run = this.runs.get(runId)
    if (!run) return
    if (run.nativeRef !== null && !run.resumed) this.record(run, run.nativeRef)
    if (run.state === 'starting' || run.state === 'live') return
    if (run.state === 'abandoned' && !run.spoke) run.state = 'retired'
    const retiring =
      run.state === 'retired' &&
      run.nativeRef !== null &&
      Number(stmt(this.db, 'UPDATE for_you_session SET retired_at = ? WHERE native_ref = ? AND retired_at IS NULL').run(this.now(), run.nativeRef).changes) > 0
    // Done with once its start or resume has come back; until then it stays, so a late one is stopped too.
    if (run.back) this.runs.delete(runId)
    const adapter = this.deps.adapters[run.provider]
    try {
      await withDeadline(adapter.stop(runId), REPLY_TIMEOUT_MS, `stopping took longer than ${REPLY_TIMEOUT_MS / 1000} s`)
    } catch (err) {
      this.log(`[orbit] Tasks could not stop run ${runId}: ${errorMessage(err)}`)
    }
    if (retiring) await this.archive(run.provider, run.nativeRef!)
  }

  /**
   * Takes a retired session out of its provider's app list (Codex: archives the thread), bounded, and records that it
   * is out. A provider with no such list is left as is. A failure is logged and left for a later launch to retry.
   */
  private async archive(provider: ForYouProvider, nativeRef: string): Promise<void> {
    if (!isForYouProvider(provider)) return
    const adapter = this.deps.adapters[provider]
    if (!adapter.archive) return
    try {
      await withDeadline(adapter.archive(nativeRef), REPLY_TIMEOUT_MS, `archiving took longer than ${REPLY_TIMEOUT_MS / 1000} s`)
      if (!this.disposed) stmt(this.db, 'UPDATE for_you_session SET archived_at = ? WHERE native_ref = ?').run(this.now(), nativeRef)
    } catch (err) {
      this.log(`[orbit] Tasks could not archive retired session ${nativeRef}: ${errorMessage(err)}`)
    }
  }

  /** Retries every retired session still in its provider's app list, one at a time, oldest first. */
  private async archiveRetired(): Promise<void> {
    const rows = stmt(this.db, 'SELECT provider, native_ref FROM for_you_session WHERE retired_at IS NOT NULL AND archived_at IS NULL ORDER BY rowid').all() as {
      provider: ForYouProvider
      native_ref: string
    }[]
    for (const row of rows) {
      if (this.disposed) return
      await this.archive(row.provider, row.native_ref)
    }
  }

  /**
   * Records a fresh session once: its row is the current session from now on. Its provider is pinned only once the
   * preferred agent is settled; on a provisional one (an agent's lookup still unresolved) it follows setup's choice.
   */
  private record(run: RunState, nativeRef: string): void {
    const inserted = stmt(
      this.db,
      'INSERT INTO for_you_session (provider, model, native_ref, started_at, prompt_version) SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM for_you_session WHERE native_ref = ?)',
    ).run(run.provider, run.model, nativeRef, this.now(), FOR_YOU_PROMPT_VERSION, nativeRef)
    if (Number(inserted.changes) > 0) this.pinIfSettled(run.provider)
  }

  /** Pins Tasks' provider (when none is stored) only once the preferred agent is settled, not provisional. */
  private pinIfSettled(provider: ForYouProvider): void {
    if (readSetupState(this.db, this.deps.agents()).kind === 'ready') pinForYouProvider(this.db, provider)
  }

  /**
   * Waits for one turn's reply: the last final assistant message (else everything it said) once the turn completes.
   * The collector is in place before `kick` sends, so no event is missed, and the kick is bounded like the reply. A
   * failed run, an error, or no reply within REPLY_TIMEOUT_MS fails it: the run is abandoned and settled, so the next
   * batch resumes the session afresh (or starts a fresh one when the run never spoke).
   */
  private async turn(runId: string, run: RunState, kick: () => Promise<void>): Promise<string> {
    const reply = new Promise<string>((resolve, reject) => {
      const collector: Collector = {
        final: null,
        texts: [],
        done: (err, text) => {
          if (this.collectors.get(runId) !== collector) return
          this.collectors.delete(runId)
          if (collector.texts.length > 0 || !err) run.spoke = true
          if (err) reject(err)
          else resolve(text ?? '')
        },
      }
      this.collectors.set(runId, collector)
    })
    const seconds = REPLY_TIMEOUT_MS / 1000
    try {
      const [text] = await Promise.all([
        withDeadline(reply, REPLY_TIMEOUT_MS, `no reply within ${seconds} s`),
        withDeadline(kick(), REPLY_TIMEOUT_MS, `sending took longer than ${seconds} s`),
      ])
      return text
    } catch (err) {
      this.collectors.get(runId)?.done(err as Error)
      this.abandon(run)
      await this.settle(runId)
      throw err
    }
  }

  private onEvent(runId: string, e: NormalizedEvent): void {
    if (!isForYouRun(runId)) return
    if (e.type === 'run.started') return this.known(runId, e.nativeRef)
    const c = this.collectors.get(runId)
    if (!c) {
      // The live run failed between batches (its CLI went away): the next batch resumes the session instead of
      // sending to a run that is gone.
      const run = this.runs.get(runId)
      if (e.type === 'run.failed' && run?.state === 'live') {
        this.abandon(run)
        void this.settle(runId)
      }
      return
    }
    if (e.type === 'message' && e.role === 'assistant') {
      c.texts.push(e.text)
      if (e.final) c.final = e.text
    } else if (e.type === 'turn.completed') c.done(null, c.final ?? c.texts.join(''))
    else if (e.type === 'run.failed') c.done(new Error(e.message))
  }
}
