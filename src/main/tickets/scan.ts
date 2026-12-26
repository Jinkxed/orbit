import type { DatabaseSync } from 'node:sqlite'
import type { TicketFinds } from '../../shared/tickets'
import { readForward, type RecordRead, scanRecords, type ScanOptions } from '../outside/sources/records'
import type { SessionSource } from '../outside/sources/types'
import { isCompressedRecord } from '../outside/thread/tail'
import { afterCommit, transaction } from '../store/db'
import { recordArtifacts } from '../store/claudeArtifacts'
import { recordRoutines } from '../store/routines'
import { rewindTicketScans } from '../store/scans'
import { getSetting, setSetting } from '../store/settings'
import { recordTickets } from '../store/tickets'
import { TICKET_PROVIDERS, ToolCallLineReader } from './parse'
import { noArtifactFinds, type ArtifactFinds } from './claudeArtifacts'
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
 * routines; 2: Claude artifacts; 3: routine create confirmations; 4: current Codex Linear calls;
 * 5: nested Codex connector completions; 6: confirmed writes and Linear fetch pages). Previously scanned
 * records can then be read again (rescanForNewFinds).
 */
export const RECORD_SCAN_VERSION = 6
/** The setting holding the RECORD_SCAN_VERSION the stored scans were made with (none: before versions, 0). */
export const RECORD_SCAN_VERSION_KEY = 'scan.records.version'
/**
 * On a new RECORD_SCAN_VERSION, only sessions active within this long are read again. What the scan finds is an "as
 * of" view (a routine's newest result, a ticket's newest state), so recent records are what matter, and re-reading a
 * whole history (5.5 GB of Chad's records, about 90 passes at TICKET_PASS_BYTES) would hold the scan for hours.
 */
export const RESCAN_ACTIVE_WITHIN_MS = 30 * 24 * 60 * 60 * 1000

/** What a scan pass changed: the stored Linear tickets, Claude cloud routines and Claude artifacts. */
export interface RecordScanChanges {
  tickets: boolean
  routines: boolean
  artifacts: boolean
}

/**
 * What one read of a record found: the Linear tickets, the Claude cloud routines its RemoteTrigger results showed, and
 * the Claude artifacts its artifact calls published.
 */
interface RecordFinds {
  tickets: TicketFinds
  routines: RoutineFinds
  artifacts: ArtifactFinds
}

const noRecordFinds = (): RecordFinds => ({ tickets: { created: [], seen: [] }, routines: noRoutineFinds(), artifacts: noArtifactFinds() })

/**
 * Once per RECORD_SCAN_VERSION: when the stored scans were made by an older scan, the records of sessions active within
 * RESCAN_ACTIVE_WITHIN_MS of `now` are read again from their start (paced by the pass budget, like any first read), for
 * the providers whose records hold the new finds; every other provider's scans stay where they
 * are. Their tickets come back as they were: each state is kept by its result line's time, not by when it was read.
 */
function rescanForNewFinds(db: DatabaseSync, now: number): void {
  const previous = Number(getSetting(db, RECORD_SCAN_VERSION_KEY)) || 0
  if (previous >= RECORD_SCAN_VERSION) return
  transaction(db, () => {
    // Earlier discoveries were Claude-only. Upgrades from versions 3 through 5 need only the Codex scan.
    rewindTicketScans(db, previous < 3 ? ['claude', 'codex'] : ['codex'], now - RESCAN_ACTIVE_WITHIN_MS)
    setSetting(db, RECORD_SCAN_VERSION_KEY, String(RECORD_SCAN_VERSION))
  })
}

/**
 * Reads what each candidate session's records gained since their last ticket scan (scanRecords over ticket_scans), and
 * stores the Linear tickets the session created and the states it saw, and the Claude cloud routines its RemoteTrigger
 * results showed (newest per routine); a ticket a subagent created is the session's. A record held before a Linear or
 * RemoteTrigger call still waiting for its result is read again next pass (never a compressed one, whose result can no
 * longer come), as is one whose wide re-read the pass's remaining budget did not cover. Read only on the records, after
 * rescanForNewFinds.
 */
export async function scanSessionTickets(db: DatabaseSync, sources: SessionSource[], opts: ScanOptions = {}): Promise<RecordScanChanges> {
  const changed: RecordScanChanges = { tickets: false, routines: false, artifacts: false }
  rescanForNewFinds(db, (opts.now ?? Date.now)())
  await scanRecords<RecordFinds>(db, sources, opts, {
    table: 'ticket_scans',
    what: 'tickets',
    providers: TICKET_PROVIDERS,
    limit: TICKET_SCANS_PER_PASS,
    readBytes: TICKET_READ_BYTES,
    passBytes: TICKET_PASS_BYTES,
    // The wide re-read only when the rest of the budget covers it, or when this is the pass's first read.
    read: ({ provider, nativeRef }, path, prior, { step, room, now, stopped }) =>
      readRecord(
        path,
        prior?.scannedTo ?? 0,
        step,
        start => new ToolCallLineReader(provider, now, nativeRef, start ? prior?.state : undefined),
        (read) => room - read >= step * TICKET_WIDE_READ_STEPS,
        stopped,
      ),
    commit: ({ provider, nativeRef }, finds, { at }) => {
      let tickets = false
      let routines = false
      let artifacts = false
      for (const { found } of finds) {
        if (recordTickets(db, provider, nativeRef, found.tickets, at, opts.updated)) tickets = true
        if (recordRoutines(db, found.routines)) routines = true
        if (recordArtifacts(db, found.artifacts)) artifacts = true
      }
      // Counted once the session's transaction commits: one rolled back changed nothing.
      afterCommit(db, () => {
        if (tickets) changed.tickets = true
        if (routines) changed.routines = true
        if (artifacts) changed.artifacts = true
      })
      return tickets || routines || artifacts
    },
  })
  return changed
}

/**
 * One record read forward from `scannedTo`, at most `step` bytes (readForward): what it showed (tickets, routines and
 * artifacts), where the next read starts, whether it must be read again next pass (`again`: cut short by the step, or
 * held before a call still waiting for its result, which the reader stops holding after PENDING_HOLD_MS and never holds
 * in a compressed record, or deferred), and how many bytes were read; `stopped` ends a compressed record's read early.
 * `canWiden(bytes)`, given what was read so far, says whether the pass can afford the wide re-read; when it cannot, the
 * record is deferred whole: nothing found, read again next pass from where it was. Null when the record does not exist.
 */
async function readRecord(
  path: string,
  scannedTo: number,
  step: number,
  reader: (start: number) => ToolCallLineReader,
  canWiden: (bytes: number) => boolean,
  stopped: () => boolean,
): Promise<RecordRead<RecordFinds> | null> {
  let from = scannedTo
  let window = step
  let bytes = 0
  for (;;) {
    const read = await readForward(path, from, window, reader, stopped)
    if (!read) return null
    const { reader: lines } = read
    from = read.from
    bytes += read.bytes
    // A call waiting at `from` itself cannot be held (that would read the same window again), so a cut-short read
    // whose earliest waiting call is there reads once more, wider, before passing it. Asked as of a byte before
    // `from`, resumeAt holds that call, so it returns `from` exactly when the call is there.
    if (read.cut && window === step && read.next > from && lines.resumeAt(read.next, { from: from - 1 }) === from) {
      if (!canWiden(bytes)) return { found: noRecordFinds(), next: from, again: true, bytes, state: reader(from).stateAt(from, true) }
      window = step * TICKET_WIDE_READ_STEPS
      continue
    }
    // Cut short: a call whose result lies beyond the window is read again with that result next pass. A compressed
    // record is never written again, so a call still waiting at its end never gets its result: it is passed over.
    const next = isCompressedRecord(path) ? read.next : lines.resumeAt(read.next, read.cut ? { from } : undefined)
    return {
      found: { tickets: lines.finds(), routines: lines.routineFinds(), artifacts: lines.artifactFinds() },
      next,
      state: isCompressedRecord(path) ? undefined : lines.stateAt(next, read.cut),
      again: read.cut || next < read.next,
      bytes,
    }
  }
}
