/**
 * The shifts runner (docs/superpowers/specs/2026-12-10-shifts-simplify-design.md, "How an item runs"): it turns a
 * started group into ordinary sessions, up to SHIFT_SLOTS at once, each in a git worktree of its folder (or the folder
 * itself outside a repository), follows their turns, runs each item's check when a turn ends, sends one repair turn
 * after a failed check, starts Night shift on its schedule, and tidies items long finished (tidy.ts). Its state is the
 * store's rows, read again on every step: nothing is kept in memory beyond its timer, the checks it runs and the starts
 * under way, so a restart resumes from the rows (reconcile).
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { DatabaseSync } from 'node:sqlite'
import { delegationRunKey, isDelegationStrategy } from '../../shared/delegation'
import { sessionRefKey } from '../../shared/board'
import { errorMessage } from '../../shared/errors'
import { runLink } from '../../shared/orbitLinks'
import { homeRelative } from '../../shared/outside'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { nextWorkdayStart, previousWorkdayStart, type WorkSchedule } from '../../shared/schedule'
import {
  ACTIVE_PHASES,
  assertShiftProvider,
  NIGHT_GROUP_ID,
  nextNightStart,
  nightSchedule,
  SHIFT_SLOTS,
  SHIFT_SUMMARY_CHARS,
  SHIFT_SUMMARY_LINES,
  type ShiftItemPhase,
  type ShiftRun,
  type ShiftSettings,
} from '../../shared/shifts'
import { isActive, type PendingKind, runWorking } from '../../shared/status'
import { isCliProvider, type AgentChoice, type Run } from '../../shared/types'
import { heldBackUnder, mayTouchInBackground, mayTouchTree } from '../backgroundAccess'
import { gitDataMayBeTouched } from '../git/progress'
import { coalesced, joinInFlight, serialByKey } from '../serial'
import { groupBy } from '../store/db'
import { finalAnswers, getRun as getSession, lastEventSeq, openPendingKinds, runStates } from '../store/runs'
import { getSetting, setSetting } from '../store/settings'
import {
  countRepair,
  createRun,
  finishSettledRuns,
  getRun,
  itemByRun,
  nothingToRun,
  recordCheck,
  recordOutcome,
  runItem,
  runItems,
  setPhase,
  setSession,
  setWorkspace,
  activeShiftWorkers,
  shiftLeads,
  shiftWorkerIds,
  type ShiftItemRow,
  startChecking,
  stopRun,
} from '../store/shifts'
import { isFolder, type RunSupervisor } from '../supervisor'
import { type CheckResult, runCheck } from './check'
import { type ShiftTidyDeps, tidyShifts } from './tidy'
import { allocateWorkspace, checkLogPath, removeLeftover, removeWorkspace, sourceHead, workspaceChanges, workspaceRoot } from './workspace'

const WORKER_JOBS_RECHECK_MS = 60_000
/** The longest a timer is armed for (setTimeout's limit); a later due time is armed again when it fires. */
const MAX_TIMER_MS = 2 ** 31 - 1
/** The last Night shift slot looked at (epoch ms), kept across launches: each is looked at once (nightDue). */
const NIGHT_SLOT_KEY = 'shifts.nightSlot'
/** A Night shift's cutoff when Settings > Shifts & schedule has no work day: this long after it starts. */
const NO_WORKDAY_CUTOFF_MS = 12 * 3_600_000
/** How much of a failed check's output the repair message carries. */
const REPAIR_TAIL_CHARS = 4_000

/** How every reason an item waits for macOS starts (waitingForAccess), so a cutoff keeps whichever it was. */
const ACCESS_WAIT = 'Waiting for macOS to let Orbit into'

/**
 * Why an item waits though a slot is free: its folder, or folders in it (`inside`, as home holds Documents), are ones
 * macOS guards and Orbit has not been let into in the background yet. Starting there would raise a privacy prompt with
 * nobody there to answer it. A session in the item's folder lets Orbit into that folder, not into one inside it, so
 * those are named.
 */
export function waitingForAccess(inside: readonly string[]): string {
  if (inside.length === 0) return `${ACCESS_WAIT} its folder: open a session there once while you are here`
  const named = inside.map((path) => homeRelative(path, homedir())).join(', ')
  return `${ACCESS_WAIT} ${named}, in its folder: open a session in ${inside.length === 1 ? 'it' : 'each'} once while you are here`
}

/**
 * Whether an item's session waits on an open request (an approval, a question). Only that moves an item: a question
 * the housekeeper reads in its last message is shown in the brief (the store's SHOWN_PHASE_SQL), never stored, so the
 * check runs whenever that judgment lands.
 */
const waitsOnRequest = (kinds: ReadonlyMap<string, readonly PendingKind[]>, runId: string): boolean => (kinds.get(runId)?.length ?? 0) > 0

/** Why a start was refused as its session was made: the item was stopped meanwhile. */
const STOPPED_AS_STARTED = 'Stopped as its session started'

/** Where an item's session works. */
export interface ShiftWhere {
  workspace: string
  branch: string | null
  baseCommit: string | null
  /** Its worktree's repository's common git dir (where its branch lives); null without a worktree. */
  commonDir: string | null
}

export interface ShiftRunnerDeps {
  db: DatabaseSync
  runs: Pick<RunSupervisor, 'startRun' | 'continueRun' | 'interrupt'>
  /** Settings > Shifts, read on every use. */
  settings(): ShiftSettings
  /** Settings > Shifts & schedule, read on every use: its timezone places Night shift, its next workday start is the cutoff. */
  schedule(): WorkSchedule
  /**
   * The provider, model and effort an item starts with: its own model, else the shift model, else the default model.
   * Throws, saying why, when that model cannot start (no longer offered, its provider not set up).
   */
  startingChoice(model: string | null, effort: string | null): AgentChoice
  /** Something the Shifts page shows changed. */
  changed(): void
  /** Holds the Mac awake; the call it returns lets go. */
  holdAwake?(): () => void
  runCheck?: typeof runCheck
  /** The worker may have finished before the session watcher read its jobs. */
  claudeJobs?(runId: string, nativeRef: string): Promise<boolean>
  /** Lists every process, for the sweep (tidy.ts); listProcesses by default. */
  listProcesses?: ShiftTidyDeps['listProcesses']
  /**
   * Settles once the sessions run outside Orbit were read since launch (the session watcher's first scan after which
   * every provider has listed, or failed on two scans in a row): every sweep waits on it, so one used in a worktree
   * while Orbit was closed counts.
   * Settled from the start when omitted.
   */
  activityRead?: Promise<unknown>
  now?(): number
  log?(m: string): void
}

/**
 * An item's first message: the shift preamble, then its task. Where it works, its check and the thread it came from
 * are said only when it has them.
 */
export function shiftMessage(item: { task: string; check: string }, where: Omit<ShiftWhere, 'commonDir'>, source: string | null): string {
  const lines = [
    'You are working on a shift: the user handed this off and is away, so nobody will answer questions until they are back.',
    "Do the whole task. If something needs the user's decision, choose the safest reasonable option and say what you chose.",
  ]
  if (where.branch !== null && where.baseCommit !== null) {
    lines.push(`You are in ${where.workspace}, a git worktree on branch ${where.branch} made from ${where.baseCommit.slice(0, 10)}.`)
  }
  if (item.check) lines.push(`When you are done, this check must pass: ${item.check}. Run it yourself before you finish.`)
  if (source) lines.push(`It was added from the session ${source}; read it with the read_session tool if you need its context.`)
  lines.push('End with a short summary of what you did and anything left for the user.', '', 'Task:', item.task)
  return lines.join('\n')
}

/** The one repair turn's message: the check, and the tail of what it printed. */
function repairMessage(check: string, tail: string | null): string {
  const lines = [`The check failed: ${check}`]
  if (tail) lines.push('Its output ended with:', tail)
  lines.push('', 'Fix what it found, run the check again yourself, and end with a short summary of what you changed.')
  return lines.join('\n')
}

/** The first lines of a session's last message, bounded; null when it wrote nothing. */
export function summaryOf(text: string | null): string | null {
  const trimmed = text?.trim()
  if (!trimmed) return null
  const head = trimmed.split('\n').slice(0, SHIFT_SUMMARY_LINES).join('\n')
  return head.length > SHIFT_SUMMARY_CHARS ? `${head.slice(0, SHIFT_SUMMARY_CHARS - 1).trimEnd()}…` : head
}

export class ShiftRunner {
  private readonly db: DatabaseSync
  private readonly now: () => number
  private readonly log: (m: string) => void
  /** Each item's work (its start, a turn's check), one at a time, in order. */
  private readonly perItem = serialByKey<string>()
  /** The check running per item, so a stop, a quit or the user's own message ends it. */
  private readonly checks = new Map<string, AbortController>()
  /** Aborted by quit: every check's processes are killed at once, one already stopping on SIGTERM included. */
  private readonly quitting = new AbortController()
  /** Items whose start is under way in this launch: working with no session yet, which a reconcile leaves alone. */
  private readonly starting = new Set<string>()
  /** A refused send can end without another turn-end event. */
  private readonly waitingForWorkers = new Set<string>()
  /** The watcher may be asleep overnight. Only items with a known background job need a timer. */
  private readonly background = new Map<string, { lead: string; timer: ReturnType<typeof setTimeout> }>()
  /** One pump at a time: a call while one runs makes it go round again (pump). */
  private readonly pumps = coalesced(() => this.pumpOnce().catch((err: unknown) => this.log(`[orbit] shifts: ${errorMessage(err)}`)), { stopped: () => this.closed })
  /** The failure last logged for each item the sweep could not tidy (tidyShifts): one repeating is logged once. */
  private readonly tidyFailures = new Map<string, string>()
  /** The sweep of old items (tidy): a call while one runs joins it. */
  private readonly sweep = joinInFlight(() => this.sweepOnce().catch((err: unknown) => this.log(`[orbit] shifts tidy: ${errorMessage(err)}`)))
  private timer: ReturnType<typeof setTimeout> | null = null
  private awake: (() => void) | null = null
  private closed = false
  /** Where Night shift fell when last looked at (nightPlaceNow), so settingsChanged knows a move from any other change. */
  private nightPlace: string

  private readonly leads: ReadonlyMap<string, string>

  constructor(private readonly deps: ShiftRunnerDeps) {
    this.db = deps.db
    this.leads = shiftLeads(this.db)
    this.now = deps.now ?? Date.now
    this.log = deps.log ?? ((m) => console.error(m))
    this.nightPlace = this.nightPlaceNow()
  }

  /** Starts and checks are work even when there is no active session turn. */
  get busy(): boolean {
    return this.starting.size > 0 || this.checks.size > 0
  }

  /** Where Night shift falls: its time, its days and the schedule's timezone. */
  private nightPlaceNow(): string {
    const { nightTime, nightDays } = this.deps.settings()
    return JSON.stringify([nightTime, nightDays, this.deps.schedule().timeZone])
  }

  /**
   * Settings > Shifts or the schedule changed: the next start is armed again and the wake held or let go. When Night
   * shift moved, a slot of the new time already past is not a missed one: work added since the last start waits for the
   * next slot rather than starting now, in the middle of the day.
   */
  settingsChanged(): Promise<void> {
    const place = this.nightPlaceNow()
    if (place !== this.nightPlace) {
      this.nightPlace = place
      setSetting(this.db, NIGHT_SLOT_KEY, String(Math.max(Number(getSetting(this.db, NIGHT_SLOT_KEY)) || 0, this.now())))
    }
    return this.pump()
  }

  /**
   * Starts a group now: its items move into a new run, in order, and the first ones start. Night shift's run stops
   * starting items at the next workday start (else 12 hours on); a custom group's has no cutoff. Throws when the group
   * is gone or empty.
   */
  start(groupId: string): ShiftRun {
    const now = this.now()
    const run = createRun(this.db, groupId, groupId === NIGHT_GROUP_ID ? this.cutoffAfter(now) : null, now)
    this.deps.changed()
    void this.pump()
    return run
  }

  /**
   * Stops a run: what waits, works or is being checked is stopped, its sessions through the normal Stop and its checks
   * aborted. A worker awaiting approval stops too. A run that already finished is left as it is.
   */
  async stop(shiftRunId: string): Promise<void> {
    if (!getRun(this.db, shiftRunId)) throw new Error('That run is gone')
    const items = runItems(this.db).filter((i) => i.shiftRunId === shiftRunId)
    if (!stopRun(this.db, shiftRunId, this.now())) return
    const workers = activeShiftWorkers(this.db, items.flatMap((i) => i.runId ? [i.runId] : []))
    const held = items.filter((i) => i.phase !== null && (ACTIVE_PHASES.has(i.phase) ||
      (i.phase === 'needs_you' && i.runId && workers.has(i.runId))))
    for (const item of held) {
      // A worker waiting for approval is still live. An answer must not restart this stopped shift.
      if (item.phase === 'needs_you') setPhase(this.db, item.id, ['needs_you'], 'stopped', null)
      this.waitingForWorkers.delete(item.id)
      this.clearBackground(item.id)
      this.checks.get(item.id)?.abort(new Error('Stopped'))
    }
    this.deps.changed()
    await Promise.all(
      held.map(async (item) => {
        // A checked item's session has no turn to stop: only its check runs.
        if (item.runId && item.phase !== 'checking') {
          const active = workers.get(item.runId) ?? []
          const ids = shiftWorkerIds(this.db, item.runId)
          const jobs = this.backgroundWorkers(ids)
          await Promise.all([item.runId, ...active].map((id) => this.interrupt(item.id, id)))
          await Promise.all((await jobs).map((id) => this.interrupt(item.id, id)))
          if ((await this.backgroundWorkers(ids)).length) {
            setPhase(this.db, item.id, ['stopped'], 'stopped', 'A worker may still have background work running. Check its session before using the workspace.')
          }
        }
        await this.recordOutcome(item.id)
      }),
    )
    this.deps.changed()
    await this.pump()
  }

  /** A session's turn ended (RunHooks.onTurnEnded): an item's session moves its item on. */
  turnEnded(run: Run): void {
    if (this.closed || !this.leads.has(run.id)) return
    const item = itemByRun(this.db, run.id)
    if (!item || (item.phase !== 'working' && item.phase !== 'needs_you')) return
    this.queue(item.id, () => this.afterTurn(item.id, item.runId!))
  }

  /**
   * Sessions changed (the supervisor's broadcast): an item whose session now waits on the user (an approval, a question)
   * needs you and frees its slot; one the user answered, whose session works again, is working again. Unrelated sessions need no store reads.
   */
  sessionsChanged(runId?: string): void {
    if (this.closed) return
    if (runId !== undefined && !this.leads.has(runId)) return
    const item = runId === undefined ? null : itemByRun(this.db, runId)
    const current = runId === undefined ? runItems(this.db) : item && !item.finished ? [item] : []
    const items = current.filter((i) => i.runId !== null && (i.phase === 'working' || i.phase === 'checking' || i.phase === 'needs_you'))
    if (items.length === 0) return
    const runIds = items.map((i) => i.runId!)
    const workers = activeShiftWorkers(this.db, runIds)
    const runs = runStates(this.db, runIds)
    const kinds = openPendingKinds(this.db, runIds.concat(...workers.values()))
    let moved = false
    for (const item of items) {
      const lead = item.runId!
      const run = runs.get(lead)
      if (!run) continue
      const sessions = [lead, ...(workers.get(lead) ?? [])]
      const waits = sessions.some((id) => waitsOnRequest(kinds, id))
      if (!workers.has(lead) && this.waitingForWorkers.delete(item.id)) {
        this.queue(item.id, () => this.afterTurn(item.id, lead))
      }
      if (waits && item.phase !== 'needs_you') {
        this.checks.get(item.id)?.abort(new Error('Its session waits on the user'))
        if (setPhase(this.db, item.id, ['working', 'checking'], 'needs_you', null)) {
          moved = true
          // Settled now, so its run may finish before the user answers: what its session did so far shows in the brief.
          this.queue(item.id, async () => {
            await this.recordOutcome(item.id)
            this.deps.changed()
          })
        }
      } else if (!waits && item.phase !== 'working' && (isActive(run.status) || workers.has(lead))) {
        // The user's own message started a turn while it was checked or waited: that turn's end checks it again.
        this.checks.get(item.id)?.abort(new Error('Its session works again'))
        if (setPhase(this.db, item.id, ['needs_you', 'checking'], 'working', null)) moved = true
      }
    }
    if (moved) this.settled()
  }

  /**
   * Catches up after a launch, a wake or an unlock: each item a run left working is matched to its session (a session
   * whose turn ended meanwhile moves it on, one that never started fails it), a check a quit cut off runs again, a Night
   * shift whose start passed while Orbit was not running starts once if its cutoff has not, and what is due starts.
   */
  async reconcile(): Promise<void> {
    if (this.closed) return
    const now = this.now()
    let moved = false
    for (const item of runItems(this.db)) {
      if (item.phase === 'working' && !this.starting.has(item.id)) {
        const run = item.runId ? getSession(this.db, item.runId) : null
        if (!item.runId) {
          // Cut off before its session was made (a quit, a crash): nothing ran, so what its start made goes, and it waits
          // for a slot again. A folder Orbit may not read now keeps it for its next start to remove.
          this.queue(item.id, async () => {
            // Read again: a start may have taken it since (a second catch-up while this one waited).
            const now = runItem(this.db, item.id)
            if (now?.phase !== 'working' || now.runId || this.starting.has(item.id)) return
            if (mayTouchTree(item.folder) && (await gitDataMayBeTouched(item.folder, undefined).catch(() => false))) {
              await removeLeftover(item.folder, item.id).catch((err: unknown) => this.log(`[orbit] shift item ${item.id}: could not remove what its start left: ${errorMessage(err)}`))
            }
            if (setPhase(this.db, item.id, ['working'], 'waiting', null)) this.settled()
          })
        } else if (!run) {
          if (setPhase(this.db, item.id, ['working'], 'failed', 'Its session is gone')) moved = true
        } else if (!isActive(run.status)) {
          this.queue(item.id, () => this.afterTurn(item.id, run.id))
        }
      } else if (item.phase === 'checking' && !this.checks.has(item.id)) {
        this.queue(item.id, () => this.check(item.id))
      }
    }
    if (this.nightDue(now)) moved = true
    if (moved) this.deps.changed()
    this.sessionsChanged()
    void this.tidy()
    await this.pump()
  }

  /**
   * Tidies items whose run finished long ago (tidy.ts), in the background: on launch, wake and unlock (reconcile) and
   * whenever a run finishes. A call while a sweep runs joins it (a wake and an unlock come together): what fell due
   * meanwhile waits for the next. Never rejects.
   */
  tidy(): Promise<void> {
    return this.closed ? Promise.resolve() : this.sweep()
  }

  private async sweepOnce(): Promise<void> {
    await this.deps.activityRead
    await tidyShifts({
      db: this.db,
      now: this.now(),
      log: this.log,
      perItem: (itemId, fn) => this.perItem(itemId, fn),
      stopped: () => this.closed,
      // Its sessions' cards lose the worktree they showed.
      removed: () => this.deps.changed(),
      listProcesses: this.deps.listProcesses,
      failures: this.tidyFailures,
    })
  }

  /** Arms the one timer: the next Night shift start, or the soonest cutoff with items still waiting, whichever is first. */
  private armSchedule(items: readonly ShiftItemRow[]): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.closed) return
    const now = this.now()
    let next = this.nextNight() ?? Infinity
    for (const item of items) {
      if (item.phase === 'waiting' && item.stopStartingAt !== null && item.stopStartingAt > now) next = Math.min(next, item.stopStartingAt)
    }
    if (next === Infinity) return
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.nightDue(this.now())) this.deps.changed()
      void this.pump()
    }, Math.min(Math.max(0, next - now), MAX_TIMER_MS))
    this.timer.unref?.()
  }

  /** When Night shift next starts (epoch ms), from Settings > Shifts in the schedule's timezone; null when no day is on. */
  nextNight(): number | null {
    return nextNightStart(this.deps.settings(), this.deps.schedule().timeZone, this.now())
  }

  /** Settles once the work queued for an item so far (its start, a turn's check) is done, for tests. */
  drain(itemId: string): Promise<void> {
    return this.perItem(itemId, async () => {})
  }

  /** Quit: no timer, nothing new starts, checks end (the next launch runs them again); sessions go on as any do. */
  close(): void {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    for (const id of this.background.keys()) this.clearBackground(id)
    this.quitting.abort()
    for (const check of this.checks.values()) check.abort(new Error('Orbit is quitting'))
    this.awake?.()
    this.awake = null
  }

  /**
   * Starts what is due, in each run's order, while fewer than SHIFT_SLOTS items of all runs are active; past a run's cutoff,
   * what still waits is not started. Then finishes runs with every item settled, holds or lets go of the Mac's wake,
   * and arms the next timer. One pump at a time: a call while one runs makes it go round again. Never rejects.
   */
  pump(): Promise<void> {
    if (this.closed) return Promise.resolve()
    return this.pumps()
  }

  private async pumpOnce(): Promise<void> {
    let moved = false
    const all = runItems(this.db)
    // The slots are the Mac's, not a run's: two runs going at once share SHIFT_SLOTS, the older run's items first.
    let active = all.filter((i) => i.phase !== null && ACTIVE_PHASES.has(i.phase)).length
    for (const items of groupBy(all, (i) => i.shiftRunId!).values()) {
      for (const item of items) {
        if (item.phase !== 'waiting' || this.closed) continue
        const now = this.now()
        if (item.stopStartingAt !== null && now >= item.stopStartingAt) {
          // One that waited for its folder keeps why it never started.
          if (setPhase(this.db, item.id, ['waiting'], 'not_started', item.phaseDetail?.startsWith(ACCESS_WAIT) ? item.phaseDetail : null)) moved = true
          continue
        }
        if (active >= SHIFT_SLOTS) continue
        // A start reads the folder, all of it for an agent at work there (home holds Documents), and what git reads for it;
        // one macOS guards and Orbit may not open on its own yet waits, saying so, rather than raise a privacy prompt with
        // nobody there. Each pump (a folder grant makes one) looks again. One whose git data cannot be read fails alone.
        const inside = heldBackUnder(item.folder)
        let reachable: boolean
        try {
          reachable = mayTouchInBackground(item.folder) && inside.length === 0 && (await gitDataMayBeTouched(item.folder, undefined))
        } catch (err) {
          if (setPhase(this.db, item.id, ['waiting'], 'failed', `Its folder could not be read: ${errorMessage(err)}`)) moved = true
          continue
        }
        if (!reachable) {
          const why = waitingForAccess(inside)
          if (item.phaseDetail !== why && setPhase(this.db, item.id, ['waiting'], 'waiting', why)) moved = true
          continue
        }
        if (!setPhase(this.db, item.id, ['waiting'], 'working', null)) continue
        active++
        moved = true
        this.starting.add(item.id)
        this.queue(item.id, () => this.launch(item.id))
      }
    }
    if (finishSettledRuns(this.db, this.now()).length > 0) {
      moved = true
      void this.tidy()
    }
    const left = runItems(this.db)
    this.syncAwake(left)
    this.armSchedule(left)
    if (moved) this.deps.changed()
  }

  /**
   * Starts a working item's session: its model, its worktree (or its folder), then an ordinary session with Auto
   * permissions, linked under the thread it came from. The worktree is recorded with the session, in the transaction
   * that makes it, and removed when no session took it (a Stop or a quit before then, a refused start): no session card
   * would ever offer to. A Stop as the session is made refuses it, so nothing is sent; one after ends it. A quit puts the
   * item back to wait for a slot on the next launch.
   */
  private async launch(itemId: string): Promise<void> {
    let made: { sourceRoot: string; root: string; branch: string } | null = null
    let taken = false
    try {
      const item = runItem(this.db, itemId)
      if (!item || item.phase !== 'working') return
      const choice = this.deps.startingChoice(item.model, item.effort)
      assertShiftProvider(choice.provider)
      const source = item.sourceRunId ? getSession(this.db, item.sourceRunId) : null
      if (source && isCliProvider(source.provider) && !PROVIDER_TRAITS[source.provider].analyzed)
        throw new Error('Shifts cannot use a Copilot session as context. Queue the task from Shifts to run it separately.')
      if (!isFolder(item.folder)) throw new Error(`Folder not found: ${item.folder}`)
      const head = await sourceHead(item.folder)
      let where: ShiftWhere = { workspace: item.folder, branch: null, baseCommit: null, commonDir: null }
      if (head) {
        const ws = await allocateWorkspace(item.folder, head, item.id, head.head)
        made = { sourceRoot: head.root, root: ws.root, branch: ws.branch }
        where = { workspace: ws.folder, branch: ws.branch, baseCommit: head.head, commonDir: ws.common }
      }
      const working = () => runItem(this.db, itemId)?.phase === 'working'
      if (!working()) return
      const link = source ? runLink(source) : null
      const run = await this.deps.runs.startRun(
        choice.provider,
        { text: item.task, images: [] },
        {
          firstMessage: shiftMessage(item, where, link),
          folder: where.workspace,
          model: choice.model,
          effort: choice.effort,
          ...(choice.fast ? { fast: true } : {}),
          permissionProfile: 'auto',
          ...(source?.nativeRef ? { parentRef: sessionRefKey(source.provider, source.nativeRef) } : {}),
          onCreated: (r) => {
            if (!working()) throw new Error(STOPPED_AS_STARTED)
            setWorkspace(this.db, item.id, where)
            setSession(this.db, item.id, r.id)
            if (isDelegationStrategy(item.delegation)) setSetting(this.db, delegationRunKey(r.id), item.delegation)
            taken = true
          },
        },
      )
      if (run.status === 'failed') {
        await this.fail(itemId, run.error ?? 'Its session could not start')
      } else if (runItem(this.db, itemId)?.phase === 'stopped') {
        await this.interrupt(itemId, run.id)
      }
    } catch (err) {
      if (taken || !this.closed) await this.fail(itemId, errorMessage(err))
      else {
        // A quit: what it made goes first, so one the quit ends meanwhile stays working, for the next launch to remove.
        await this.removeUnused(itemId, made)
        made = null
        if (setPhase(this.db, itemId, ['working'], 'waiting', null)) this.deps.changed()
      }
    } finally {
      if (!taken) await this.removeUnused(itemId, made)
      this.starting.delete(itemId)
    }
  }

  /** Removes a worktree an item's start made that no session took. */
  private async removeUnused(itemId: string, made: { sourceRoot: string; root: string; branch: string } | null): Promise<void> {
    if (!made) return
    await removeWorkspace(made.sourceRoot, made.root, made.branch).catch((err: unknown) => this.log(`[orbit] shift item ${itemId}: could not remove its unused worktree: ${errorMessage(err)}`))
  }

  private async backgroundWorkers(ids: string[]): Promise<string[]> {
    const jobs = await Promise.all(ids.map(async (id) => {
      const worker = getSession(this.db, id)
      if (!worker || isActive(worker.status)) return null
      if (worker.provider === 'claude' && worker.nativeRef && this.deps.claudeJobs) {
        try {
          return await this.deps.claudeJobs(id, worker.nativeRef) ? id : null
        } catch (err) {
          this.log(`[orbit] worker ${id} jobs: ${errorMessage(err)}`)
        }
      }
      return runWorking(worker, this.now()) ? id : null
    }))
    return jobs.filter((id) => id !== null)
  }

  private clearBackground(itemId: string): void {
    const wait = this.background.get(itemId)
    if (wait) clearTimeout(wait.timer)
    this.background.delete(itemId)
  }

  /** Also covers an answered item whose shift had already moved to Past. */
  workerRecordsChanged(runId?: string): void {
    for (const [id, { lead }] of this.background) {
      if (runId !== undefined && this.leads.get(runId) !== lead) continue
      this.clearBackground(id)
      this.queue(id, () => this.afterTurn(id, lead))
    }
  }

  /**
   * After an item's session's turn ended: waiting on the user, it needs you; a failed or stopped turn fails it;
   * otherwise its check runs. One the user answered while its run still goes (needs you, then a turn) moves on the same.
   */
  private async afterTurn(itemId: string, runId: string): Promise<void> {
    if (this.closed) return
    const item = runItem(this.db, itemId)
    const run = getSession(this.db, runId)
    if (!item || item.runId !== runId || !run || isActive(run.status)) return
    // One waiting on the user moves on once answered, after its run finished too: the brief then says what came of it.
    if (item.phase !== 'working' && item.phase !== 'needs_you') return
    // Its last message is what it asked, kept as its summary for the brief.
    const workers = activeShiftWorkers(this.db, [runId]).get(runId) ?? []
    const sessions = [runId, ...workers]
    const pending = openPendingKinds(this.db, sessions)
    if (sessions.some((id) => waitsOnRequest(pending, id))) return this.settleAs(itemId, ['working'], 'needs_you', null)
    // A lead may finish before its workers. The last turn to end runs the check, including after a relaunch.
    this.clearBackground(itemId)
    const ids = workers.length ? [] : shiftWorkerIds(this.db, runId)
    const before = ids.map((id) => lastEventSeq(this.db, id))
    const jobs = await this.backgroundWorkers(ids)
    // A stop or a new turn can arrive while Claude's transcript is read.
    if (this.closed || runItem(this.db, itemId)?.phase !== item.phase) return
    const current = getSession(this.db, runId)
    if (!current || current.status !== run.status || current.lastEventAt !== run.lastEventAt) return
    if (workers.length || activeShiftWorkers(this.db, [runId]).has(runId)) {
      this.waitingForWorkers.add(itemId)
      return
    }
    this.waitingForWorkers.delete(itemId)
    // Even a turn that finished during the read can leave a new job behind.
    if (ids.some((id, i) => before[i] !== lastEventSeq(this.db, id))) {
      this.queue(itemId, () => this.afterTurn(itemId, runId))
      return
    }
    if (jobs.length) {
      const timer = setTimeout(() => this.workerRecordsChanged(), WORKER_JOBS_RECHECK_MS)
      timer.unref?.()
      this.background.set(itemId, { lead: runId, timer })
      return
    }
    if (run.status === 'failed' || run.status === 'interrupted') {
      const why = run.error ?? (run.status === 'failed' ? 'Its turn failed' : 'Its turn was stopped before it finished')
      return this.settleAs(itemId, ['working', 'needs_you'], 'failed', why)
    }
    if (!startChecking(this.db, itemId)) return
    // A pump holds the Mac awake again for one whose run had finished.
    this.settled()
    await this.check(itemId)
  }

  /**
   * Runs a checking item's check in its workspace (none: done). Passed: done. Failed the first time: one repair turn
   * with the failure's tail, whose end checks again. Failed again, or could not run: check failed. A check aborted by a
   * stop, a quit or the session's waiting leaves the item to whoever aborted it.
   */
  private async check(itemId: string): Promise<void> {
    const item = runItem(this.db, itemId)
    if (!item || item.phase !== 'checking' || this.closed) return
    if (!item.check) return this.settleAs(itemId, ['checking'], 'done', null)
    const controller = new AbortController()
    this.checks.set(itemId, controller)
    const logPath = checkLogPath(itemId, this.now())
    let found: CheckResult
    try {
      found = await (this.deps.runCheck ?? runCheck)({ command: item.check, cwd: item.workspace ?? item.folder, logPath, signal: controller.signal, quit: this.quitting.signal })
    } finally {
      if (this.checks.get(itemId) === controller) this.checks.delete(itemId)
    }
    if (controller.signal.aborted) return
    recordCheck(this.db, itemId, { result: found.result, detail: found.detail })
    if (found.result === 'passed') return this.settleAs(itemId, ['checking'], 'done', null)
    if (found.result === 'failed' && item.repairs < 1 && item.runId && !item.stopped) {
      if (!setPhase(this.db, itemId, ['checking'], 'working', null)) return
      this.deps.changed()
      const tail = await readFile(logPath, 'utf8').then(
        (text) => text.trim().slice(-REPAIR_TAIL_CHARS) || null,
        () => found.detail,
      )
      // A Stop while the log was read stopped it: its session gets no repair turn to work on unattended.
      if (runItem(this.db, itemId)?.phase !== 'working') return
      // Counted once sent: a quit before then leaves it working, and the next launch checks it again (reconcile), its
      // repair still to send.
      try {
        await this.deps.runs.continueRun(item.runId, { text: repairMessage(item.check, tail), images: [], shiftRepair: true })
        countRepair(this.db, itemId)
      } catch (err) {
        if (!this.closed) await this.settleAs(itemId, ['working'], 'check_failed', `The repair could not be sent: ${errorMessage(err)}`)
      }
      return
    }
    await this.settleAs(itemId, ['checking'], 'check_failed', found.detail)
  }

  /** An item that could not go on (its start, its session): failed with why. */
  private fail(itemId: string, detail: string): Promise<void> {
    return this.settleAs(itemId, ['working', 'checking'], 'failed', detail)
  }

  /**
   * Settles an item still in one of `from`: what its session left is recorded first, so it never shows settled without
   * its summary and changes, then it moves and the run goes on (a stop that won meanwhile keeps it stopped).
   */
  private async settleAs(itemId: string, from: readonly ShiftItemPhase[], to: ShiftItemPhase, detail: string | null): Promise<void> {
    await this.recordOutcome(itemId)
    if (setPhase(this.db, itemId, from, to, detail)) this.settled()
  }

  /** Records an item's summary (its session's last message) and its changes (its worktree against its base). */
  private async recordOutcome(itemId: string): Promise<void> {
    const item = runItem(this.db, itemId)
    if (!item) return
    const summary = item.runId ? summaryOf(finalAnswers(this.db, [item.runId]).get(item.runId) ?? null) : null
    const changes =
      item.branch && item.baseCommit
        ? await workspaceChanges(workspaceRoot(itemId), item.baseCommit).catch((err: unknown) => {
            this.log(`[orbit] shift item ${itemId}: could not read its changes: ${errorMessage(err)}`)
            return null
          })
        : null
    recordOutcome(this.db, itemId, { summary, changes })
  }

  /** Something moved: the windows hear of it, and the next item starts in a freed slot. */
  private settled(): void {
    this.deps.changed()
    void this.pump()
  }

  /** Stops an item's session; one that cannot be stopped (a terminal holds it) says so on the item. */
  private async interrupt(itemId: string, runId: string): Promise<void> {
    try {
      await this.deps.runs.interrupt(runId)
    } catch (err) {
      if (setPhase(this.db, itemId, ['stopped'], 'stopped', `Its session was not stopped: ${errorMessage(err)}`)) this.deps.changed()
    }
  }

  /** Queues work for an item behind what it has queued, logging a failure (nothing here throws to a caller). */
  private queue(itemId: string, fn: () => Promise<void>): void {
    void this.perItem(itemId, fn).catch((err: unknown) => this.log(`[orbit] shift item ${itemId}: ${errorMessage(err)}`))
  }

  /** A run that starts at `at` stops starting items at the next workday start, else 12 hours on. */
  private cutoffAfter(at: number): number {
    return nextWorkdayStart(this.deps.schedule(), at) ?? at + NO_WORKDAY_CUTOFF_MS
  }

  /**
   * Starts Night shift for the latest slot that came (Settings > Shifts), once, while its cutoff has not passed: the
   * scheduled start, or a catch-up for one Orbit was not running or awake for. True when it started a run; an empty
   * Night shift or a slot already looked at starts nothing.
   *
   * Each slot is looked at once, the first time Orbit is up for it (its timer, a wake, a launch): items are added only
   * while Orbit runs, so what Night shift holds then is what it held at the slot. One that came while Night shift was
   * empty is used up, and work added after it waits for the next night rather than start at a later wake or relaunch.
   */
  private nightDue(now: number): boolean {
    const slot = previousWorkdayStart(nightSchedule(this.deps.settings(), this.deps.schedule().timeZone), now)
    if (slot === null || slot <= Number(getSetting(this.db, NIGHT_SLOT_KEY))) return false
    setSetting(this.db, NIGHT_SLOT_KEY, String(slot))
    const cutoff = this.cutoffAfter(slot)
    if (now >= cutoff) return false
    try {
      createRun(this.db, NIGHT_GROUP_ID, cutoff, now)
      return true
    } catch (err) {
      const message = errorMessage(err)
      if (message !== nothingToRun('Night shift')) this.log(`[orbit] Night shift did not start: ${message}`)
      return false
    }
  }

  /** Holds the Mac awake while an item works or is checked and Settings > Shifts asks for it; lets go once not. */
  private syncAwake(items: readonly ShiftItemRow[]): void {
    const want = !this.closed && this.deps.settings().keepAwake && items.some((i) => i.phase !== null && ACTIVE_PHASES.has(i.phase))
    if (want && !this.awake && this.deps.holdAwake) this.awake = this.deps.holdAwake()
    else if (!want && this.awake) {
      this.awake()
      this.awake = null
    }
  }
}
