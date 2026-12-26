import { createHash, type Hash } from 'node:crypto'
import { open } from 'node:fs/promises'
import type { DatabaseSync } from 'node:sqlite'
import { CLI_PROVIDERS, type CliProvider, isCliProvider } from '../../shared/types'
import { readForward, type RecordRead, scanRecords, type ScanOptions } from '../outside/sources/records'
import type { SessionSource } from '../outside/sources/types'
import { readThrough } from '../outside/thread/incremental'
import { readToEnd, revisionOf, splitLines } from '../outside/thread/tail'
import { COPILOT_READ_FLAGS } from '../providers/copilot/record'
import { NEWLINE } from '../byteLines'
import { serialByKey } from '../serial'
import { addRecordUsage, resetRecordUsage } from '../store/costs'
import { scansOf, setScan, type Scan } from '../store/scans'
import { CopilotUsageReader } from './copilot'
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
export const scanSessionUsage = (db: DatabaseSync, sources: SessionSource[], opts: UsageOptions = {}): Promise<boolean> =>
  oneUsageScanAtATime(db, async () => {
    // Order the durable retry after any older scan. Leave it due on hide or quit, and
    // never use a newly selected profile to read the previous CLI's final receipt.
    const released = opts.releasedCopilot
    if (released) {
      const home = sources.find(s => s.provider === 'copilot')?.recordLookup?.().root?.()
      if (home !== released.profile || !db.isOpen) return false
      const prior = scansOf(db, 'usage_scans', 'copilot', released.nativeRef)[0]
      const state = prior?.state
      if (state?.copilot?.profile && state.copilot.profile !== home) return false
      setScan(db, 'usage_scans', 'copilot', released.nativeRef, prior?.path ?? '', prior?.scannedTo ?? 0, 0,
        { ...state, copilot: { ...state?.copilot, profile: home } })
      if (opts.stopped?.()) return false
    }
    const visible = opts.copilotVisible?.() === false ? sources.filter(s => s.provider !== 'copilot') : sources
    return visible.length ? usagePass(db, visible, opts) : false
  })

const oneUsageScanAtATime = serialByKey<DatabaseSync>()

interface UsageOptions extends ScanOptions {
  copilotVisible?: () => boolean
  releasedCopilot?: { nativeRef: string; profile: string }
}

function usagePass(db: DatabaseSync, sources: SessionSource[], opts: UsageOptions): Promise<boolean> {
  // During automatic passes, leave space for other providers even if a large journal
  // keeps growing between checks. Named reads may use the entire pass.
  const budget = opts.passBytes ?? USAGE_PASS_BYTES
  const stepBytes = opts.readBytes ?? USAGE_READ_BYTES
  let copilotRoom = Math.max(stepBytes, opts.sessions ? budget : Math.floor(budget / 2))
  return scanRecords(db, sources, opts, {
    eligible: session => session.provider !== 'copilot' ||
      (opts.copilotVisible?.() !== false && (!!opts.sessions || copilotRoom >= stepBytes)),
    table: 'usage_scans',
    what: 'usage',
    providers: CLI_PROVIDERS,
    limit: USAGE_SCANS_PER_PASS,
    readBytes: USAGE_READ_BYTES,
    passBytes: USAGE_PASS_BYTES,
    // Its sessions are CLI_PROVIDERS', as `providers` says; the check only tells the reader so.
    read: ({ provider, nativeRef }, path, prior, { step, stopped, room }) => {
      if (provider === 'copilot') {
        const available = Math.min(room, copilotRoom)
        return readCopilotUsage(nativeRef, path, prior, step, stopped, available).then(read => {
          if (!opts.sessions) copilotRoom -= read?.bytes ?? available
          return read
        })
      }
      return isCliProvider(provider) ? readUsage(provider, nativeRef, path, prior, step, stopped) : Promise.resolve(null)
    },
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
}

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
  const openReader = (start: number) => new UsageLineReader(provider, start === 0 ? undefined : prior?.state, nativeRef)
  const read = await readForward(path, prior?.scannedTo ?? 0, step, openReader, stopped)
  if (!read) return null
  const { reader, next, cut: again, bytes } = read
  return {
    found: { buckets: bucketize(reader.entries()), reset: read.from === 0 },
    next, state: reader.state(), again, bytes,
  }
}

// A long journal may need several bounded passes even to verify its prefix. A continuation
// holds only hash state, never an open descriptor or transcript. A changed file starts afresh.
const verifying = new Map<string, { revision: string; offset: number; hash: Hash }>()

/** A native journal can be rewritten in place before it grows. Verify its prefix once, on the
 * same no-follow handle as the new lines. Only new complete lines reach the accounting reader.
 * Keep the total with that offset, without pricing tokens at another provider's rates. */
async function readCopilotUsage(
  nativeRef: string, path: string, prior: Scan | undefined, step: number, stopped: () => boolean, budget: number,
): Promise<RecordRead<UsageRead> | null> {
  const file = await open(path, COPILOT_READ_FLAGS)
  try {
    const info = await file.stat()
    if (!info.isFile()) throw new Error('Copilot history is not a regular file')
    const revision = revisionOf(info)
    const saved = verifying.get(path)
    const remember = (offset: number, hash: Hash) => {
      verifying.delete(path)
      if (verifying.size >= USAGE_SCANS_PER_PASS) verifying.delete(verifying.keys().next().value!)
      verifying.set(path, { revision, offset, hash })
    }
    let from = prior?.scannedTo ?? 0
    const resume = saved?.revision === revision && saved.offset <= from ? saved : undefined
    let hash = resume?.hash.copy() ?? createHash('sha256')
    const start = resume?.offset ?? 0
    const through = Math.min(from, start + budget)
    const verified = through - start
    const complete = await readThrough(file, start, through, chunk => hash.update(chunk), stopped)
    if (stopped()) return null
    if (!complete || budget - verified < step) {
      if (complete) remember(through, hash)
      return { found: { buckets: [], reset: false }, next: from, again: true, bytes: verified, state: prior?.state }
    }
    if (from && hash.copy().digest('hex') !== prior?.state?.copilot?.digest) {
      from = 0
      hash = createHash('sha256')
    }
    const { buf, size } = await readToEnd(file, from, step)
    const end = buf.lastIndexOf(NEWLINE) + 1
    const reader = new CopilotUsageReader(nativeRef, from ? prior?.state?.copilot : undefined)
    for (const line of splitLines(buf, from, 0, end)) reader.feed(line.text)
    const again = size - from > step
    const advance = !end && again ? step : end
    hash.update(buf.subarray(0, advance))
    if (again) remember(from + advance, hash.copy())
    else verifying.delete(path)
    const digest = hash.digest('hex')
    return {
      found: { buckets: [], reset: false }, next: from + advance, again, bytes: verified + buf.length,
      state: { copilot: { ...reader.state(), digest } },
    }
  } finally {
    await file.close()
  }
}
