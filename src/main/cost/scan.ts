import type { DatabaseSync } from 'node:sqlite'
import { CLI_PROVIDERS, type CliProvider, isCliProvider } from '../../shared/types'
import { readForward, type RecordRead, scanRecords, type ScanOptions } from '../outside/sources/records'
import type { SessionSource } from '../outside/sources/types'
import { serialByKey } from '../serial'
import { addRecordUsage, resetRecordUsage } from '../store/costs'
import type { Scan } from '../store/scans'
import { bucketize, UsageLineReader } from './parse'
import type { UsageBucket } from './types'

/** At most this many sessions have their records read for usage per watcher pass, most recently active first. */
export const USAGE_SCANS_PER_PASS = 20
/** How much of one record one read takes at most. */
export const USAGE_READ_BYTES = 8 * 1024 * 1024
/**
 * How much one pass reads, across every record of every session it takes up, as the ticket scan bounds its own
 * (TICKET_PASS_BYTES): a long transcript read for the first time is taken over several passes, so no pass holds the
 * watcher long. A pass starts no read its remaining budget does not cover, except its first, so it never reads more
 * than this plus one step.
 */
export const USAGE_PASS_BYTES = 8 * USAGE_READ_BYTES

/** What one read of a record for usage found: the buckets it adds, and whether it was read from its start. */
interface UsageRead {
  buckets: UsageBucket[]
  /** Read from its start (replaced, or seen first): what it was read to use before is dropped first. */
  reset: boolean
}

/**
 * Reads what each candidate session's records gained since their last usage scan (scanRecords over usage_scans), and
 * adds the tokens they show, by model and variant, to what each record used. Each record is read with its reader's
 * state where the last read stopped, so a request whose lines straddle two reads counts once. A record read from its
 * start (replaced, or seen first) has what it was read to use before dropped, so no record counts twice; one no longer
 * listed is forgotten with its usage. Read only on the records. True when any session's usage changed. One runs at a
 * time per database (the watcher's pass, a session's own read for session_cost): two reading one record from the same
 * offset would both add what it gained.
 */
export const scanSessionUsage = (db: DatabaseSync, sources: SessionSource[], opts: ScanOptions = {}): Promise<boolean> =>
  oneUsageScanAtATime(db, () => usagePass(db, sources, opts))

const oneUsageScanAtATime = serialByKey<DatabaseSync>()

const usagePass = (db: DatabaseSync, sources: SessionSource[], opts: ScanOptions): Promise<boolean> =>
  scanRecords(db, sources, opts, {
    table: 'usage_scans',
    what: 'usage',
    providers: CLI_PROVIDERS.filter(p => p !== 'copilot'),
    limit: USAGE_SCANS_PER_PASS,
    readBytes: USAGE_READ_BYTES,
    passBytes: USAGE_PASS_BYTES,
    // Its sessions are CLI_PROVIDERS', as `providers` says; the check only tells the reader so.
    read: ({ provider, nativeRef }, path, prior, { step, stopped }) =>
      isCliProvider(provider) ? readUsage(provider, nativeRef, path, prior, step, stopped) : Promise.resolve(null),
    // The scans are written first: each record_usage row references its record's.
    commit: ({ provider, nativeRef }, finds, { dropped }) => {
      let changed = dropped > 0
      for (const { path, found } of finds) {
        if (found.reset && resetRecordUsage(db, provider, nativeRef, path)) changed = true
        if (addRecordUsage(db, provider, nativeRef, path, found.buckets)) changed = true
      }
      return changed
    },
  })

/**
 * One record of session `nativeRef` (its own or a subagent's) read for usage forward from its scan (`prior`), at most
 * `step` bytes (readForward), with its reader's state there, or a fresh reader when read from its start. Null when the
 * record does not exist.
 */
async function readUsage(
  provider: CliProvider,
  nativeRef: string,
  path: string,
  prior: Scan | undefined,
  step: number,
  stopped: () => boolean,
): Promise<RecordRead<UsageRead> | null> {
  // The reader is made once the read knows where it starts: a fresh one from the record's start, else the saved state's.
  const open = (start: number) => new UsageLineReader(provider, start === 0 ? undefined : prior?.state, nativeRef)
  const read = await readForward(path, prior?.scannedTo ?? 0, step, open, stopped)
  if (!read) return null
  const { reader } = read
  return {
    found: { buckets: bucketize(reader.entries()), reset: read.from === 0 },
    next: read.next,
    state: reader.state(),
    again: read.cut,
    bytes: read.bytes,
  }
}
