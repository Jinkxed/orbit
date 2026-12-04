import { stat } from 'node:fs/promises'
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import type { TicketFinds } from '../../shared/tickets'
import type { SessionSource } from '../outside/sources/types'
import { readLinesFrom } from '../outside/thread/tail'
import { transaction } from '../store/db'
import { recordRoutines } from '../store/routines'
import { getSetting, setSetting } from '../store/settings'
import {
  forgetTicketScans,
  keepTicketScans,
  recordTickets,
  rewindTicketScans,
  setTicketScan,
  ticketScanCandidates,
  ticketScans,
} from '../store/tickets'
import { TICKET_PROVIDERS, ToolCallLineReader } from './parse'
import { noRoutineFinds, type RoutineFinds } from './routines'

/** At most this many sessions have their records read for tickets per watcher pass, most recently active first. */
export const TICKET_SCANS_PER_PASS = 20
/** How much of one record one read takes at most (TICKET_WIDE_READ_STEPS times it for a call at the read start). */
export const TICKET_READ_BYTES = 8 * 1024 * 1024
/**
 * How much one pass reads, across every record of every session it takes up: a long transcript (or a session with
 * hundreds of subagent records) read for the first time is taken over several passes, so no pass holds the watcher
 * long (8 MB measured about 30 ms on Chad's records, 2026-12-02). A pass starts no read its remaining budget does not
 * cover (a step, or a wide re-read), except its first, so it never reads more than this plus one step.
 */
export const TICKET_PASS_BYTES = 8 * TICKET_READ_BYTES
/**
 * A Linear or RemoteTrigger call at the very start of a cut-short read is read again once, this many steps wide, to
 * reach its result. Small enough beside TICKET_PASS_BYTES that a pass which has read a little first still has room
 * for it.
 */
export const TICKET_WIDE_READ_STEPS = 4

/**
 * What the scan finds in a record, as a number: raised whenever it learns to find something new (1: Claude cloud
 * routines), so records it already read are read again for it (rescanForNewFinds).
 */
export const RECORD_SCAN_VERSION = 1
/** The setting holding the RECORD_SCAN_VERSION the stored scans were made with (none: before versions, 0). */
export const RECORD_SCAN_VERSION_KEY = 'scan.records.version'
/**
 * On a new RECORD_SCAN_VERSION, only sessions active within this long are read again. What the scan finds is an "as
 * of" view (a routine's newest result, a ticket's newest state), so recent records are what matter, and re-reading a
 * whole history (5.5 GB of Chad's records, about 90 passes at TICKET_PASS_BYTES) would hold the scan for hours.
 */
export const RESCAN_ACTIVE_WITHIN_MS = 30 * 24 * 60 * 60 * 1000

/** What a scan pass changed: the stored Linear tickets, the stored Claude cloud routines. */
export interface RecordScanChanges {
  tickets: boolean
  routines: boolean
}

/** The providers whose records hold what RECORD_SCAN_VERSION 1 learned to find: RemoteTrigger is a Claude Code tool, so
 *  its routines appear only in Claude records, and re-reading Codex's would find nothing new. */
const RESCAN_PROVIDERS = ['claude'] as const

/**
 * Once per RECORD_SCAN_VERSION: when the stored scans were made by an older scan, the records of sessions active within
 * RESCAN_ACTIVE_WITHIN_MS of `now` are read again from their start (paced by the pass budget, like any first read), for
 * the providers whose records hold the new finds (RESCAN_PROVIDERS); every other provider's scans stay where they
 * are. Their tickets come back as they were: each state is kept by its result line's time, not by when it was read.
 */
function rescanForNewFinds(db: DatabaseSync, now: number): void {
  if (Number(getSetting(db, RECORD_SCAN_VERSION_KEY) ?? 0) >= RECORD_SCAN_VERSION) return
  transaction(db, () => {
    rewindTicketScans(db, RESCAN_PROVIDERS, now - RESCAN_ACTIVE_WITHIN_MS)
    setSetting(db, RECORD_SCAN_VERSION_KEY, String(RECORD_SCAN_VERSION))
  })
}

/**
 * Reads what each candidate session's records (ticketScanCandidates, for the providers of `sources`) gained since
 * their last ticket scan, and stores the Linear tickets the session created and the states it saw, and the Claude
 * cloud routines its RemoteTrigger results showed (newest per routine). A session's records are its own (its source's
 * recordPath) and its subagents' (subRecords), each read forward from its own offset; a ticket a subagent created is
 * the session's. A record whose size is its offset (nothing new) is not opened. A record smaller than its offset was
 * replaced and is read again from its start; one at a new path is read from its start, and the old path forgotten. A
 * record with more to read, held before a Linear or RemoteTrigger call still waiting for its result, or not read
 * because the pass's remaining `passBytes` did not cover the read, is read again next pass. Subagent records that cannot be listed keep their offsets, marked read now,
 * and are read once the session moves and they can be listed. Read only on the records, after rescanForNewFinds.
 */
export async function scanSessionTickets(
  db: DatabaseSync,
  sources: SessionSource[],
  opts: { limit?: number; now?: () => number; log?: (message: string) => void; readBytes?: number; passBytes?: number } = {},
): Promise<RecordScanChanges> {
  const now = opts.now ?? Date.now
  const log = opts.log ?? console.warn
  const step = opts.readBytes ?? TICKET_READ_BYTES
  const budget = opts.passBytes ?? TICKET_PASS_BYTES
  const byProvider = new Map(sources.filter((s) => TICKET_PROVIDERS.includes(s.provider)).map((s) => [s.provider, s]))
  const changed: RecordScanChanges = { tickets: false, routines: false }
  rescanForNewFinds(db, now())
  let spent = 0
  // A read starts only when the rest of the budget covers a step, or when nothing has been read yet this pass (so every
  // pass makes progress).
  const roomForStep = () => spent === 0 || budget - spent >= step
  const candidates = ticketScanCandidates(db, opts.limit ?? TICKET_SCANS_PER_PASS, [...byProvider.keys()], now())
  for (const { provider, nativeRef } of candidates) {
    // The pass's budget is spent: sessions not reached stay candidates, untouched.
    if (!roomForStep()) break
    const source = byProvider.get(provider)!
    // Stamped before the reads, so a write landing meanwhile is newer than this scan; and floored to the second, less
    // a millisecond, so activity a record stamps in whole seconds (a Codex rollout) within this second is newer too.
    const at = Math.floor(now() / 1000) * 1000 - 1
    const scanned = new Map(ticketScans(db, provider, nativeRef).map((s) => [s.path, s.scannedTo]))
    let paths: string[]
    // Paths whose scans are kept though not read this pass: a subagent listing that failed keeps the ones it had.
    let kept: string[] = []
    try {
      const own = await source.recordPath(nativeRef)
      paths = own ? [own] : []
      if (own && source.subRecords) {
        try {
          paths.push(...(await source.subRecords(own)))
        } catch (err) {
          log(`[orbit] listing the subagent records of ${provider} session ${nativeRef} failed: ${errorMessage(err)}`)
          kept = [...scanned.keys()].filter((p) => p !== '')
        }
      }
    } catch (err) {
      log(`[orbit] reading tickets from ${provider} session ${nativeRef} failed: ${errorMessage(err)}`)
      paths = []
    }
    // No record (yet), or none could be found: marked read where it was, so it gives its place to others until it moves.
    if (paths.length === 0) {
      keepTicketScans(db, provider, nativeRef, at)
      continue
    }
    const reader = () => new ToolCallLineReader(provider, now, nativeRef)
    // Every record's size up front, in parallel (null when it cannot be had: the read then finds out why).
    const sizes = await Promise.all(paths.map((path) => stat(path).then((s) => s.size, () => null)))
    // Each record's scan, [path, read to, read at (0: read it again next pass)], written together after the reads.
    const scans: [string, number, number][] = []
    for (const [i, path] of paths.entries()) {
      const from = scanned.get(path) ?? 0
      // Not reached within the pass's budget: kept where it was and read again next pass.
      if (!roomForStep()) {
        scans.push([path, from, 0])
        continue
      }
      // Nothing written past where it was read to: marked read without opening it, as a read of nothing would be.
      if (sizes[i] === from) {
        scans.push([path, from, at])
        continue
      }
      // The wide re-read only when the rest of the budget covers it, or when this is the pass's first read.
      const first = spent === 0
      const room = budget - spent
      const canWiden = (read: number) => first || room - read >= step * TICKET_WIDE_READ_STEPS
      try {
        const read = await readRecord(path, from, step, reader, canWiden)
        if (read) {
          spent += read.bytes
          if (recordTickets(db, provider, nativeRef, read.finds, at)) changed.tickets = true
          if (recordRoutines(db, read.routines)) changed.routines = true
        }
        // Gone since it was listed: marked read where it was.
        scans.push([path, read?.next ?? from, read?.again ? 0 : at])
      } catch (err) {
        log(`[orbit] reading tickets from ${provider} session ${nativeRef} (${path}) failed: ${errorMessage(err)}`)
        scans.push([path, from, at])
      }
    }
    // Subagent records that could not be listed: kept where they were but marked read now, so a listing that keeps
    // failing waits for the session to move instead of putting it back in line (and logging) every pass.
    for (const path of kept) if (!paths.includes(path)) scans.push([path, scanned.get(path) ?? 0, at])
    transaction(db, () => {
      for (const [path, to, when] of scans) setTicketScan(db, provider, nativeRef, path, to, when)
      forgetTicketScans(db, provider, nativeRef, [...paths, ...kept])
    })
  }
  return changed
}

/**
 * One record read forward from `scannedTo`, at most `step` bytes: what it showed (tickets and routines), where the next read starts, whether
 * it must be read again next pass (`again`: cut short by the step, or held before a call still waiting for its result,
 * which the reader stops holding after PENDING_HOLD_MS, or deferred), and how many bytes were read. `canWiden(bytes)`,
 * given what was read so far, says whether the pass can afford the wide re-read; when it cannot, the record is deferred
 * whole: nothing found, read again next pass from where it was. Null when the record does not exist.
 */
async function readRecord(
  path: string,
  scannedTo: number,
  step: number,
  reader: () => ToolCallLineReader,
  canWiden: (bytes: number) => boolean,
): Promise<{ finds: TicketFinds; routines: RoutineFinds; next: number; again: boolean; bytes: number } | null> {
  let from = scannedTo
  let window = step
  let bytes = 0
  for (;;) {
    let read = await readLinesFrom(path, from, window)
    // Shorter than where it was read to: replaced, so read from its start.
    if (read && read.size < from) read = await readLinesFrom(path, (from = 0), window)
    if (!read) return null
    bytes += Math.min(window, read.size - from)
    const lines = reader()
    for (const line of read.lines) lines.feed(line.text, line.offset)
    const cut = read.size - from > window
    // A call waiting at `from` itself cannot be held (that would read the same window again), so a cut-short read
    // whose earliest waiting call is there reads once more, wider, before passing it. Asked as of a byte before
    // `from`, resumeAt holds that call, so it returns `from` exactly when the call is there.
    if (cut && window === step && read.next > from && lines.resumeAt(read.next, { from: from - 1 }) === from) {
      if (!canWiden(bytes)) return { finds: { created: [], seen: [] }, routines: noRoutineFinds(), next: from, again: true, bytes }
      window = step * TICKET_WIDE_READ_STEPS
      continue
    }
    // A single line longer than the window is passed over rather than read forever.
    const stuck = read.lines.length === 0 && read.size - read.next > window
    // Cut short: a call whose result lies beyond the window is read again with that result next pass.
    const next = stuck ? read.next + window : lines.resumeAt(read.next, cut ? { from } : undefined)
    return { finds: lines.finds(), routines: lines.routineFinds(), next, again: cut || next < read.next, bytes }
  }
}
