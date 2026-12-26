import { watch as fsWatch } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import { RECENT_MS } from '../../shared/outside'
import type { Housekeeper } from '../housekeeping'
import { HousekeepingOffError } from '../housekeeping/types'
import type { ContextualReplies } from '../housekeeping/contextualReplies'
import { assessWaiting, type TurnAssessment } from '../housekeeping/waiting'
import { rolloutTurnMarker } from '../providers/codex/rollout'
import { isCompressedRecord, recordRevision } from './thread/tail'
import { refsOfSessions } from '../store/runs'
import { stmt, transaction } from '../store/sqlite'
import type { SessionRef } from '../store/scans'
import {
  canJudgeWaiting, getExternalSession, ownRunIds, setAppStates, setWaitingJudgment, touchFiled, upsertExternalSession, waitingDue,
} from '../store/external'
import { observeAppTitles, type TitleChange } from '../store/sessionTitles'
import { getSetting, setSetting } from '../store/settings'
import type { BackgroundJob, Provider } from '../../shared/types'
import {
  inBatches, noteSessionChange, OBSERVE_PER_SCAN, observeFiledRuns, observeOwnRuns, observeTrackedSessions, refreshJobs, watchedLastTurn,
  RecordChangedError, type OrbitHold, type ScanChanges,
} from './observe'
import { scanSessionUsage } from '../cost/scan'
import { scanSessionTickets } from '../tickets/scan'
import type { ProviderHistory } from '../providers/types'
import { recordLookupsForPass, type RecordLookups } from './sources/records'
import type { AppState, AppTitles, OutsideSession, SessionRecordLookup, SessionSource } from './sources/types'
import { inTempFolder, tempRoots } from './folders'
import type { SettingKey } from '../../shared/settingKeys'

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
export const cursorKey = (provider: Provider, listingVersion = 1): SettingKey =>
  listingVersion === 1 ? `outside.cursor.${provider}` : `outside.cursor.${provider}.v${listingVersion}`
/** Per provider: the byte offset its app's log of session names (SessionSource.appTitles) is read from next. */
export const appTitlesKey = (provider: Provider): SettingKey => `${provider}.index.offset`
/** Last native ref reconciled by a provider that checks archives in batches. */
const archiveCursorKey = (provider: Provider): SettingKey => `outside.archiveCursor.${provider}`
type ArchiveRow = { native_ref: string; id: string }
interface ArchiveCheck {
  confirmed: ReadonlySet<string>
  page?: ArchiveRow[]
}
interface WaitingEvidence {
  history: ProviderHistory | null
  identified: boolean
  revision?: string
  recordStillCurrent?(): Promise<boolean>
}

/** A waiting read gets only the verified completed turn when the source supports it. */
async function waitingEvidence(
  source: SessionSource, lookup: SessionRecordLookup, nativeRef: string, turnId: string | undefined,
  suggest: boolean, signal: AbortSignal, known: CodexRevision | undefined, compressed: () => void,
): Promise<WaitingEvidence | undefined> {
  if (source.readLatestTurn) {
    if (!turnId) return
    const root = lookup.root?.()
    const path = await lookup.find(nativeRef)
    if (!path || lookup.root?.() !== root) return
    if (isCompressedRecord(path)) {
      compressed()
      return
    }
    const revision = await recordRevision(path)
    if (!revision) return
    const recordStillCurrent = async () => await recordRevision(path) === revision && lookup.root?.() === root
    const cached = known?.path === path && known.revision === revision ? known.marker : undefined
    const marker = cached ?? await rolloutTurnMarker(path)
    if (!marker?.completed || marker.turnId !== turnId || !await recordStillCurrent()) return
    const history = await source.readLatestTurn(nativeRef, turnId, signal)
    if (!history || !await recordStillCurrent()) return
    return { history, identified: true, revision, recordStillCurrent }
  }

  const path = suggest ? await lookup.find(nativeRef).catch(() => null) : null
  const before = await recordRevision(path)
  const history = await source.readHistory(nativeRef)
  const revision = before && await recordRevision(path) === before ? before : undefined
  return { history, identified: !!revision || !!(before && turnId), revision }
}

/** At most this many relisted Codex rollout revisions are kept across scans. */
const CODEX_REVISIONS_MAX = OBSERVE_PER_SCAN * 2
type CodexRevision = { path: string; revision: string; marker?: Awaited<ReturnType<typeof rolloutTurnMarker>> }

/** At most this many housekeeping waiting checks per pass, newest records first. */
export const WAITING_PER_SCAN = 10
/** The store loop yields to the event loop after this many listed sessions. */
export const STORE_BATCH = 50

/**
 * Watches a folder tree and calls back on any change, and with the error a watch that fails once started reports (EMFILE,
 * say); read only. One that cannot start throws.
 */
export type FolderWatch = (dir: string, onChange: (file?: string) => void, onError: (err: Error) => void) => { close(): void }

/** fs.watch over the whole tree (FSEvents on macOS); never keeps the process alive. */
const watchTree: FolderWatch = (dir, onChange, onError) => fsWatch(dir, { recursive: true, persistent: false }, (_, file) => onChange(file ?? undefined)).on('error', onError)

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
  replies?: ContextualReplies
  /** Runs one housekeeping call in the shared model-call slots (HousekeeperJobs.limited). Default: unlimited. */
  limit?: <T>(fn: () => Promise<T>) => Promise<T>
  /** New rows landed, or a tracked session moved (told as soon as its record was read). */
  onChange: (outsideIds?: string[], sourcesChanged?: boolean) => void
  /**
   * What rows carry from their records changed, saying which: a session's Linear tickets (a new one, or a state) or
   * its cost (more tokens used, a record replaced or forgotten, or read through). Told once per scan pass however many
   * of them changed, after a tracked session's onChange, never in its place: a moved session reaches the board without
   * waiting on these reads. A working agent moves its cost on every pass, so the caller may hold cost-only changes back.
   */
  onRowDataChange?: (changed: RowDataChange, sessions: SessionRef[]) => void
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
  onTitleChange?: (changes: TitleChange[], rows: ReturnType<typeof refsOfSessions>) => void
  /** An observed run changed (new turns, status, or what its record shows). */
  onRunChange?: (ids: string[]) => void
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
  /** Copilot usage is only for the visible app. Other providers also feed background managed runs. */
  usageVisible?: () => boolean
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
  archive: ArchiveCheck | undefined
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
  private pendingFiles = new Set<string>()
  private queuedFiles: Set<string> | undefined
  private partial = false
  private watches: { close(): void }[] = []
  private debounce = new Map<Provider, NodeJS.Timeout>()
  private codexRevisions = new Map<string, CodexRevision>()
  private judging: Promise<void> | null = null
  private waitingStop = new AbortController()
  // Compressed records cannot provide a verified turn tail. Retry without a
  // timer in a later scan, or immediately on a provider-home or turn change.
  private readonly compressedTurns = new Map<string, { root?: string; turn?: string; at: number; checked: number }>()
  private waitingAfter?: { recordActivityAt: number; id: string }
  private used = new Set<Housekeeper>()
  private disposed = false
  /** The last failure logged per provider's listing, per run or session read, and per provider's app titles read. */
  private lastError = new Map<Provider, string>()
  private missingAppState = new Set<Provider>()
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
    this.waitingStop.abort()
    this.waitingStop = new AbortController()
    if (this.timer) (this.deps.clearInterval ?? clearInterval)(this.timer)
    this.timer = null
    for (const w of this.watches) w.close()
    this.watches = []
    for (const t of this.debounce.values()) (this.deps.clearTimeout ?? clearTimeout)(t)
    this.debounce.clear()
    this.pendingFiles.clear()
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
          this.watches.push(start(path, (file?: string) => this.changed(provider, file ? join(path, file) : ''), failed))
        } catch (err) {
          failed(err)
        }
      }
    }
  }

  private changed(provider: Provider, path: string): void {
    // An unnamed event requires a full scan, even in a burst with named writes.
    if (provider === 'claude') this.pendingFiles.add(path)
    const set = this.deps.setTimeout ?? setTimeout
    const clear = this.deps.clearTimeout ?? clearTimeout
    const pending = this.debounce.get(provider)
    if (pending) clear(pending)
    const timer = set(() => {
      this.debounce.delete(provider)
      const files = provider === 'claude' && !this.pendingFiles.has('') && this.listedOnce.has(provider) ? this.pendingFiles : undefined
      if (provider === 'claude') this.pendingFiles = new Set()
      if (this.disposed || !(this.deps.shown?.() ?? true)) return
      if (!this.inFlight) {
        const providers = new Set([provider])
        if (files) void this.startScan(providers, files)
        else void this.scan(providers)
        return
      }
      // Writes during a scan belong to the next pass. A queued full scan always wins.
      if (provider === 'claude') {
        if (!this.queued.has(provider)) this.queuedFiles = files
        else if (!files) this.queuedFiles = undefined
        else for (const file of files) this.queuedFiles?.add(file)
      }
      this.queued.add(provider)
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
      for (const p of providers) {
        if (!this.inFlightProviders.has(p) || (this.partial && p === 'claude')) this.queueFull(p)
      }
      return this.inFlight
    }
    return this.startScan(providers)
  }

  private queueFull(provider: Provider) {
    if (provider === 'claude') this.queuedFiles = undefined
    this.queued.add(provider)
  }

  private startScan(providers: ReadonlySet<Provider>, files?: ReadonlySet<string>): Promise<number> {
    this.inFlightProviders = providers
    this.partial = !!files
    this.inFlight = this.runScan(providers, files)
      .catch((err: unknown) => {
        const why = `[orbit] scanning outside sessions failed: ${errorMessage(err)}`
        for (const provider of providers) this.lastError.set(provider, why)
        this.log(why)
        return 0
      })
      .finally(() => {
        this.inFlight = null
        const again = this.queued
        const files = this.queuedFiles
        this.queued = new Set()
        this.queuedFiles = undefined
        if (again.size > 0 && !this.disposed) void this.startScan(again, files)
      })
    return this.inFlight
  }

  /** The Agents button needs a complete pass started after the click, even mid-scan. The current
   * pass starts its queued successor before its promise settles, so concurrent clicks join that successor. */
  async refreshAll(): Promise<void> {
    if (this.inFlight) {
      for (const provider of this.allProviders) this.queueFull(provider)
      await this.inFlight
    }
    if (this.disposed) return
    await this.scan()
    const failed = new Set([...this.lastError.keys(), ...this.missingAppState])
    if (failed.size) throw new Error(`Could not refresh sessions for ${[...failed].join(', ')}.`)
  }

  /** Join a pass covering every hours source before backfilling the two rolling periods. */
  async discoverForHours(providers: ReadonlySet<Provider>): Promise<boolean> {
    if (!providers.size) return true
    // Join an initial listing, then rely on the regular watcher's latest result.
    const sources = [...providers]
    if (sources.every((p) => this.listedOnce.has(p))) {
      await this.inFlight
    } else {
      if (this.inFlight && sources.some((p) => !this.inFlightProviders.has(p))) {
        // Queue the full set so narrower file watches cannot leave a source out.
        for (const provider of providers) this.queueFull(provider)
        await this.inFlight
      }
      if (this.disposed) return false
      await this.scan(providers)
    }
    return !this.disposed && sources.every((p) => !this.lastError.has(p))
  }

  /**
   * Reads what `sessions`' records used up to now, outside the passes (one bounded read, after any usage scan under
   * way: scanSessionUsage), so a session's own figure (session_cost) has the turn it is in; the cards hear of it as of a
   * pass's. What it could read is kept either way; it then rejects, saying why, when its figure is short of the records:
   * a record lookup, a subagent listing, a record's read or a commit failed (each logged as a pass logs it), or Orbit
   * quit before it finished.
   */
  async readUsage(sessions: readonly SessionRef[], automatic?: { releasedCopilot?: { nativeRef: string; profile: string } }): Promise<void> {
    const failures: string[] = []
    if (!this.disposed) {
      const updated: SessionRef[] = []
      const stopped = () => this.disposed || (!!automatic && this.deps.usageVisible?.() === false)
      const opts = { ...automatic, log: this.log, stopped, updated, sessions, failed: (why: string) => void failures.push(why) }
      const changed = await scanSessionUsage(this.db, this.deps.sources, opts)
      if (changed && !this.disposed) this.deps.onRowDataChange?.({ tickets: false, costs: true }, updated)
    }
    if (this.disposed) failures.push('Orbit quit before it finished reading')
    if (failures.length) throw new Error(failures.join('; '))
  }

  /** A CLI or terminal release can write a shutdown receipt without another run event.
   * Leave it due across hiding or quitting, even if the immediate scan never starts. */
  async refreshCopilot(nativeRef: string, releasedProfile?: string): Promise<void> {
    if (releasedProfile === undefined && this.deps.usageVisible?.() === false) return
    const releasedCopilot = releasedProfile === undefined ? undefined : { nativeRef, profile: releasedProfile }
    await this.readUsage([{ provider: 'copilot', nativeRef }], { releasedCopilot }).catch(() => {})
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
  private async runScan(providers: ReadonlySet<Provider>, files?: ReadonlySet<string>): Promise<number> {
    if (this.disposed) return 0
    // A row stored before an Orbit run took its session (the run's id arrived after a scan) is Orbit's own.
    let removed = Number(
      stmt(
        this.db,
        "DELETE FROM external_sessions WHERE state = 'new' AND native_ref IN (SELECT native_ref FROM runs WHERE native_ref IS NOT NULL)",
      ).run().changes,
    )
    const sources = this.deps.sources.filter((source) => providers.has(source.provider))
    const recordLookups = recordLookupsForPass()
    // Every source's reads (app state, archived check, listing) run at once; the store is written only once all are in,
    // in a fixed order: app states, then archived removals, then each source's listing in source order.
    const reads = await Promise.all(sources.map((source) => this.readSource(source, recordLookups, source.provider === 'claude' ? files : undefined)))
    if (this.disposed) return 0
    // Each source's app state moves the board too (focused, waiting on Chad); its listing read titles and flags from it.
    const updated: SessionRef[] = []
    for (const { source, appState } of reads) {
      if (!appState) {
        if (source.appState) this.missingAppState.add(source.provider)
        continue
      }
      this.missingAppState.delete(source.provider)
      const refs: string[] = []
      setAppStates(this.db, source.provider, appState, refs)
      for (const nativeRef of refs) updated.push({ provider: source.provider, nativeRef })
    }
    for (const { source, archive } of reads) {
      if (!archive) continue
      const { provider } = source
      const { page, confirmed } = archive
      if (!page) {
        for (const ref of confirmed) removed += this.removeNew(provider, ref)
        continue
      }
      const next = page.at(-1)!.native_ref
      if (!confirmed.size && getSetting(this.db, archiveCursorKey(provider)) === next) continue
      // A session may have been filed, dismissed or recreated while the provider was reading it.
      removed += transaction(this.db, () => {
        const remove = stmt(this.db, "DELETE FROM external_sessions WHERE id = ? AND provider = ? AND native_ref = ? AND state = 'new'")
        let count = 0
        for (const { id, native_ref } of page) {
          if (confirmed.has(native_ref)) count += Number(remove.run(id, provider, native_ref).changes)
        }
        setSetting(this.db, archiveCursorKey(provider), next)
        return count
      })
    }
    const roots = tempRoots()
    removed += this.removeExcludedFolders(roots)
    const listed = new Set<Provider>()
    const relistedCodex = new Set<string>()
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
      // A record-only source such as Copilot never lists sessions and needs no run scan.
      const orbitRefs = sessions.length ? orbitNativeRefs(this.db) : new Set<string>()
      let failed = false
      for (let i = 0; i < sessions.length; i += STORE_BATCH) {
        if (i > 0) {
          await yieldToEventLoop()
          if (this.disposed) return created
        }
        transaction(this.db, () => {
          for (const s of sessions.slice(i, i + STORE_BATCH)) {
            // A filed row may take several writes. Roll back just that row and retry the listing next scan.
            this.db.exec('SAVEPOINT listed_row')
            try {
              const reason = exclusionReason(s, orbitRefs, roots)
              if (s.provider === 'codex' && (!reason || reason === 'orbit run')) relistedCodex.add(s.nativeRef)
              if (reason) {
                if (reason === 'orbit run' && touchFiled(this.db, s)) updated.push(s)
                removed += this.removeNew(s.provider, s.nativeRef)
              } else {
                const row = upsertExternalSession(this.db, s)
                if (row.created) created++
                if (row.parentChanged) updated.push(s)
              }
            } catch (err) {
              this.db.exec('ROLLBACK TO listed_row')
              failed = true
              this.log(`[orbit] storing outside ${provider} session failed: ${errorMessage(err)}`)
            } finally {
              this.db.exec('RELEASE listed_row')
            }
          }
        })
      }
      // Only a complete listing can advance the cursor past a missed file event.
      if (failed || (provider === 'claude' && files)) continue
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
    const titleRows = refsOfSessions(this.db, titled)
    if (titled.length > 0) this.deps.onTitleChange?.(titled, titleRows)
    const { runs, outside } = refsOfSessions(this.db, updated)
    if (runs.size) this.deps.onRunChange?.([...runs])
    // New and removed parents can change links on either list. Bulk removal returns only a count.
    if (created || removed) this.deps.onChange()
    else if (updated.length || titled.length) {
      for (const id of titleRows.outside) outside.add(id)
      // Desktop attachment and title changes can also change a todo's source link.
      this.deps.onChange([...outside], true)
    }
    // Each source's app state, by native ref, so a queued turn ending carries the app's summary of the latest turn.
    const appStates = new Map(reads.flatMap(({ source, appState }) => (appState ? [[source.provider, appState] as const] : [])))
    await this.observe(listed, sources, appStates, relistedCodex, recordLookups)
    // Once observation stored each record, completed last turns are judged off the scan's path.
    this.judging ??= this.judgeWaitingPass(recordLookups)
      .catch((err: unknown) => this.log(`[orbit] judging whether outside sessions wait on you failed: ${errorMessage(err)}`))
      .finally(() => (this.judging = null))
    // What rows carry from their records, each read forward from where its scan last read it and failing alone: the
    // Linear tickets sessions created, the cloud routines they saw and the Claude artifacts they published, then the
    // tokens they used (what each card says its work cost). Told once for tickets and costs, routines and artifacts
    // each on their own. Each ends where it is once the watcher is disposed (Orbit quits), between sessions or records.
    const rowData: SessionRef[] = []
    const opts = { log: this.log, stopped: () => this.disposed, updated: rowData, recordLookups }
    const records = await this.readRowData('tickets', () => scanSessionTickets(this.db, sources, opts), { tickets: false, routines: false, artifacts: false })
    const costs = await this.readRowData('usage', () => scanSessionUsage(this.db, sources, {
      ...opts, copilotVisible: this.deps.usageVisible,
    }), false)
    const { tickets, routines, artifacts } = records
    if (!this.disposed && (tickets || costs || rowData.length)) this.deps.onRowDataChange?.({ tickets, costs }, rowData)
    if (!this.disposed && routines) this.deps.onRoutinesChange?.()
    if (!this.disposed && artifacts) this.deps.onArtifactsChange?.()
    if (!this.disposed) this.deps.onScanned?.(appStates, this.readAll())
    return created
  }

  /**
   * One source's read phase: its app state, archived new rows and listing since its cursor. Archiving need not bump
   * activity. A failed app state or archive check is logged and reads as none. A failed listing is returned.
   */
  private async readSource(source: SessionSource, recordLookups: RecordLookups, changed?: ReadonlySet<string>): Promise<SourceRead> {
    const stored = Number(getSetting(this.db, cursorKey(source.provider, source.listingVersion)))
    const cursor = Number.isFinite(stored) && stored > 0 ? stored : null
    const appState = await this.readAppState(source, changed)
    const appTitles = await this.readAppTitles(source)
    const archive = await this.readArchived(source, appState)
    // When this listing starts: a write landing while it runs may be missed by it (its file was stat'd before),
    // so the cursor never passes this time and the next listing finds that write.
    const listStart = this.now()
    const since = cursor ?? listStart - FIRST_SCAN_WINDOW_MS
    const result = { source, appState, appTitles, archive, cursor, listStart }
    try {
      const sessions = await source.list(since, {
        appState, ...(changed && { changed }), ...(source.recordLookup && { recordLookup: recordLookups(source) }),
      })
      return { ...result, listing: { sessions } }
    } catch (error) {
      return { ...result, listing: { error } }
    }
  }

  /**
   * Refreshes filed outside runs Orbit only observes from their records (observeFiledRuns); read only. Records of the
   * providers `listed` this scan are read only when their listed activity moved. Tells onRunChange when a run changed,
   * and onChange when a tracked session did.
   */
  private async observe(
    listed: ReadonlySet<Provider>, sources: SessionSource[], appStates: ReadonlyMap<Provider, Map<string, AppState>>,
    relistedCodex: ReadonlySet<string>, recordLookups: RecordLookups,
  ): Promise<void> {
    if (this.disposed) return
    const readers = new Map(sources.map((source) => [source.provider, source]))
    const revisions = new Map<string, CodexRevision | undefined>()
    const revisionOf = async (provider: Provider, ref: string, reading = false) => {
      // A retry may have fallen behind the listing cursor. Fence every actual
      // scoped history read, but only probe quiet records that were relisted.
      if (provider !== 'codex' || (!reading && !relistedCodex.has(ref))) return
      if (!revisions.has(ref)) {
        const path = await recordLookups(readers.get(provider)!).find(ref).catch(() => null)
        const revision = path ? await recordRevision(path) : undefined
        const previous = this.codexRevisions.get(ref)
        const observed = path && revision
          ? previous?.revision === revision && previous.path === path
            ? previous
            : { path, revision, marker: await rolloutTurnMarker(path).catch(() => undefined) }
          : undefined
        revisions.set(ref, observed)
      }
      return revisions.get(ref)
    }
    const remember = (ref: string, observed: CodexRevision) => {
      this.codexRevisions.delete(ref)
      this.codexRevisions.set(ref, observed)
      if (this.codexRevisions.size > CODEX_REVISIONS_MAX) this.codexRevisions.delete(this.codexRevisions.keys().next().value!)
    }
    const changes: ScanChanges = { runs: new Set(), tracked: new Set() }
    const deps = {
      changes,
      // Only the scanned sources' providers are observed, so each record is read through its own source.
      readHistory: async (provider: Provider, nativeRef: string, through?: string | number) => {
        const source = readers.get(provider)!
        const lookup = recordLookups(source)
        const home = lookup.root?.()
        const observed = await revisionOf(provider, nativeRef, home !== undefined)
        const history = await source.readHistory(nativeRef, through)
        if (home !== undefined && ((observed && await recordRevision(observed.path) !== observed.revision) || lookup.root?.() !== home)) {
          throw new RecordChangedError('the rollout changed while its history was read')
        }
        const marker = observed?.marker
        // The app-server can lag a stable rollout. A mismatched completion must
        // stay due even after the listing cursor has passed this thread.
        if (observed) {
          const sameTurn = !marker?.turnId || history?.turns.at(-1)?.turnId === marker.turnId
          const completed = watchedLastTurn(history) === 'completed'
          if (home !== undefined && marker?.completed && (!sameTurn || !completed)) {
            // Another rollout may have superseded this plain file without removing it.
            // Refresh the path for the next read. Never commit a head checked against a different file.
            await lookup.find(nativeRef, true).catch(() => null)
            throw new RecordChangedError('the rollout completion and read history disagree')
          }
          if (history && sameTurn && (!marker?.completed || completed)) remember(nativeRef, observed)
        }
        return history
      },
      recordMoved: async (provider: Provider, nativeRef: string) => {
        const observed = await revisionOf(provider, nativeRef)
        if (!observed) return false
        const previous = this.codexRevisions.get(nativeRef)
        if (previous?.revision === observed.revision && previous.path === observed.path) return false
        if (observed.path === previous?.path && observed.marker && observed.marker.key === previous.marker?.key) {
          remember(nativeRef, observed)
          return false
        }
        return true
      },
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
    await observeOwnRuns(this.db, { ...deps, readOnce: this.ownUnread }, () => this.disposed)
    await observeFiledRuns(this.db, deps, () => this.disposed)
    await observeTrackedSessions(this.db, deps, () => this.disposed)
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
    if (changes.runs.size) this.deps.onRunChange?.([...changes.runs])
    if (changes.tracked.size) this.deps.onChange([...changes.tracked])
  }

  /** Deletes the session's row when it is still 'new' (Chad has not filed or dismissed it); 1 when it did. */
  private removeNew(provider: Provider, nativeRef: string): number {
    const sql = "DELETE FROM external_sessions WHERE provider = ? AND native_ref = ? AND state = 'new'"
    return Number(stmt(this.db, sql).run(provider, nativeRef).changes)
  }

  /** The source's app state for this scan; undefined when it has none or it is unreadable (logged). */
  private async readAppState(source: SessionSource, changed?: ReadonlySet<string>): Promise<Map<string, AppState> | undefined> {
    if (!source.appState) return undefined
    try {
      return await source.appState(changed)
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

  /** Reads one bounded archive page where supported. A failed check leaves the cursor where it was. */
  private async readArchived(source: SessionSource, appState: Map<string, AppState> | undefined): Promise<ArchiveCheck | undefined> {
    if (!source.archived) return
    const { provider, archiveBatchSize } = source
    try {
      if (archiveBatchSize === undefined) {
        const rows = stmt(this.db, "SELECT native_ref FROM external_sessions WHERE provider = ? AND state = 'new' ORDER BY last_activity_at DESC, id")
          .all(provider) as { native_ref: string }[]
        if (rows.length) return { confirmed: await source.archived(rows.map((r) => r.native_ref), appState) }
        return
      }
      // Native refs are stable even when activity reorders the board. Seek past the last ref even if its row went away.
      const select = stmt(this.db, `SELECT native_ref, id FROM external_sessions
        WHERE provider = ? AND state = 'new' AND native_ref > ? ORDER BY native_ref LIMIT ?`)
      const after = getSetting(this.db, archiveCursorKey(provider)) ?? ''
      let page = select.all(provider, after, archiveBatchSize) as ArchiveRow[]
      if (!page.length && after) page = select.all(provider, '', archiveBatchSize) as ArchiveRow[]
      if (page.length) return { page, confirmed: await source.archived(page.map((r) => r.native_ref), appState) }
    } catch (err) {
      this.log(`[orbit] checking archived ${provider} sessions failed: ${errorMessage(err)}`)
    }
  }

  /**
   * Whether each judged session's completed last turn waits on Chad (waitingDue: tracked, or filed and observed): a
   * question or choice written as text, which no question card records. The newest records not judged yet (a tracked
   * one within RECENT_MS, as Recent holds no longer), at most WAITING_PER_SCAN a pass, a few at a time, each judged once
   * per record activity. The last turn is read again here so observation never waits on a model call and a record read
   * before a quit is still judged after it. A judgment is stored only while
   * the session still shows that record. Codex also verifies the turn boundary against its rollout before reading the
   * exact turn from the app-server. Missing or changed evidence leaves it due. Other providers keep their usual
   * history read and settle an unreadable record as not waiting.
   */
  private async judgeWaitingPass(recordLookups: RecordLookups): Promise<void> {
    if (!this.deps.housekeeper() || this.disposed) return
    const limit = this.deps.limit ?? ((fn) => fn())
    const replies = this.deps.replies
    const signal = this.waitingStop.signal
    const since = this.now() - RECENT_MS
    let due = waitingDue(this.db, since, WAITING_PER_SCAN, this.waitingAfter)
    if (this.waitingAfter && !due.length) due = waitingDue(this.db, since, WAITING_PER_SCAN)
    let deferred = 0
    const changes: ScanChanges = { runs: new Set(), tracked: new Set() }
    await inBatches(due, () => this.disposed || signal.aborted, async (s) => {
      const source = this.deps.sources.find((source) => source.provider === s.provider)
      const latest = source?.readLatestTurn
      const scopeAtRead = latest ? replies?.scope() : undefined
      const housekeeperAtRead = latest && !scopeAtRead ? this.deps.housekeeper() : undefined
      const scopeStillCurrent = () => !signal.aborted && !this.disposed &&
        (scopeAtRead ? !!scopeAtRead.housekeeper && replies?.scope() === scopeAtRead
          : !latest || (!!housekeeperAtRead && this.deps.housekeeper() === housekeeperAtRead))
      let assessment: TurnAssessment | undefined
      let answer: string | undefined
      let evidence: WaitingEvidence | undefined
      let canKeepReply = () => false
      let verified = false
      if (latest) deferred++
      try {
        if (!scopeStillCurrent()) return
        if (source) {
          const lookup = recordLookups(source)
          const root = lookup.root?.()
          const now = this.now()
          const prior = this.compressedTurns.get(s.id)
          if (latest && prior && prior.root === root && prior.turn === s.turnId && prior.at === s.recordActivityAt &&
              now >= prior.checked && now - prior.checked < 5 * 60_000) return
          this.compressedTurns.delete(s.id)
          evidence = await waitingEvidence(source, lookup, s.nativeRef, s.turnId, replies?.enabled() === true, signal,
            this.codexRevisions.get(s.nativeRef), () => {
              this.compressedTurns.set(s.id, { root, turn: s.turnId, at: s.recordActivityAt, checked: now })
              if (this.compressedTurns.size > CODEX_REVISIONS_MAX) this.compressedTurns.delete(this.compressedTurns.keys().next().value!)
            })
        } else evidence = { history: null, identified: false }
        if (!evidence || !scopeStillCurrent()) return
        const { history } = evidence
        const activity = history?.lastActivityAt ? Date.parse(history.lastActivityAt) : null
        if (activity !== null && activity > s.recordActivityAt) return
        const last = activity === s.recordActivityAt && watchedLastTurn(history) === 'completed' ? history!.turns.at(-1) : undefined
        // The same activity second can cover a newer turn than the one selected by waitingDue.
        if (s.turnId !== undefined && history && (last?.turnId !== s.turnId || activity !== s.recordActivityAt)) return
        if (activity !== s.recordActivityAt) {
          this.log(`[orbit] outside session ${s.id}: its record could not be read as stored, so it is not judged for whether it waits on you`)
        }
        verified = true
        const final = last?.assistantFinal
        const { recordStillCurrent, identified } = evidence
        if (final?.trim()) {
          answer = final
          assessment = await limit(async () => {
            const scope = replies?.scope()
            const hk = scope ? scope.housekeeper : this.deps.housekeeper()
            const current = () => scopeStillCurrent() && (scope ? replies?.scope() === scope : this.deps.housekeeper() === hk) &&
              canJudgeWaiting(this.db, s.id)
            if (!hk || (recordStillCurrent && !await recordStillCurrent()) || !current()) throw new HousekeepingOffError()
            this.used.add(hk)
            const replyRevision = replies?.revision
            canKeepReply = () => identified && current() && replies?.enabled() === true && replies.revision === replyRevision
            return assessWaiting(hk, final, last?.steeredText ?? last?.userText, { current, suggest: canKeepReply })
          })
        }
      } catch (err) {
        if (err instanceof HousekeepingOffError || !scopeStillCurrent()) return
        this.log(`[orbit] judging whether outside session ${s.id} waits on you failed: ${errorMessage(err)}`)
        if (latest && !verified) return
      }
      if ((evidence?.recordStillCurrent && !await evidence.recordStillCurrent()) || !scopeStillCurrent()) return
      // Broadcast under the run it is filed under now: Chad may have filed it while it was judged.
      const waits = assessment?.waiting ?? false
      if (!setWaitingJudgment(this.db, s.id, s.recordActivityAt, waits, s.turnId)) return
      if (latest) deferred--
      const ref = { type: 'outside', id: s.id } as const
      replies?.forget(ref)
      const reply = canKeepReply() ? assessment?.reply : null
      if (answer && reply) replies?.keep(ref, { recordRevision: evidence?.revision, turnId: s.turnId }, answer, reply)
      if (waits || reply) {
        noteSessionChange(changes, s.id, getExternalSession(this.db, s.id)?.runId ?? null)
      }
    })
    // A full batch with deferred Codex checks must not strand older eligible sessions behind it.
    this.waitingAfter = due.length === WAITING_PER_SCAN && deferred > 0 ? due.at(-1) : undefined
    // A reply also refreshes the thread when the waiting flag stays false.
    this.announce(changes)
  }
}
