import { watch as fsWatch } from 'node:fs'
import { basename, dirname } from 'node:path'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import { RECENT_MS } from '../../shared/outside'
import type { Housekeeper } from '../housekeeping'
import { HousekeepingOffError } from '../housekeeping/types'
import { judgeWaiting } from '../housekeeping/waiting'
import { stmt } from '../store/db'
import type { SessionRef } from '../store/scans'
import {
  getExternalSession, ownRunIds, setAppStates, setWaitingJudgment, touchFiled, upsertExternalSession, waitingDue,
} from '../store/external'
import { observeAppTitles, type TitleChange } from '../store/sessionTitles'
import { getSetting, setSetting } from '../store/settings'
import type { BackgroundJob, Provider } from '../../shared/types'
import {
  inBatches, noteSessionChange, OBSERVE_PER_SCAN, observeFiledRuns, observeOwnRuns, observeTrackedSessions, refreshJobs, watchedLastTurn,
  type OrbitHold, type ScanChanges,
} from './observe'
import { scanSessionUsage } from '../cost/scan'
import { scanSessionTickets } from '../tickets/scan'
import type { AppState, AppTitles, OutsideSession, SessionSource } from './sources/types'
import { inTempFolder, tempRoots } from './folders'

/** The first scan (no cursor yet) lists sessions active this recently. */
export const FIRST_SCAN_WINDOW_MS = 30 * 24 * 3_600_000
/** While a window is open, the watcher scans this often (and whenever a window gains focus). */
export const SCAN_INTERVAL_MS = 60_000
/** A write to a watched record folder scans its provider this long after the last write of a burst. */
export const WATCH_DEBOUNCE_MS = 250
/**
 * Per provider and listing version: the newest activity (epoch ms) any scan has listed, never past a listing's start;
 * the next scan lists from there. A new version (see SessionSource.listingVersion) starts without a cursor.
 */
export const cursorKey = (provider: Provider, listingVersion = 1): string =>
  listingVersion === 1 ? `outside.cursor.${provider}` : `outside.cursor.${provider}.v${listingVersion}`
/** Per provider: the byte offset its app's log of session names (SessionSource.appTitles) is read from next. */
export const appTitlesKey = (provider: Provider): string => `${provider}.index.offset`
/** At most this many housekeeping waiting checks per pass, newest records first. */
export const WAITING_PER_SCAN = 10
/** The store loop yields to the event loop after this many listed sessions. */
export const STORE_BATCH = 50

/**
 * Watches a folder tree and calls back on any change, and with the error a watch that fails once started reports (EMFILE,
 * say); read only. One that cannot start throws.
 */
export type FolderWatch = (dir: string, onChange: () => void, onError: (err: Error) => void) => { close(): void }

/** fs.watch over the whole tree (FSEvents on macOS); never keeps the process alive. */
const watchTree: FolderWatch = (dir, onChange, onError) => fsWatch(dir, { recursive: true, persistent: false }, () => onChange()).on('error', onError)

/** Watches one file and calls back on any change to it, and with the error a watch that fails once started reports; read only. */
export type FileWatch = (file: string, onChange: () => void, onError: (err: Error) => void) => { close(): void }

/**
 * fs.watch on the file's folder, not recursively, calling back only for that file's name: a file created after the
 * watch starts, or replaced, is still followed. Never keeps the process alive.
 */
const watchInFolder: FileWatch = (file, onChange, onError) => {
  const name = basename(file)
  return fsWatch(dirname(file), { persistent: false }, (_event, changed) => {
    if (changed !== null && String(changed) === name) onChange()
  }).on('error', onError)
}

/** Which row data a scan pass changed (WatcherDeps.onRowDataChange): at least one is true. */
export interface RowDataChange {
  tickets: boolean
  costs: boolean
}

export interface WatcherDeps {
  /**
   * One per provider: how its sessions are listed, which folders mean they changed, its app state and archived
   * check, its records and its cursor rule. A provider with no source is never scanned.
   */
  sources: SessionSource[]
  /** The housekeeper for waiting checks, read per scan (null: housekeeping off). */
  housekeeper: () => Housekeeper | null
  /** Runs one housekeeping call in the shared model-call slots (HousekeeperJobs.limited). Default: unlimited. */
  limit?: <T>(fn: () => Promise<T>) => Promise<T>
  /** New rows landed, or a tracked session moved (told as soon as its record was read). */
  onChange: () => void
  /**
   * What rows carry from their records changed, saying which: a session's Linear tickets (a new one, or a state) or
   * its cost (more tokens used, a record replaced or forgotten, or read through). Told once per scan pass however many
   * of them changed, after a tracked session's onChange, never in its place: a moved session reaches the board without
   * waiting on these reads. A working agent moves its cost on every pass, so the caller may hold cost-only changes back.
   */
  onRowDataChange?: (changed: RowDataChange) => void
  /** A session's RemoteTrigger results changed what Orbit knows of the Claude cloud routines (told after onRowDataChange). */
  onRoutinesChange?: () => void
  /** A session's artifact calls changed what Orbit knows of the Claude artifacts published (told after onRoutinesChange). */
  onArtifactsChange?: () => void
  /**
   * A scan pass finished (every minute, on focus, and when a watched session folder changed), with the app state it read
   * for each provider it scanned (one whose read failed, or that has none, is absent), and whether every provider's
   * sessions have been read this launch (readAll). Must not block.
   */
  onScanned?: (appStates: ReadonlyMap<Provider, Map<string, AppState>>, readAll: boolean) => void
  /**
   * The names Orbit shows for these sessions changed because their app named them ('changed'), or the app now shows
   * the rename Orbit pushed ('landed'). Called at most once per scan, with every such session, before onChange.
   */
  onTitleChange?: (changes: TitleChange[]) => void
  /** An observed run changed (new turns, status, or what its record shows). */
  onRunChange?: () => void
  /**
   * Orbit's own hold on a run's session (the supervisor's): a session Orbit drives is read for what happens there while
   * no process of Orbit's holds it. Absent: such sessions read as held, so none reads as continued elsewhere.
   */
  orbitHold?: (runId: string) => OrbitHold
  /** Another process holds a session Orbit's own idle process still holds: Orbit's is stopped once its jobs end. */
  releaseWhenIdle?: (runId: string) => void
  /** A session Orbit drove was continued in another process: what waits to go to it through Orbit is dropped. */
  continuedElsewhere?: (runId: string) => void
  /**
   * Whether anything shows sessions (a window, the menu bar); with nothing, interval ticks and record writes scan nothing.
   * Default: always.
   */
  shown?: () => boolean
  now?: () => number
  log?: (message: string) => void
  setInterval?: (fn: () => void, ms: number) => NodeJS.Timeout
  clearInterval?: (timer: NodeJS.Timeout) => void
  /** Default: fs.watch, recursive. */
  watch?: FolderWatch
  /** Default: fs.watch on the file's folder, not recursive, for that file's name only. */
  watchFile?: FileWatch
  setTimeout?: (fn: () => void, ms: number) => NodeJS.Timeout
  clearTimeout?: (timer: NodeJS.Timeout) => void
}

/** Why a folder is one no person works in (a temp folder), or null. */
const excludedFolder = (folder: string, roots: string[]): string | null => (inTempFolder(folder, roots) ? 'temp folder' : null)

/**
 * Why a listed session is not one Chad started by hand outside Orbit, or null when it is: a session of an Orbit run
 * (its native ref is among `orbitRefs`, orbitNativeRefs), one its source excluded (automation, or a thread Orbit
 * created), a temp folder, or a scheduled task's.
 */
export function exclusionReason(s: OutsideSession, orbitRefs: ReadonlySet<string>, roots: string[] = tempRoots()): string | null {
  if (orbitRefs.has(s.nativeRef)) return 'orbit run'
  if (s.excluded) return s.excluded
  const folderReason = s.folder ? excludedFolder(s.folder, roots) : null
  if (folderReason) return folderReason
  if (s.scheduled) return 'scheduled task'
  return null
}

/**
 * What one source's read phase of a scan gathered: its app state, its app's names read from `from` on (undefined: it
 * has no such log, or the read failed), which of its rows are archived, and its listing.
 */
interface SourceRead {
  source: SessionSource
  appState: Map<string, AppState> | undefined
  appTitles: { from: number; read: AppTitles } | undefined
  archived: Set<string>
  cursor: number | null
  listStart: number
  listing: { sessions: OutsideSession[] } | { error: unknown }
}

/**
 * Every Orbit run's provider session id, and the Tasks session's: loaded once per listing, so excluding Orbit's own
 * sessions is a lookup.
 */
export function orbitNativeRefs(db: DatabaseSync): Set<string> {
  const rows = stmt(
    db,
    'SELECT native_ref FROM runs WHERE native_ref IS NOT NULL UNION ALL SELECT native_ref FROM for_you_session',
  ).all() as { native_ref: string }[]
  return new Set(rows.map((r) => r.native_ref))
}

/**
 * Notices sessions started outside Orbit and records them as 'new' for Chad to file or dismiss; it never files. Each
 * scan lists every provider since its cursor (the last 30 days on the first scan), drops Orbit's own and automated
 * sessions and stores the rest. A 'new' row whose session became Orbit's own, excluded or
 * archived is removed; filed and dismissed rows are never touched. Then sessions Orbit drives are read between its
 * turns (observeOwnRuns) and filed runs Orbit only observes are refreshed from their records (observeFiledRuns). Then,
 * off the scan's path, a tracked session whose last turn completed is judged for whether it waits on Chad
 * (judgeWaitingPass), and a filed one Orbit only observes too. Overlapping scans fold into the one in flight.
 */
export class SessionWatcher {
  private inFlight: Promise<number> | null = null
  /** Every source's provider: what a scan with no providers named covers. */
  private readonly allProviders: ReadonlySet<Provider>
  private inFlightProviders: ReadonlySet<Provider>
  private timer: NodeJS.Timeout | null = null
  /** Providers whose folders changed while a scan was in flight: scanned again once it ends. */
  private queued = new Set<Provider>()
  private watches: { close(): void }[] = []
  private debounce = new Map<Provider, NodeJS.Timeout>()
  private judging: Promise<void> | null = null
  private used = new Set<Housekeeper>()
  private disposed = false
  /** The last failure logged per provider's listing, per run or session read, and per provider's app titles read. */
  private lastError = new Map<Provider, string>()
  private lastRunError = new Map<string, string>()
  private lastTitlesError = new Map<Provider, string>()
  /** The providers listed this launch, and how many scans in a row each other one's listing has failed (readAll). */
  private listedOnce = new Set<Provider>()
  private failedInARow = new Map<Provider, number>()
  /**
   * Sessions Orbit drives not yet read this launch: each is read once whatever its listing says, so turns written
   * while Orbit was closed are seen. Filled at the first scan.
   */
  private ownUnread: Set<string> | null = null
  private readonly now: () => number
  private readonly log: (message: string) => void

  constructor(
    private db: DatabaseSync,
    private deps: WatcherDeps,
  ) {
    this.now = deps.now ?? Date.now
    this.log = deps.log ?? console.warn
    this.allProviders = new Set(deps.sources.map((s) => s.provider))
    this.inFlightProviders = this.allProviders
  }

  /** Scans now (while anything shows sessions: shown) and every SCAN_INTERVAL_MS after. */
  start(): void {
    if (this.timer || this.disposed) return
    const tick = () => {
      if (this.deps.shown?.() ?? true) void this.scan()
    }
    this.timer = (this.deps.setInterval ?? setInterval)(tick, SCAN_INTERVAL_MS)
    this.timer.unref?.()
    tick()
  }

  stop(): void {
    if (this.timer) (this.deps.clearInterval ?? clearInterval)(this.timer)
    this.timer = null
    for (const w of this.watches) w.close()
    this.watches = []
    for (const t of this.debounce.values()) (this.deps.clearTimeout ?? clearTimeout)(t)
    this.debounce.clear()
  }

  /**
   * Scans a provider as soon as its records change, so the board follows a session within a moment instead of at the
   * next interval: every source's folders() and its app titles file are watched, each one's writes are gathered for
   * WATCH_DEBOUNCE_MS, then only that source's provider is scanned (when a window is open). One that cannot be watched
   * (a missing folder), or whose watch fails later (EMFILE), is logged and left to the interval. Read only.
   */
  watchFolders(): void {
    if (this.disposed) return
    const watch = this.deps.watch ?? watchTree
    const watchFile = this.deps.watchFile ?? watchInFolder
    for (const { provider, folders, appTitles } of this.deps.sources) {
      const targets = [
        ...folders().map((path) => ({ path, start: watch })),
        ...(appTitles ? [{ path: appTitles.file(), start: watchFile }] : []),
      ]
      for (const { path, start } of targets) {
        const failed = (err: unknown) => this.log(`[orbit] watching ${path} failed; ${provider} sessions update each minute: ${errorMessage(err)}`)
        try {
          this.watches.push(start(path, () => this.changed(provider), failed))
        } catch (err) {
          failed(err)
        }
      }
    }
  }

  private changed(provider: Provider): void {
    const set = this.deps.setTimeout ?? setTimeout
    const clear = this.deps.clearTimeout ?? clearTimeout
    const pending = this.debounce.get(provider)
    if (pending) clear(pending)
    const timer = set(() => {
      this.debounce.delete(provider)
      if (this.disposed || !(this.deps.shown?.() ?? true)) return
      // A write landing while a scan runs may be missed by it: scan that provider again once it ends.
      if (this.inFlight) this.queued.add(provider)
      else void this.scan(new Set([provider]))
    }, WATCH_DEBOUNCE_MS)
    timer.unref?.()
    this.debounce.set(provider, timer)
  }

  /** Stops scanning and every housekeeping call in flight. For quit. */
  dispose(): void {
    this.disposed = true
    this.stop()
    for (const hk of this.used) hk.dispose?.()
  }

  /**
   * Lists and records outside sessions; resolves to how many new rows it stored (0 when the scan failed, which is
   * logged: the interval and focus callers never see a rejection). Single-flight: a call while a scan runs gets that
   * scan, and any provider it does not cover is scanned once it ends.
   */
  scan(providers: ReadonlySet<Provider> = this.allProviders): Promise<number> {
    if (this.inFlight) {
      for (const p of providers) if (!this.inFlightProviders.has(p)) this.queued.add(p)
      return this.inFlight
    }
    this.inFlightProviders = providers
    this.inFlight = this.runScan(providers)
      .catch((err: unknown) => {
        const why = `[orbit] scanning outside sessions failed: ${errorMessage(err)}`
        for (const provider of providers) this.lastError.set(provider, why)
        this.log(why)
        return 0
      })
      .finally(() => {
        this.inFlight = null
        const again = this.queued
        this.queued = new Set()
        if (again.size > 0 && !this.disposed) void this.scan(again)
      })
    return this.inFlight
  }

  /** Join a pass covering every hours source before a weekly snapshot. A failed listing leaves the snapshot pending. */
  async discoverForHours(providers: ReadonlySet<Provider>): Promise<boolean> {
    if (!providers.size) return true
    if (this.inFlight && [...providers].some((provider) => !this.inFlightProviders.has(provider))) {
      // The next pass covers all the requested providers, even if their file watches keep queuing narrower scans.
      for (const provider of providers) this.queued.add(provider)
      await this.inFlight
    }
    if (this.disposed) return false
    await this.scan(providers)
    return !this.disposed && [...providers].every((provider) => !this.lastError.has(provider))
  }

  /**
   * Reads what `sessions`' records used up to now, outside the passes (one bounded read, after any usage scan under
   * way: scanSessionUsage), so a session's own figure (session_cost) has the turn it is in; the cards hear of it as of a
   * pass's. What it could read is kept either way; it then rejects, saying why, when its figure is short of the records:
   * a record lookup, a subagent listing, a record's read or a commit failed (each logged as a pass logs it), or Orbit
   * quit before it finished.
   */
  async readUsage(sessions: readonly SessionRef[]): Promise<void> {
    const failures: string[] = []
    if (!this.disposed) {
      const opts = { log: this.log, stopped: () => this.disposed, sessions, failed: (why: string) => void failures.push(why) }
      const changed = await scanSessionUsage(this.db, this.deps.sources, opts)
      if (changed && !this.disposed) this.deps.onRowDataChange?.({ tickets: false, costs: true })
    }
    if (this.disposed) failures.push('Orbit quit before it finished reading')
    if (failures.length) throw new Error(failures.join('; '))
  }

  /** Resolves once the waiting checks the last scan started have been tried. */
  waitingSettled(): Promise<void> {
    return this.judging ?? Promise.resolve()
  }

  /**
   * Whether every provider's sessions have been read this launch: each listed once, or failing on two scans in a row. A
   * provider not installed or signed out never lists, and its sessions stay as an earlier launch last read them; one
   * failure alone, or a scan of other providers, reads nothing of it.
   */
  private readAll(): boolean {
    return [...this.allProviders].every((p) => this.listedOnce.has(p) || (this.failedInARow.get(p) ?? 0) >= 2)
  }

  /** Lists and observes only `providers`; the watched-folder path scans just the provider whose records changed. */
  private async runScan(providers: ReadonlySet<Provider>): Promise<number> {
    if (this.disposed) return 0
    // A row stored before an Orbit run took its session (the run's id arrived after a scan) is Orbit's own.
    let removed = Number(
      stmt(
        this.db,
        "DELETE FROM external_sessions WHERE state = 'new' AND native_ref IN (SELECT native_ref FROM runs WHERE native_ref IS NOT NULL)",
      ).run().changes,
    )
    const sources = this.deps.sources.filter((source) => providers.has(source.provider))
    // Every source's reads (app state, archived check, listing) run at once; the store is written only once all are in,
    // in a fixed order: app states, then archived removals, then each source's listing in source order.
    const reads = await Promise.all(sources.map((source) => this.readSource(source)))
    // Each source's app state moves the board too (focused, waiting on Chad); its listing read titles and flags from it.
    let appChanged = false
    for (const { source, appState } of reads) {
      if (appState && setAppStates(this.db, source.provider, appState)) appChanged = true
    }
    for (const { source, archived } of reads) {
      for (const ref of archived) removed += this.removeNew(source.provider, ref)
    }
    const roots = tempRoots()
    removed += this.removeExcludedFolders(roots)
    const listed = new Set<Provider>()
    let created = 0
    for (const { source, cursor, listStart, listing } of reads) {
      const { provider } = source
      if ('error' in listing) {
        // Logged once per distinct failure, so a missing CLI does not log every minute; the cursor stays.
        this.logOnce(this.lastError, provider, `[orbit] listing outside ${provider} sessions failed: ${errorMessage(listing.error)}`)
        this.failedInARow.set(provider, (this.failedInARow.get(provider) ?? 0) + 1)
        continue
      }
      const { sessions } = listing
      this.lastError.delete(provider)
      this.failedInARow.delete(provider)
      this.listedOnce.add(provider)
      listed.add(provider)
      if (this.disposed) return created
      // Loaded once per listing: excluding Orbit's sessions is then pure computation.
      const orbitRefs = orbitNativeRefs(this.db)
      for (const [i, s] of sessions.entries()) {
        if (i > 0 && i % STORE_BATCH === 0) {
          await yieldToEventLoop()
          if (this.disposed) return created
        }
        const reason = exclusionReason(s, orbitRefs, roots)
        if (reason) {
          // A filed session is an Orbit run's: its listed activity tells observation whether to read it again.
          if (reason === 'orbit run') touchFiled(this.db, s.provider, s.nativeRef, s.lastActivityAt)
          removed += this.removeNew(s.provider, s.nativeRef)
          continue
        }
        const row = upsertExternalSession(this.db, s)
        if (row.created) created++
      }
      // The newest activity listed, excluded sessions included, capped by the source's own rule at the listing's
      // start; never backwards.
      const newest = Math.min(
        sessions.reduce((max, s) => Math.max(max, s.lastActivityAt), 0),
        source.cursorCap(listStart),
      )
      if (newest > (cursor ?? 0)) setSetting(this.db, cursorKey(provider, source.listingVersion), String(newest))
    }
    // A session listed for the first time this scan had no row when the app states were applied above: they are applied
    // again, so it starts with what its app says (waiting on Chad, focused) rather than a scan later.
    if (created > 0) for (const { source, appState } of reads) if (appState) setAppStates(this.db, source.provider, appState)
    // After the listings, so a session listed for the first time this scan is one Orbit lists. Told once for the scan:
    // a first read of a whole log can name dozens of sessions at once.
    const titled = reads.flatMap((read) => this.observeAppTitles(read))
    if (titled.length > 0) this.deps.onTitleChange?.(titled)
    if (created > 0 || removed > 0 || appChanged || titled.length > 0) this.deps.onChange()
    // Each source's app state, by native ref, so a queued turn ending carries the app's summary of the latest turn.
    const appStates = new Map(reads.flatMap(({ source, appState }) => (appState ? [[source.provider, appState] as const] : [])))
    await this.observe(listed, sources, appStates)
    // Once observation stored each record, completed last turns are judged off the scan's path.
    this.judging ??= this.judgeWaitingPass()
      .catch((err: unknown) => this.log(`[orbit] judging whether outside sessions wait on you failed: ${errorMessage(err)}`))
      .finally(() => (this.judging = null))
    // What rows carry from their records, each read forward from where its scan last read it and failing alone: the
    // Linear tickets sessions created, the cloud routines they saw and the Claude artifacts they published, then the
    // tokens they used (what each card says its work cost). Told once for tickets and costs, routines and artifacts
    // each on their own. Each ends where it is once the watcher is disposed (Orbit quits), between sessions or records.
    const opts = { log: this.log, stopped: () => this.disposed }
    const records = await this.readRowData('tickets', () => scanSessionTickets(this.db, sources, opts), { tickets: false, routines: false, artifacts: false })
    const costs = await this.readRowData('usage', () => scanSessionUsage(this.db, sources, opts), false)
    const { tickets, routines, artifacts } = records
    if (!this.disposed && (tickets || costs)) this.deps.onRowDataChange?.({ tickets, costs })
    if (!this.disposed && routines) this.deps.onRoutinesChange?.()
    if (!this.disposed && artifacts) this.deps.onArtifactsChange?.()
    if (!this.disposed) this.deps.onScanned?.(appStates, this.readAll())
    return created
  }

  /**
   * One source's read phase of a scan, writing nothing: its app state, which of its 'new' rows (every one, newest
   * first) its archived check says are archived now (archiving need not bump a session's activity), and its listing
   * since its cursor. A failed app state or archived check is logged and reads as none; a failed listing is returned.
   */
  private async readSource(source: SessionSource): Promise<SourceRead> {
    const stored = Number(getSetting(this.db, cursorKey(source.provider, source.listingVersion)))
    const cursor = Number.isFinite(stored) && stored > 0 ? stored : null
    const refs = source.archived
      ? (
          stmt(this.db, "SELECT native_ref FROM external_sessions WHERE provider = ? AND state = 'new' ORDER BY last_activity_at DESC, id").all(
            source.provider,
          ) as { native_ref: string }[]
        ).map((r) => r.native_ref)
      : []
    const appState = await this.readAppState(source)
    const appTitles = await this.readAppTitles(source)
    const archived = await this.readArchived(source, refs, appState)
    // When this listing starts: a write landing while it runs may be missed by it (its file was stat'd before),
    // so the cursor never passes this time and the next listing finds that write.
    const listStart = this.now()
    const since = cursor ?? listStart - FIRST_SCAN_WINDOW_MS
    try {
      return { source, appState, appTitles, archived, cursor, listStart, listing: { sessions: await source.list(since, { appState }) } }
    } catch (error) {
      return { source, appState, appTitles, archived, cursor, listStart, listing: { error } }
    }
  }

  /**
   * Refreshes filed outside runs Orbit only observes from their records (observeFiledRuns); read only. Records of the
   * providers `listed` this scan are read only when their listed activity moved. Tells onRunChange when a run changed,
   * and onChange when a tracked session did.
   */
  private async observe(listed: ReadonlySet<Provider>, sources: SessionSource[], appStates: ReadonlyMap<Provider, Map<string, AppState>>): Promise<void> {
    if (this.disposed) return
    const readers = new Map(sources.map((source) => [source.provider, source]))
    const deps = {
      // Only the scanned sources' providers are observed, so each record is read through its own source.
      readHistory: (provider: Provider, nativeRef: string) => readers.get(provider)!.readHistory(nativeRef),
      refreshJobs: (provider: Provider, nativeRef: string, jobs: readonly BackgroundJob[]) => {
        const refresh = readers.get(provider)?.refreshJobs
        return refresh ? refresh(nativeRef, jobs) : Promise.resolve([...jobs])
      },
      // The sessions whose record this scan reads: their jobs come with that read, not again from refreshJobs.
      read: new Set<string>(),
      listed,
      providers: new Set(readers.keys()),
      appStates,
      ...(this.deps.orbitHold ? { orbitHold: this.deps.orbitHold } : {}),
      ...(this.deps.releaseWhenIdle ? { releaseWhenIdle: this.deps.releaseWhenIdle } : {}),
      ...(this.deps.continuedElsewhere ? { continuedElsewhere: this.deps.continuedElsewhere } : {}),
      // Logged once per distinct failure per run or session, so an unreadable record does not log every minute.
      log: (id: string, message: string) => this.logOnce(this.lastRunError, id, message),
    }
    // Sessions Orbit drives come first: one continued elsewhere is observed from then, and read again below as such.
    this.ownUnread ??= new Set(ownRunIds(this.db, OBSERVE_PER_SCAN))
    const own = await observeOwnRuns(this.db, { ...deps, readOnce: this.ownUnread }, () => this.disposed)
    const filed = await observeFiledRuns(this.db, deps, () => this.disposed)
    const changes = {
      runs: own || filed,
      // Sessions not filed are tracked on the board by their own record.
      tracked: await observeTrackedSessions(this.db, deps, () => this.disposed),
    }
    // Background jobs move on in their own records (a subagent's transcript), which the session's record never shows:
    // each still running whose record this scan did not read is read again, so the board and thread view follow it.
    await refreshJobs(this.db, deps, changes, () => this.disposed)
    this.announce(changes)
  }

  /**
   * One of the scans that read row data from session records, unless disposed: what it changed, `none` when disposed.
   * A failure is logged and reads as `none` (no change), so the other scan still runs and the next pass tries again.
   */
  private async readRowData<T>(what: string, scan: () => Promise<T>, none: T): Promise<T> {
    if (this.disposed) return none
    try {
      return await scan()
    } catch (err) {
      this.log(`[orbit] reading session ${what} failed: ${errorMessage(err)}`)
      return none
    }
  }

  /** One broadcast for runs, and one for tracked sessions. */
  private announce(changes: ScanChanges): void {
    if (changes.runs) this.deps.onRunChange?.()
    if (changes.tracked) this.deps.onChange()
  }

  /** Deletes the session's row when it is still 'new' (Chad has not filed or dismissed it); 1 when it did. */
  private removeNew(provider: Provider, nativeRef: string): number {
    const sql = "DELETE FROM external_sessions WHERE provider = ? AND native_ref = ? AND state = 'new'"
    return Number(stmt(this.db, sql).run(provider, nativeRef).changes)
  }

  /** The source's app state for this scan; undefined when it has none or it is unreadable (logged). */
  private async readAppState(source: SessionSource): Promise<Map<string, AppState> | undefined> {
    if (!source.appState) return undefined
    try {
      return await source.appState()
    } catch (err) {
      this.log(`[orbit] reading ${source.provider} app state failed: ${errorMessage(err)}`)
      return undefined
    }
  }

  /**
   * The source's app names from its stored offset on; undefined when it keeps no such log, or the read failed (logged
   * once per distinct failure; the next scan reads again from the same offset).
   */
  private async readAppTitles(source: SessionSource): Promise<SourceRead['appTitles']> {
    if (!source.appTitles) return undefined
    const { provider } = source
    const stored = Number(getSetting(this.db, appTitlesKey(provider)))
    const from = Number.isInteger(stored) && stored > 0 ? stored : 0
    try {
      const read = await source.appTitles.read(from)
      this.lastTitlesError.delete(provider)
      return { from, read }
    } catch (err) {
      this.logOnce(this.lastTitlesError, provider, `[orbit] reading ${provider} app titles failed: ${errorMessage(err)}`)
      return undefined
    }
  }

  /**
   * Hands every name the source's app shows for a session (its app state's titles, then its log of names, which is
   * newer) to observeAppTitles. The log's offset moves on once its names are in. Returns the sessions whose names
   * changed or landed.
   */
  private observeAppTitles({ source, appState, appTitles }: SourceRead): TitleChange[] {
    const { provider } = source
    const titles = new Map<string, string>()
    for (const [ref, s] of appState ?? []) if (s.title) titles.set(ref, s.title)
    if (appTitles) {
      const { malformed, titles: logged } = appTitles.read
      if (malformed > 0) this.log(`[orbit] skipped ${malformed} unreadable lines of ${provider} app titles`)
      for (const [ref, title] of logged) titles.set(ref, title)
    }
    const changes = observeAppTitles(this.db, provider, titles)
    if (appTitles && appTitles.read.next !== appTitles.from) setSetting(this.db, appTitlesKey(provider), String(appTitles.read.next))
    return changes
  }

  /** Logs `message` unless it is the last one logged under `key` in `last`: a failure repeating every scan logs once. */
  private logOnce<K>(last: Map<K, string>, key: K, message: string): void {
    if (last.get(key) !== message) this.log(message)
    last.set(key, message)
  }

  /**
   * Removes 'new' rows stored in a folder Orbit excludes (one of its temp folders): a row stored before
   * a folder was excluded is never listed again once the cursor passes it.
   */
  private removeExcludedFolders(roots: string[]): number {
    const rows = stmt(this.db, "SELECT provider, native_ref, folder FROM external_sessions WHERE state = 'new' AND folder IS NOT NULL").all() as {
      provider: Provider
      native_ref: string
      folder: string
    }[]
    let removed = 0
    for (const r of rows) {
      if (excludedFolder(r.folder, roots)) removed += this.removeNew(r.provider, r.native_ref)
    }
    return removed
  }

  /**
   * Which of these refs the source's archived check says are archived now, given the app state this scan read; none when
   * it has no check, or it failed (logged).
   */
  private async readArchived(source: SessionSource, refs: string[], appState: Map<string, AppState> | undefined): Promise<Set<string>> {
    if (!source.archived || !refs.length) return new Set()
    try {
      return await source.archived(refs, appState)
    } catch (err) {
      this.log(`[orbit] checking archived ${source.provider} sessions failed: ${errorMessage(err)}`)
      return new Set()
    }
  }

  /**
   * This pass's housekeeper, each call run in the shared model-call slots (deps.limit); null while housekeeping is off
   * or once disposed. The one it wraps is disposed with the watcher.
   */
  private limitedHousekeeper(): Housekeeper | null {
    if (!this.deps.housekeeper() || this.disposed) return null
    const limit = this.deps.limit ?? ((fn) => fn())
    // The setting is read again once a slot is free, for every call (a retry too): a switch made while a call waited
    // for its slot holds, and with housekeeping off by then nothing is sent (HousekeepingOffError).
    return {
      run: (task, input) =>
        limit(() => {
          const hk = this.disposed ? null : this.deps.housekeeper()
          if (!hk) throw new HousekeepingOffError()
          this.used.add(hk)
          return hk.run(task, input)
        }),
    }
  }

  /**
   * Whether each judged session's completed last turn waits on Chad (waitingDue: tracked, or filed and observed): a
   * question or choice written as text, which no question card records. The newest records not judged yet (a tracked
   * one within RECENT_MS, as Recent holds no longer), at most WAITING_PER_SCAN a pass, a few at a time, each judged once
   * per record activity. The final message is read again from the record here, so observation never waits on a model call, no
   * message text is kept, and a record read before a quit is still judged after it. A judgment is stored only while
   * the session still shows that record; a record that moved on is left to the next pass. A failed read or call is
   * logged and stored as not waiting, so only a later record is tried again; one cut short by quitting stores nothing.
   * Housekeeping is read again for each call, so switching it off or changing provider mid-pass
   * takes effect at once: a session whose call finds it off is left unjudged (still due).
   */
  private async judgeWaitingPass(): Promise<void> {
    const hk = this.limitedHousekeeper()
    if (!hk) return
    const due = waitingDue(this.db, this.now() - RECENT_MS, WAITING_PER_SCAN)
    const changes: ScanChanges = { runs: false, tracked: false }
    await inBatches(due, () => this.disposed, async (s) => {
      let waits = false
      try {
        const history = (await this.deps.sources.find((source) => source.provider === s.provider)?.readHistory(s.nativeRef)) ?? null
        const activity = history?.lastActivityAt ? Date.parse(history.lastActivityAt) : null
        // The record moved on since observation stored it: the next pass judges the newer one.
        if (activity !== null && activity > s.recordActivityAt) return
        // Settled as not waiting below, so say why: a question in it would otherwise go unseen without a trace.
        if (activity !== s.recordActivityAt) {
          this.log(`[orbit] outside session ${s.id}: its record could not be read as stored, so it is not judged for whether it waits on you`)
        }
        // Only a completed last turn that said something is asked about; anything else is settled as not waiting.
        const last = activity === s.recordActivityAt && watchedLastTurn(history) === 'completed' ? history!.turns.at(-1) : undefined
        const final = last?.assistantFinal
        if (final?.trim()) waits = await judgeWaiting(hk, final)
      } catch (err) {
        // Housekeeping went off before the call was sent: the session stays due, unjudged.
        if (err instanceof HousekeepingOffError) return
        if (!this.disposed) this.log(`[orbit] judging whether outside session ${s.id} waits on you failed: ${errorMessage(err)}`)
      }
      if (this.disposed) return
      // Broadcast under the run it is filed under now: Chad may have filed it while it was judged.
      if (setWaitingJudgment(this.db, s.id, s.recordActivityAt, waits) && waits) {
        noteSessionChange(changes, getExternalSession(this.db, s.id)?.runId ?? null)
      }
    })
    // One broadcast for the pass, however many sessions turned out to wait.
    this.announce(changes)
  }
}
