import type { Stats } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../../shared/errors'
import type { Provider } from '../../../shared/types'
import { stmt, transaction } from '../../store/sqlite'
import {
  forgetScans,
  keepScans,
  requeueUnreadScans,
  type Scan,
  scanCandidates,
  scannedPaths,
  type ScanTable,
  scansOf,
  type SessionRef,
  setScan,
} from '../../store/scans'
import { getSetting, setSetting } from '../../store/settings'
import { exists, isMissing } from '../../fsErrors'
import { isInside, realOrResolved } from '../../paths'
import { COMPRESSED_SUFFIX, isCompressedRecord, readLinesFrom, streamCompressedLines } from '../thread/tail'
import type { SessionRecordLookup, SessionSource } from './types'
import type { SettingKey } from '../../../shared/settingKeys'

export type RecordLookups = (source: SessionSource) => SessionRecordLookup

/** Share each provider's lazy record discovery across the readers of this pass. */
export function recordLookupsForPass(): RecordLookups {
  const lookups = new Map<SessionSource, SessionRecordLookup>()
  return (source) => {
    let lookup = lookups.get(source)
    if (!lookup) {
      lookup = source.recordLookup?.() ?? { find: (ref) => source.recordPath(ref) }
      lookups.set(source, lookup)
    }
    return lookup
  }
}

/** A session's records as a scan of them finds them (sessionRecords). */
interface LocatedRecord {
  path: string
  stats: Stats | null
  blocked?: boolean
}

interface SessionRecords {
  /**
   * Its own record (the source's recordPath) then its subagents' (subRecords), each where it is (recordOnDisk) with its
   * size and mtime, read in parallel (null when they cannot be had: the read then finds out why); [] when it has none
   * yet, or none could be found.
   */
  records: LocatedRecord[]
  /** Paths a scan read before and keeps though they were not listed now: the subagent records a failed listing had. */
  kept: string[]
}

/**
 * The records one scan (`what` it reads them for, as its log names it) reads for a session, read only. A subagent
 * listing that fails is told to `failed` (why, as the log says it) and keeps the paths the scan read before (`scanned`,
 * besides an empty-path mark); a record lookup that fails is told and finds none.
 */
async function sessionRecords(
  source: SessionSource,
  lookup: SessionRecordLookup,
  root: string | undefined,
  nativeRef: string,
  scanned: Iterable<string>,
  failed: (why: string) => void,
  what: string,
): Promise<SessionRecords> {
  const { provider } = source
  let paths: string[]
  let kept: string[] = []
  try {
    const own = await lookup.find(nativeRef)
    paths = own ? [own] : []
    if (own && source.subRecords) {
      try {
        paths.push(...(await source.subRecords(own, nativeRef)))
      } catch (err) {
        failed(`listing the subagent records of ${provider} session ${nativeRef} failed: ${errorMessage(err)}`)
        kept = [...scanned].filter((p) => p !== '')
      }
    }
  } catch (err) {
    failed(`reading ${what} from ${provider} session ${nativeRef} failed: ${errorMessage(err)}`)
    paths = []
  }
  // Copilot validates the real session directory. The configured home can still use a macOS alias such as /var.
  const scope = root !== undefined && provider === 'copilot' && paths.some(path => !isInside(root, path))
    ? await realOrResolved(root) : root
  const scoped = scope === undefined ? paths : paths.filter(path => isInside(scope, path))
  if (scoped.length < paths.length) {
    failed(`a record for ${provider} session ${nativeRef} was outside its provider home`)
    kept = [...scanned].filter((p) => p !== '')
  }
  const found = await Promise.all(scoped.map(locateRecord))
  // Two listed paths may be one file once found (a plain path listed beside the compressed record it became).
  const seen = new Set<string>()
  const records = found.filter((r) => !seen.has(r.path) && seen.add(r.path))
  return { records, kept }
}

/**
 * A listed record where it is on disk, with its size and mtime: the path itself when it exists, else the same path
 * compressed (COMPRESSED_SUFFIX) when that exists, else the path as given, with neither. Codex lists a thread by the
 * `.jsonl` path its state keeps even once it compressed the rollout to `.jsonl.zst`.
 */
export async function recordOnDisk(path: string): Promise<{ path: string; size: number | null; mtimeMs: number | null }> {
  const record = await locateRecord(path)
  return { path: record.path, size: record.stats?.size ?? null, mtimeMs: record.stats?.mtimeMs ?? null }
}

async function locateRecord(path: string): Promise<LocatedRecord> {
  for (const at of [path, path + COMPRESSED_SUFFIX]) {
    try {
      return { path: at, stats: await stat(at) }
    } catch (err) {
      if (!isMissing(err)) return { path, stats: null, blocked: true }
    }
  }
  return { path, stats: null }
}

/** The reader state also identifies a Codex rollout before its next append. Older offsets lack that stamp. */
interface RecordStamp {
  file: string
  size: number
  mtime: number
  ctime: number
}
type StampedReaderState = NonNullable<Scan['state']> & { rollout?: RecordStamp }
const recordStamp = ({ dev, ino, birthtimeMs, size, mtimeMs, ctimeMs }: Stats): RecordStamp =>
  ({ file: `${dev}:${ino}:${birthtimeMs}`, size, mtime: mtimeMs, ctime: ctimeMs })

/** A growing plain rollout can keep the bytes we read. A replaced, shortened or moved record cannot. */
function sameRecord(before: RecordStamp, now: RecordStamp, compressed: boolean): boolean {
  return before.file === now.file &&
    ((now.size === before.size && now.mtime === before.mtime && now.ctime === before.ctime) ||
      (!compressed && now.size > before.size))
}

async function recordStillCurrent(path: string, before: RecordStamp, allowGrowth: boolean): Promise<boolean> {
  const now = await stat(path).catch(() => null)
  return !!now && (allowGrowth || before.size === now.size) && sameRecord(before, recordStamp(now), isCompressedRecord(path))
}

/** A scan left to be read again next pass (scanned_at 0): cut short, held, or deferred. */
const leftToReadAgain = (scan: Scan): boolean => scan.scannedAt === 0

/**
 * A compressed record's scan says nothing is left to read: it was read to its end (past its start, and not left to be
 * read again) since its file was last written (`mtimeMs`; its size on disk is never where it was read to).
 */
const readThrough = (prior: Scan | undefined, mtimeMs: number | null): boolean =>
  prior !== undefined && prior.scannedTo > 0 && !leftToReadAgain(prior) && mtimeMs !== null && mtimeMs <= prior.scannedAt

/** One forward read of a record (readForward). */
export interface ForwardRead {
  /**
   * Where the read started: 0 when the record was shorter than where it was read to (replaced), so read from its start,
   * and always for a compressed record.
   */
  from: number
  /** Where the next read starts: past the last whole line, or past the window when a single line is longer than it. */
  next: number
  /** More was left past the window. */
  cut: boolean
  /** How many bytes it took (decompressed, for a compressed record). */
  bytes: number
}

/**
 * A record read forward from `from`, whole lines only, each fed to the reader `open(start)` makes once the read knows
 * where it starts, which comes back with the read; null when the record does not exist. A record shorter than `from` was
 * replaced and is read from its start. A plain record is read at most `window` bytes, and a single line longer than the
 * window is passed over rather than read forever. A compressed record (isCompressedRecord) is never written again, so it
 * is streamed from its start (whatever `from`) to its end in one read whatever the window, never held whole, its last
 * line whole though no newline ends it; `stopped` ends that read early, cut short.
 */
export async function readForward<R extends { feed(text: string, offset: number): void }>(
  path: string,
  from: number,
  window: number,
  open: (start: number) => R,
  stopped?: () => boolean,
): Promise<(ForwardRead & { reader: R }) | null> {
  if (isCompressedRecord(path)) {
    const reader = open(0)
    const read = await streamCompressedLines(path, (line) => reader.feed(line.text, line.offset), stopped)
    return read && { from: 0, next: read.next, cut: read.cut, bytes: read.next, reader }
  }
  let read = await readLinesFrom(path, from, window)
  if (read && read.size < from) read = await readLinesFrom(path, (from = 0), window)
  if (!read) return null
  const reader = open(from)
  for (const line of read.lines) reader.feed(line.text, line.offset)
  const left = read.size - from
  const stuck = read.lines.length === 0 && read.size - read.next > window
  return { from, next: stuck ? read.next + window : read.next, cut: left > window, bytes: Math.min(window, left), reader }
}

/** What one read of a record (RecordScanner.read) found, and where the next read starts. */
export interface RecordRead<T> {
  next: number
  /** Read it again next pass: cut short by the step, held, or deferred. */
  again: boolean
  /** How many bytes it took from disk, against the pass's budget. */
  bytes: number
  /** The reader's state at `next`. */
  state?: Scan['state']
  found: T
}

/** The caller's knobs on a pass; each scan has its own defaults (RecordScanner). */
export interface ScanOptions {
  /** A watcher pass can share rollouts with observation and both record scans. */
  recordLookups?: RecordLookups
  /** Sessions whose visible row data changed, including tickets linked to a different session. */
  updated?: SessionRef[]
  limit?: number
  now?: () => number
  log?: (message: string) => void
  readBytes?: number
  passBytes?: number
  /** True once the pass must end (Orbit quits): asked before each session, each record read and each commit. */
  stopped?: () => boolean
  /**
   * Read these sessions now (of the scan's providers), whatever their activity says, in place of the candidates: a
   * session asking for its own figure up to now (session_cost). Each is looked at however the budget stands, a record
   * it does not cover left to be read again (its sum so far), so none reads as read through while it is not.
   */
  sessions?: readonly SessionRef[]
  /**
   * Told each failure the pass logs, as its log says it (without the `[orbit]` tag): a record lookup, a subagent
   * listing, a record's read, a session's commit. A read of named sessions uses it to know its figure is short of what
   * the records hold, which the scans alone do not say: a failed read is marked read where it was.
   */
  failed?: (why: string) => void
}

/** One forward scan of session records (scanRecords): where it keeps its offsets, its defaults, and its two steps. */
export interface RecordScanner<T> {
  /** Recheck a background scan's visibility and provider budget just before lookup. */
  eligible?(session: SessionRef): boolean
  table: ScanTable
  /** What it reads records for, as its log names it. */
  what: string
  /** The providers whose sessions it reads. */
  providers: readonly Provider[]
  /** Sessions per pass, bytes per read (a step), bytes per pass: what ScanOptions leaves out. */
  limit: number
  readBytes: number
  passBytes: number
  /**
   * Reads one of a session's records forward from where its scan (`prior`; none: never read, or to be read from its
   * start) left it, at most `step` bytes unless it widens, which it may only while `room` (what the pass's budget has
   * left; Infinity before the pass's first read) covers; a compressed record to its end unless `stopped` ends the read.
   * Null when the record does not exist.
   */
  read(
    session: SessionRef,
    path: string,
    prior: Scan | undefined,
    pass: { step: number; room: number; now: () => number; stopped: () => boolean },
  ): Promise<RecordRead<T> | null>
  /**
   * Stores what a session's reads found, in the transaction that writes its scans, after them (so a row can reference
   * its record's scan) and after the scans of records no longer listed went (`dropped`: how many, the empty-path mark
   * not counted). True when anything a row shows changed.
   */
  commit(session: SessionRef, finds: { path: string; found: T }[], pass: { at: number; dropped: number }): boolean
}

/** The setting saying a scan's table was put back in line for compressed records (requeueForCompressedRecords). */
export const compressedRequeueKey = (table: ScanTable): SettingKey => `scan.${table}.compressed`

/**
 * Once per scan: Codex sessions whose scans in `table` found nothing before Orbit read compressed records are put back
 * in line without their moving (requeueUnreadScans), so an idle session whose rollouts are all compressed, or whose
 * subagent was listed by a plain path only its compressed record is left at, is read now. Before, the first had only an
 * empty-path mark, and the second a scan at offset 0, both marked read, which a scan never takes up again by itself.
 * Each scan does its own table, so one whose table fails leaves the other's to go on.
 */
async function requeueForCompressedRecords(db: DatabaseSync, table: ScanTable): Promise<void> {
  const key = compressedRequeueKey(table)
  if (getSetting(db, key) !== null) return
  // A rollout read part way, then compressed before Orbit read compressed records, kept its offset under a path that is
  // gone: put back in line too, its usage kept until the compressed record read from its start replaces it.
  const gone = (await Promise.all(scannedPaths(db, table, 'codex').map(async (path) => ((await exists(path)) ? null : path)))).filter(
    (path): path is string => path !== null,
  )
  transaction(db, () => {
    requeueUnreadScans(db, table, 'codex', gone)
    setSetting(db, key, '1')
  })
}

/**
 * One pass of a forward scan over the records of the sessions that moved since it last read them (scanCandidates on
 * its table), most recently active first, or of the sessions named (ScanOptions.sessions), for the providers of
 * `sources` it reads, after requeueForCompressedRecords.
 * A session's records are its own and its subagents' (sessionRecords), each read forward from its own offset. A record
 * whose size is its offset (nothing new) is not opened, whatever the budget has left. A compressed record
 * (isCompressedRecord) is read whole from its start, and not opened again until its file is written again
 * (readThrough). One with more to read, or not read because the pass's remaining budget did not cover a step, is read
 * again next pass (scanned_at 0). One gone since it was listed, or whose read failed (logged, and told to
 * ScanOptions.failed as every failure below is), is marked read where it was. Subagent records that cannot be listed keep their offsets, marked read now, and are read once the session moves
 * and they can be listed, but for one found compressed now, which is read as it is. A session with no record (yet), or
 * none found, is marked read where it was, so it gives its place to others until it moves. Each session's scans and
 * finds land in one transaction, with the scans of records no longer listed forgotten. A commit that fails is logged
 * and rolled back alone, leaving its session's scans as they were: it does not end the pass, and the session, still a
 * candidate, is read again next pass. A pass starts no read its remaining budget does not cover a step of, except its
 * first, a compressed one included, so it never reads more than its budget plus one step (and a scanner's widening),
 * or plus one compressed record, after which the budget is spent. Once `stopped` says so it ends where it is, writing
 * nothing more: a read under way (a compressed record's, streamed whole) ends early, and nothing of its session is
 * written. Read only on the records. True when any commit said something changed, or, for the usage scan, when a
 * session got its first scans or whether it is read through changed (costShown).
 */
export async function scanRecords<T>(db: DatabaseSync, sources: SessionSource[], opts: ScanOptions, scanner: RecordScanner<T>): Promise<boolean> {
  const { table, what } = scanner
  await requeueForCompressedRecords(db, table)
  const now = opts.now ?? Date.now
  const log = opts.log ?? console.warn
  const fail = (why: string) => {
    log(`[orbit] ${why}`)
    opts.failed?.(why)
  }
  const stopped = opts.stopped ?? (() => false)
  const step = opts.readBytes ?? scanner.readBytes
  const budget = opts.passBytes ?? scanner.passBytes
  const byProvider = new Map(sources.filter((s) => scanner.providers.includes(s.provider)).map((s) => [s.provider, s]))
  let changed = false
  let spent = 0
  // A read starts only when the rest of the budget covers a step, or when nothing has been read yet this pass (so every
  // pass makes progress).
  const roomForStep = () => spent === 0 || budget - spent >= step
  const lookupOf = opts.recordLookups ?? recordLookupsForPass()
  const named = opts.sessions?.filter((s) => byProvider.has(s.provider))
  for (const session of named ?? scanCandidates(db, table, opts.limit ?? scanner.limit, [...byProvider.keys()], now())) {
    // Stopped, or the pass's budget is spent: sessions not reached stay candidates, untouched. A named session is looked
    // at past the budget, each of its records with more to read left to be read again (below).
    if (stopped() || (!named && !roomForStep())) break
    if (scanner.eligible?.(session) === false) continue
    const { provider, nativeRef } = session
    // Stamped before the reads, so a write landing meanwhile is newer than this scan; and floored to the second, less
    // a millisecond, so activity a record stamps in whole seconds (a Codex rollout) within this second is newer too.
    const at = Math.floor(now() / 1000) * 1000 - 1
    const scanned = new Map(scansOf(db, table, provider, nativeRef).map((s) => [s.path, s]))
    const source = byProvider.get(provider)!
    const lookup = lookupOf(source)
    const root = lookup.root?.()
    if (provider === 'copilot' && table === 'usage_scans') {
      const profile = scanned.values().next().value?.state?.copilot?.profile
      if (profile && profile !== root) {
        // A copied journal in another profile can have the same session ID.
        keepScans(db, table, provider, nativeRef, at)
        continue
      }
    }
    const { records, kept } = await sessionRecords(source, lookup, root, nativeRef, scanned.keys(), fail, what)
    const homeChanged = () => root !== lookup.root?.()
    // Stopped while a session is read: nothing of it is written, so it stays a candidate as it was.
    if (stopped()) break
    if (scanner.eligible?.(session) === false) continue
    if (homeChanged()) {
      fail(`the provider home changed while looking up records for ${provider} session ${nativeRef}`)
      continue
    }
    if (records.length === 0) {
      keepScans(db, table, provider, nativeRef, at)
      if (costShown(table, scanned, [])) {
        changed = true
        opts.updated?.push(session)
      }
      continue
    }
    // Each record's scan, written together after the reads.
    const scans: Scan[] = []
    const finds: { path: string; found: T }[] = []
    // Where a record was, untouched: read again next pass (0), or marked read now.
    const stay = (path: string, when: number) => {
      const prior = scanned.get(path)
      scans.push({ path, scannedTo: prior?.scannedTo ?? 0, scannedAt: when, state: prior?.state })
    }
    const own = root === undefined ? undefined : records[0]
    const ownStamp = own?.stats?.isFile() ? recordStamp(own.stats) : undefined
    const unavailable = (path: string) =>
      fail(`reading ${what} from ${provider} session ${nativeRef} (${path}) failed: record is unavailable`)
    const keepPrevious = (retry: boolean) => {
      keepScans(db, table, provider, nativeRef, retry ? 0 : at)
      if (table === 'usage_scans' && (scanned.size === 0 || readAgain(scanned.values()) !== retry)) {
        changed = true
        opts.updated?.push(session)
      }
    }
    if (own && !ownStamp) {
      unavailable(own.path)
      keepPrevious(!own.stats && !own.blocked)
      continue
    }
    let ownReadFailed = false
    let retry = false
    for (const { path, stats } of records) {
      if (stopped()) return changed
      const stamp = path === own?.path ? ownStamp : undefined
      const old = scanned.get(path)
      const oldStamp = (old?.state as StampedReaderState | undefined)?.rollout
      const compressed = isCompressedRecord(path)
      const prior = stamp && oldStamp && !sameRecord(oldStamp, stamp, compressed) ? undefined : old
      const size = stats?.size ?? null
      const mtimeMs = stats?.mtimeMs ?? null
      // Nothing written past where it was read to: marked read without opening it, as a read of nothing would be, and
      // whatever the budget has left, as a read of nothing spends none of it.
      if (prior === old && (compressed ? readThrough(prior, mtimeMs) : size === (prior?.scannedTo ?? 0))) {
        const state: StampedReaderState | undefined = stamp ? { ...prior?.state, rollout: stamp } : prior?.state
        scans.push({ path, scannedTo: prior?.scannedTo ?? 0, scannedAt: at, state })
      }
      // A compressed record, read whole once started, starts as a plain read does: its size on disk says too little of
      // what it holds decompressed to weigh it by, and holding it to that would starve it behind a record read first.
      else if (!roomForStep()) stay(path, 0)
      else {
        try {
          // A compressed record is read from its start with no prior, so what it was read to use before is reset.
          const pass = { step, room: spent === 0 ? Infinity : budget - spent, now, stopped }
          const read = await scanner.read(session, path, compressed ? undefined : prior, pass)
          if (read) {
            spent += read.bytes
            const state: StampedReaderState | undefined = stamp ? { ...read.state, rollout: stamp } : read.state
            if (provider === 'copilot' && state?.copilot && root) state.copilot.profile = root
            scans.push({ path, scannedTo: read.next, scannedAt: read.again ? 0 : at, state })
            finds.push({ path, found: read.found })
            continue
          }
          if (stamp) {
            unavailable(path)
            retry = true
          }
        } catch (err) {
          fail(`reading ${what} from ${provider} session ${nativeRef} (${path}) failed: ${errorMessage(err)}`)
        }
        if (stamp) {
          ownReadFailed = true
          break
        }
        stay(path, at)
      }
    }
    if (own && ownStamp && !ownReadFailed && !await recordStillCurrent(own.path, ownStamp, provider !== 'copilot')) {
      ownReadFailed = true
      retry = true
      fail(`a record changed while reading ${what} from ${provider} session ${nativeRef}`)
    }
    if (stopped()) break
    if (homeChanged()) {
      fail(`the provider home changed while reading ${what} from ${provider} session ${nativeRef}`)
      continue
    }
    if (ownReadFailed) {
      // Keep the old paths and offsets together when the selected rollout could not be verified.
      keepPrevious(retry)
      continue
    }
    const listed = records.map((r) => r.path)
    // Subagent records that could not be listed: kept where they were but marked read now, so a listing that keeps
    // failing waits for the session to move instead of putting it back in line (and logging) every pass. One still to
    // be read again keeps that (scanned_at 0): marking it read would turn its subtotal into a total. One found compressed
    // now (listed with COMPRESSED_SUFFIX) is that record, read as it is: kept too, what it was read to use would count twice.
    const keep = kept.filter((path) => !listed.includes(path) && !listed.includes(path + COMPRESSED_SUFFIX))
    for (const path of keep) stay(path, leftToReadAgain(scanned.get(path)!) ? 0 : at)
    try {
      const committed = transaction(db, () => {
        let nativeChanged = false
        for (const s of scans) {
          if (setScan(db, table, provider, nativeRef, s.path, s.scannedTo, s.scannedAt, s.state)) nativeChanged = true
        }
        // The empty-path mark, when there was one, always goes once a record is listed.
        const dropped = forgetScans(db, table, provider, nativeRef, [...listed, ...keep]) - (scanned.has('') ? 1 : 0)
        return scanner.commit(session, finds, { at, dropped }) || nativeChanged
      })
      if (committed || costShown(table, scanned, scans) ||
          (table === 'usage_scans' && managedCostChanged(db, session, scanned, scans))) {
        changed = true
        if (table === 'usage_scans') opts.updated?.push(session)
      }
    } catch (err) {
      // Rolled back, so its scans are as they were: still older than its activity, it is a candidate again next pass,
      // and a record cut short stays to be read again (its cost so far). Marking it read here would make a subtotal
      // read as a total, and keep an idle session from being retried.
      fail(`reading ${what} from ${provider} session ${nativeRef} failed: ${errorMessage(err)}`)
    }
  }
  return changed
}

/** Any of these scans is to be read again next pass. */
const readAgain = (scans: Iterable<Scan>): boolean => [...scans].some(leftToReadAgain)

/**
 * A usage scan that changed what a card shows whatever its usage did (costsBySession): the session's first (it had no
 * scan before, so no cost: a session read through to nothing now has one), or one that starts or stops a record being
 * read again (its cost so far, or its total). `before`: its scans before this pass; `after`: those written now.
 */
const costShown = (table: ScanTable, before: ReadonlyMap<string, Scan>, after: Scan[]): boolean =>
  table === 'usage_scans' && (before.size === 0 || readAgain(before.values()) !== readAgain(after))

/** A usage pass can already have all the tokens while its conservative timestamp
 * still falls short of the managed turn. Signal just the pass that crosses it. */
function managedCostChanged(db: DatabaseSync, session: SessionRef, before: ReadonlyMap<string, Scan>, after: Scan[]) {
  const through = (scans: Iterable<Scan>) => {
    let at = Infinity
    for (const scan of scans) at = Math.min(at, scan.scannedAt)
    return at
  }
  const from = through(before.values())
  const to = through(after)
  if (from >= to || !Number.isFinite(to)) return false
  return !!stmt(db, `SELECT 1 FROM runs r JOIN managed_attempts a ON a.run_id=r.id
    JOIN agent_turn_reads m ON m.provider=r.provider AND m.native_ref=r.native_ref
    JOIN agent_turns t ON t.provider=r.provider AND t.native_ref=r.native_ref
    WHERE r.provider=?1 AND r.native_ref=?2 AND a.after_seq=1 AND a.outcome='completed'
      AND max(m.activity, t.ended_at)>?3 AND max(m.activity, t.ended_at)<=?4 LIMIT 1`)
    .get(session.provider, session.nativeRef, from, to)
}
