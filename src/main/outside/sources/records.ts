import { stat } from 'node:fs/promises'
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../../shared/errors'
import type { Provider } from '../../../shared/types'
import type { ReaderState } from '../../cost/parse'
import { transaction } from '../../store/db'
import { forgetScans, keepScans, type Scan, scanCandidates, type ScanTable, scansOf, type SessionRef, setScan } from '../../store/scans'
import { readLinesFrom, type RecordLine } from '../thread/tail'
import type { SessionSource } from './types'

/** A session's records as a scan of them finds them (sessionRecords). */
export interface SessionRecords {
  /**
   * Its own record (the source's recordPath) then its subagents' (subRecords), each with its size, read in parallel
   * (null when it cannot be had: the read then finds out why); [] when it has none yet, or none could be found.
   */
  records: { path: string; size: number | null }[]
  /** Paths a scan read before and keeps though they were not listed now: the subagent records a failed listing had. */
  kept: string[]
}

/**
 * The records one scan (`what` it reads them for, as its log names it) reads for a session, read only. A subagent
 * listing that fails is logged and keeps the paths the scan read before (`scanned`, besides an empty-path mark); a
 * record lookup that fails is logged and finds none.
 */
export async function sessionRecords(
  source: SessionSource,
  nativeRef: string,
  scanned: Iterable<string>,
  log: (message: string) => void,
  what: string,
): Promise<SessionRecords> {
  const { provider } = source
  let paths: string[]
  let kept: string[] = []
  try {
    const own = await source.recordPath(nativeRef)
    paths = own ? [own] : []
    if (own && source.subRecords) {
      try {
        paths.push(...(await source.subRecords(own, nativeRef)))
      } catch (err) {
        log(`[orbit] listing the subagent records of ${provider} session ${nativeRef} failed: ${errorMessage(err)}`)
        kept = [...scanned].filter((p) => p !== '')
      }
    }
  } catch (err) {
    log(`[orbit] reading ${what} from ${provider} session ${nativeRef} failed: ${errorMessage(err)}`)
    paths = []
  }
  const records = await Promise.all(paths.map(async (path) => ({ path, size: await stat(path).then((s) => s.size, () => null) })))
  return { records, kept }
}

/** One forward read of a record (readForward). */
export interface ForwardRead {
  /** The whole lines read; a line still being written is left for the next read. */
  lines: RecordLine[]
  /** Where the read started: 0 when the record was shorter than where it was read to (replaced), so read from its start. */
  from: number
  /** Where the next read starts: past the last whole line, or past the window when a single line is longer than it. */
  next: number
  /** More was left past the window. */
  cut: boolean
  /** How many bytes it took from disk. */
  bytes: number
}

/**
 * A record read forward from `from`, at most `window` bytes, whole lines only; null when it does not exist. A record
 * shorter than `from` was replaced and is read from its start; a single line longer than the window is passed over
 * rather than read forever.
 */
export async function readForward(path: string, from: number, window: number): Promise<ForwardRead | null> {
  let read = await readLinesFrom(path, from, window)
  if (read && read.size < from) read = await readLinesFrom(path, (from = 0), window)
  if (!read) return null
  const left = read.size - from
  const stuck = read.lines.length === 0 && read.size - read.next > window
  return { lines: read.lines, from, next: stuck ? read.next + window : read.next, cut: left > window, bytes: Math.min(window, left) }
}

/** What one read of a record (RecordScanner.read) found, and where the next read starts. */
export interface RecordRead<T> {
  next: number
  /** Read it again next pass: cut short by the step, held, or deferred. */
  again: boolean
  /** How many bytes it took from disk, against the pass's budget. */
  bytes: number
  /** The reader's state at `next`, for the scan that keeps one (usage_scans). */
  state?: ReaderState
  found: T
}

/** The caller's knobs on a pass; each scan has its own defaults (RecordScanner). */
export interface ScanOptions {
  limit?: number
  now?: () => number
  log?: (message: string) => void
  readBytes?: number
  passBytes?: number
  /** True once the pass must end (Orbit quits): asked before each session, each record read and each commit. */
  stopped?: () => boolean
}

/** One forward scan of session records (scanRecords): where it keeps its offsets, its defaults, and its two steps. */
export interface RecordScanner<T> {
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
   * Reads one of a session's records forward from where its scan (`prior`; none: never read) left it, at most `step`
   * bytes unless it widens, which it may only while `room` (what the pass's budget has left; Infinity before the pass's
   * first read) covers. Null when the record does not exist.
   */
  read(session: SessionRef, path: string, prior: Scan | undefined, pass: { step: number; room: number; now: () => number }): Promise<RecordRead<T> | null>
  /**
   * Stores what a session's reads found, in the transaction that writes its scans, after them (so a row can reference
   * its record's scan) and after the scans of records no longer listed went (`dropped`: how many, the empty-path mark
   * not counted). True when anything a row shows changed.
   */
  commit(session: SessionRef, finds: { path: string; found: T }[], pass: { at: number; dropped: number }): boolean
}

/**
 * One pass of a forward scan over the records of the sessions that moved since it last read them (scanCandidates on
 * its table), most recently active first, for the providers of `sources` it reads. A session's records are its own and
 * its subagents' (sessionRecords), each read forward from its own offset. A record whose size is its offset (nothing
 * new) is not opened. One with more to read, or not read because the pass's remaining budget did not cover a step, is
 * read again next pass (scanned_at 0). One gone since it was listed, or whose read failed (logged), is marked read where
 * it was. Subagent records that cannot be listed keep their offsets, marked read now, and are read once the session
 * moves and they can be listed. A session with no record (yet), or none found, is marked read where it was, so it gives
 * its place to others until it moves. Each session's scans and finds land in one transaction, with the scans of records
 * no longer listed forgotten. A commit that fails is logged and rolled back alone, leaving its session's scans as they
 * were: it does not end the pass, and the session, still a candidate, is read again next pass. A pass starts no read
 * its remaining budget does not cover, except its first, so it never reads more than its budget plus one step (and a
 * scanner's widening). Once `stopped` says so it ends where it is, writing nothing more. Read only on the records. True
 * when any commit said something changed, or, for the usage scan, when a session got its first scans or whether it is
 * read through changed (costShown).
 */
export async function scanRecords<T>(db: DatabaseSync, sources: SessionSource[], opts: ScanOptions, scanner: RecordScanner<T>): Promise<boolean> {
  const { table, what } = scanner
  const now = opts.now ?? Date.now
  const log = opts.log ?? console.warn
  const stopped = opts.stopped ?? (() => false)
  const step = opts.readBytes ?? scanner.readBytes
  const budget = opts.passBytes ?? scanner.passBytes
  const byProvider = new Map(sources.filter((s) => scanner.providers.includes(s.provider)).map((s) => [s.provider, s]))
  let changed = false
  let spent = 0
  // A read starts only when the rest of the budget covers a step, or when nothing has been read yet this pass (so every
  // pass makes progress).
  const roomForStep = () => spent === 0 || budget - spent >= step
  for (const session of scanCandidates(db, table, opts.limit ?? scanner.limit, [...byProvider.keys()], now())) {
    // Stopped, or the pass's budget is spent: sessions not reached stay candidates, untouched.
    if (stopped() || !roomForStep()) break
    const { provider, nativeRef } = session
    // Stamped before the reads, so a write landing meanwhile is newer than this scan; and floored to the second, less
    // a millisecond, so activity a record stamps in whole seconds (a Codex rollout) within this second is newer too.
    const at = Math.floor(now() / 1000) * 1000 - 1
    const scanned = new Map(scansOf(db, table, provider, nativeRef).map((s) => [s.path, s]))
    const { records, kept } = await sessionRecords(byProvider.get(provider)!, nativeRef, scanned.keys(), log, what)
    // Stopped while a session is read: nothing of it is written, so it stays a candidate as it was.
    if (stopped()) break
    if (records.length === 0) {
      keepScans(db, table, provider, nativeRef, at)
      if (costShown(table, scanned, [])) changed = true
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
    for (const { path, size } of records) {
      if (stopped()) return changed
      const prior = scanned.get(path)
      if (!roomForStep()) stay(path, 0)
      // Nothing written past where it was read to: marked read without opening it, as a read of nothing would be.
      else if (size === (prior?.scannedTo ?? 0)) stay(path, at)
      else {
        try {
          const read = await scanner.read(session, path, prior, { step, room: spent === 0 ? Infinity : budget - spent, now })
          if (!read) stay(path, at)
          else {
            spent += read.bytes
            scans.push({ path, scannedTo: read.next, scannedAt: read.again ? 0 : at, state: read.state })
            finds.push({ path, found: read.found })
          }
        } catch (err) {
          log(`[orbit] reading ${what} from ${provider} session ${nativeRef} (${path}) failed: ${errorMessage(err)}`)
          stay(path, at)
        }
      }
    }
    if (stopped()) break
    const listed = records.map((r) => r.path)
    // Subagent records that could not be listed: kept where they were but marked read now, so a listing that keeps
    // failing waits for the session to move instead of putting it back in line (and logging) every pass. One still to
    // be read again keeps that (scanned_at 0): marking it read would turn its subtotal into a total.
    for (const path of kept) if (!listed.includes(path)) stay(path, scanned.get(path)?.scannedAt === 0 ? 0 : at)
    try {
      const committed = transaction(db, () => {
        for (const s of scans) setScan(db, table, provider, nativeRef, s.path, s.scannedTo, s.scannedAt, s.state)
        // The empty-path mark, when there was one, always goes once a record is listed.
        const dropped = forgetScans(db, table, provider, nativeRef, [...listed, ...kept]) - (scanned.has('') ? 1 : 0)
        return scanner.commit(session, finds, { at, dropped })
      })
      if (committed || costShown(table, scanned, scans)) changed = true
    } catch (err) {
      // Rolled back, so its scans are as they were: still older than its activity, it is a candidate again next pass,
      // and a record cut short stays to be read again (its cost so far). Marking it read here would make a subtotal
      // read as a total, and keep an idle session from being retried.
      log(`[orbit] reading ${what} from ${provider} session ${nativeRef} failed: ${errorMessage(err)}`)
    }
  }
  return changed
}

/** Any of these scans is to be read again next pass. */
const readAgain = (scans: Iterable<Scan>): boolean => [...scans].some((s) => s.scannedAt === 0)

/**
 * A usage scan that changed what a card shows whatever its usage did (costsBySession): the session's first (it had no
 * scan before, so no cost: a session read through to nothing now has one), or one that starts or stops a record being
 * read again (its cost so far, or its total). `before`: its scans before this pass; `after`: those written now.
 */
const costShown = (table: ScanTable, before: ReadonlyMap<string, Scan>, after: Scan[]): boolean =>
  table === 'usage_scans' && (before.size === 0 || readAgain(before.values()) !== readAgain(after))
