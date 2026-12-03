import { stat } from 'node:fs/promises'
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import type { TicketFinds } from '../../shared/tickets'
import type { SessionSource } from '../outside/sources/types'
import { readLinesFrom } from '../outside/thread/tail'
import { transaction } from '../store/db'
import { forgetTicketScans, keepTicketScans, recordTickets, setTicketScan, ticketScanCandidates, ticketScans } from '../store/tickets'
import { TICKET_PROVIDERS, TicketLineReader } from './parse'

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
 * A Linear call at the very start of a cut-short read is read again once, this many steps wide, to reach its result.
 * Small enough beside TICKET_PASS_BYTES that a pass which has read a little first still has room for it.
 */
export const TICKET_WIDE_READ_STEPS = 4

/**
 * Reads what each candidate session's records (ticketScanCandidates, for the providers of `sources`) gained since
 * their last ticket scan, and stores the Linear tickets the session created and the states it saw. A session's records
 * are its own (its source's recordPath) and its subagents' (subRecords), each read forward from its own offset; a
 * ticket a subagent created is the session's. A record whose size is its offset (nothing new) is not opened. A record smaller than its offset was replaced and is read again from its
 * start; one at a new path is read from its start, and the old path forgotten. A record with more to read, held
 * before a Linear call still waiting for its result, or not read because the pass's remaining `passBytes` did not
 * cover the read, is read again next pass. Subagent records that cannot be listed keep their offsets, marked read now,
 * and are read once the session moves and they can be listed. Read only on the records. True when any ticket changed.
 */
export async function scanSessionTickets(
  db: DatabaseSync,
  sources: SessionSource[],
  opts: { limit?: number; now?: () => number; log?: (message: string) => void; readBytes?: number; passBytes?: number } = {},
): Promise<boolean> {
  const now = opts.now ?? Date.now
  const log = opts.log ?? console.warn
  const step = opts.readBytes ?? TICKET_READ_BYTES
  const budget = opts.passBytes ?? TICKET_PASS_BYTES
  const byProvider = new Map(sources.filter((s) => TICKET_PROVIDERS.includes(s.provider)).map((s) => [s.provider, s]))
  let changed = false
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
    const reader = () => new TicketLineReader(provider, now, nativeRef)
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
          if (recordTickets(db, provider, nativeRef, read.finds, at)) changed = true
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
 * One record read forward from `scannedTo`, at most `step` bytes: what it showed, where the next read starts, whether
 * it must be read again next pass (`again`: cut short by the step, or held before a call still waiting for its result,
 * which the reader stops holding after PENDING_HOLD_MS, or deferred), and how many bytes were read. `canWiden(bytes)`,
 * given what was read so far, says whether the pass can afford the wide re-read; when it cannot, the record is deferred
 * whole: nothing found, read again next pass from where it was. Null when the record does not exist.
 */
async function readRecord(
  path: string,
  scannedTo: number,
  step: number,
  reader: () => TicketLineReader,
  canWiden: (bytes: number) => boolean,
): Promise<{ finds: TicketFinds; next: number; again: boolean; bytes: number } | null> {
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
      if (!canWiden(bytes)) return { finds: { created: [], seen: [] }, next: from, again: true, bytes }
      window = step * TICKET_WIDE_READ_STEPS
      continue
    }
    // A single line longer than the window is passed over rather than read forever.
    const stuck = read.lines.length === 0 && read.size - read.next > window
    // Cut short: a call whose result lies beyond the window is read again with that result next pass.
    const next = stuck ? read.next + window : lines.resumeAt(read.next, cut ? { from } : undefined)
    return { finds: lines.finds(), next, again: cut || next < read.next, bytes }
  }
}
