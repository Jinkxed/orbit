/**
 * The Agents tab's plumbing: the hub that keeps every reader's last result and tells the windows when one changed, a
 * failing reader turned into the problem the tab shows, and the link that opens one agent. The readers come in from the
 * launch (app.ts); nothing here knows a store.
 */

import { msFromIso } from '../../shared/dates'
import { errorMessage } from '../../shared/errors'
import {
  STANDING_REFRESH_AFTER_MS, type StandingAgent, type StandingList, type StandingProblem, type StandingSourceId, type StandingState,
} from '../../shared/standing'
import { latestFetch } from '../latestFetch'
import { coalesced } from '../serial'
import type { StandingReader } from './types'

/** The longest key or run id the renderer may name. */
export const STANDING_ID_MAX = 512

/** The schemes a standing agent's link may open with: a provider app's deep link, or a page on the web. */
const OPENABLE_SCHEMES = new Set(['claude:', 'codex:', 'https:'])

/** How long a burst of writes to a watched store (the Codex app's database) is collected into one read, in ms. */
export const STANDING_WATCH_MS = 1_000

/** Where a state sorts: what waits on Chad first, then what failed, then what runs, then the rest. */
const STATE_RANK: Record<StandingState, number> = { 'needs-you': 0, failed: 1, running: 2, scheduled: 3, paused: 3, done: 3, idle: 3 }

/**
 * The tab's order: by state rank, then the soonest next run, then (for those with none) the newest last run, then the
 * name, so two reads of the same stores list the same order.
 */
function compareAgents(a: StandingAgent, b: StandingAgent): number {
  const rank = STATE_RANK[a.state] - STATE_RANK[b.state]
  if (rank) return rank
  const [nextA, nextB] = [msFromIso(a.nextRunAt), msFromIso(b.nextRunAt)]
  if (nextA !== null || nextB !== null) {
    if (nextA === null) return 1
    if (nextB === null) return -1
    if (nextA !== nextB) return nextA - nextB
  }
  const [lastA, lastB] = [msFromIso(a.lastRun?.at), msFromIso(b.lastRun?.at)]
  if (lastA !== lastB) return (lastB ?? -Infinity) - (lastA ?? -Infinity)
  return a.name.localeCompare(b.name)
}

/** A failed manual lookup can report a problem alongside the last known rows. */
type SourceResult = { agents: StandingAgent[]; problem?: StandingProblem }

/** One source in the hub: its last read and that read's text (what a change is judged by), and the read under way. */
interface SourceEntry {
  result: SourceResult | null
  text: string | null
  /** Reads it, one at a time: an invalidate during a read reads once more after it (coalesced). */
  read: () => Promise<void>
  /** The read under way, while one is. */
  reading: Promise<void> | null
  /** A read since the last onChange found something different. */
  changed: boolean
  /** When its refresh last finished (epoch ms); null before the first. */
  fetchedAt: number | null
  manual?: ReturnType<typeof latestFetch<void>>
  manualProblem?: StandingProblem
}

export interface StandingHub {
  /** Every reader's agents as last read, sorted, with each failing reader's problem; a source never read is read first. */
  list(): Promise<StandingList>
  /** What the last reads hold, reading no source: a source never read adds nothing. */
  held(): Promise<StandingList>
  /**
   * Reads `source` again; when what it read differs from its last read, or it is the source's first read, the windows
   * are told once (onChange).
   */
  invalidate(source: StandingSourceId, mode?: 'if-unread'): Promise<void>
  /**
   * On a click, also calls manualRefresh for stores otherwise updated by scans or subscriptions.
   * Fetches the network sources again (the readers with a refresh), each only when `force` or its last fetch is older
   * than STANDING_REFRESH_AFTER_MS, then reads it again (invalidate). A failed fetch is only logged: its reader's read()
   * says what went wrong, as its problem. A fetch counts as fresh only when it worked (the read after it is no problem),
   * so the next arrival fetches again after a failed one. Forced (Chad's Refresh), a fetch still running is replaced by
   * a new one, and every other source is read again too, so a store whose change no one noticed shows.
   */
  refresh(force?: boolean): Promise<void>
  /** The checked link for an agent's key, or one of its runs (standingLink). */
  link(key: unknown, runId?: unknown): Promise<string>
  /**
   * Stops every reader (a fetch under way) and every read after: Orbit quits. Settles once every reader's dispose has
   * (a fetch's process exited, its scratch folder removed), for the quit's bounded cleanup.
   */
  dispose(): Promise<void>
}

/**
 * The hub between the readers and the windows. It keeps each source's last result, so a list answers from memory, and
 * reads one source again only when something says its store moved (invalidate: the session scan, the Codex database's
 * watch, a fetch); a read that changed nothing tells no one, so a scan every minute is not a broadcast every minute.
 * Reads of one source never overlap: an invalidate during a read reads once more after it.
 */
export function standingHub(readers: StandingReader[], { onChange, now = Date.now }: { onChange: () => void; now?: () => number }): StandingHub {
  let disposed = false
  const entries = new Map<StandingSourceId, SourceEntry>(
    readers.map((reader) => {
      const entry: SourceEntry = {
        result: null,
        text: null,
        read: coalesced(
          async () => {
            if (await readOnce(reader, entry)) entry.changed = true
          },
          {
            stopped: () => disposed,
            settled: () => {
              entry.reading = null
              if (!entry.changed || disposed) return
              entry.changed = false
              onChange()
            },
          },
        ),
        reading: null,
        changed: false,
        fetchedAt: null,
      }
      const manual = reader.manualRefresh
      if (manual) {
        entry.manual = latestFetch(async (signal) => {
          try {
            await manual(signal)
            if (!signal.aborted) delete entry.manualProblem
          } catch (err) {
            if (!signal.aborted) entry.manualProblem = { source: reader.id, message: errorMessage(err) }
          }
          if (!signal.aborted) await read(reader.id)
        }, undefined)
      }
      return [reader.id, entry]
    }),
  )

  /** One read of `reader` into its entry; true when it differs from the last one. */
  async function readOnce(reader: StandingReader, entry: SourceEntry): Promise<boolean> {
    let result: SourceResult
    try {
      result = { agents: await reader.read() }
      const warning = reader.warning?.()
      if (warning) result.problem = { source: reader.id, message: warning }
      else if (entry.manualProblem) result.problem = entry.manualProblem
    } catch (err) {
      result = { agents: [], problem: { source: reader.id, message: errorMessage(err) } }
    }
    const text = JSON.stringify(result)
    const changed = entry.text !== null && text !== entry.text
    entry.result = result
    entry.text = text
    return changed
  }

  /** Every source's last read, sorted, with each failing source's problem; a source never read adds nothing. */
  function held(): StandingList {
    const agents: StandingAgent[] = []
    const problems: StandingProblem[] = []
    for (const r of readers) {
      const result = entries.get(r.id)!.result
      if (!result) continue
      agents.push(...result.agents)
      if (result.problem) problems.push(result.problem)
    }
    return { agents: agents.sort(compareAgents), problems }
  }

  function read(source: StandingSourceId): Promise<void> {
    const entry = entries.get(source)
    if (!entry || disposed) return Promise.resolve()
    entry.reading = entry.read()
    return entry.reading
  }

  return {
    async list() {
      // A source never read is read first; one whose first read is under way is waited on, not read again.
      const firstReads = [...entries].map(([source, entry]) => (entry.result ? null : (entry.reading ?? read(source))))
      await Promise.all(firstReads)
      return held()
    },
    held: async () => held(),
    invalidate(source, mode) {
      // A first read the store prompted (a scan's end, a watch) tells the windows too, even when a list() began it: a
      // window holding no list (it asked held() before any read) reads it then, the nav's Agents count. A first read a
      // list() alone asks for answers that list, and tells no one.
      const entry = entries.get(source)
      if (mode === 'if-unread' && entry?.result) return Promise.resolve()
      if (entry && entry.text === null) entry.changed = true
      if (mode === 'if-unread' && entry?.reading) return entry.reading
      return read(source)
    },
    async refresh(force = false) {
      await Promise.all(
        readers.map(async (reader) => {
          const entry = entries.get(reader.id)!
          if (force && entry.manual) return entry.manual.refresh(true)
          const fetches = reader.refresh && (force || entry.fetchedAt === null || now() - entry.fetchedAt >= STANDING_REFRESH_AFTER_MS)
          if (!fetches && !force) return
          if (!fetches) return read(reader.id)
          let fetched = true
          try {
            await reader.refresh!(force)
          } catch (err) {
            fetched = false
            console.warn(`[standing] ${reader.id} refresh failed: ${errorMessage(err)}`)
          }
          await read(reader.id)
          // A fetch that failed (its reader's read is now a problem) is not fresh: the next arrival fetches again.
          entry.fetchedAt = fetched && entry.result && !entry.result.problem ? now() : null
        }),
      )
    },
    link: (key, runId) => standingLink(readers, key, runId),
    async dispose() {
      disposed = true
      await Promise.all(readers.flatMap((reader) => [reader.dispose?.(), entries.get(reader.id)?.manual?.dispose()]))
    },
  }
}

/**
 * What a session scan's end reads again: the Claude desktop app's tasks when the scan read Claude's app state
 * (`claudeRead`), whose runs it holds; and the Codex app's automations every time, one narrow query, so a database
 * created after launch, or a write its watch missed (the folder was not there yet, the watch stopped), shows within a
 * scan. The hub tells the windows only when a read changed.
 */
export function invalidateAfterScan(hub: Pick<StandingHub, 'invalidate'>, claudeRead: boolean): void {
  if (claudeRead) void hub.invalidate('claude-desktop')
  void hub.invalidate('codex-app')
  // A window can open after the first scan's broadcasts. Include saved failures in held()
  // even then, without fetching from the provider or repeating the local read on later scans.
  void hub.invalidate('claude-cloud', 'if-unread')
}

/** A string the renderer sent, checked: non-empty and at most STANDING_ID_MAX characters. */
function boundedId(v: unknown, what: string): string {
  if (typeof v !== 'string' || !v || v.length > STANDING_ID_MAX) throw new Error(`Invalid ${what}`)
  return v
}

/**
 * The link that opens a standing agent (`key`, `<source>:<id>`) or one of its runs (`runId`), from the reader the key's
 * source names, asked with the id alone. Both come from the renderer and are checked here. Rejects when no reader has
 * that source or the reader has no link for it.
 */
export async function standingLink(readers: StandingReader[], key: unknown, runId?: unknown): Promise<string> {
  const k = boundedId(key, 'agent key')
  const run = runId === undefined || runId === null ? undefined : boundedId(runId, 'run id')
  const colon = k.indexOf(':')
  if (colon <= 0 || colon === k.length - 1) throw new Error('Invalid agent key')
  const reader = readers.find((r) => r.id === k.slice(0, colon))
  if (!reader) throw new Error(`No source reads ${k.slice(0, colon)} agents`)
  const link = await reader.link(k.slice(colon + 1), run)
  if (!link) throw new Error('This agent has nothing to open.')
  return link
}

/**
 * `link` if it opens in a provider's app (claude://, codex://) or on the web (https://); throws for any other scheme
 * (file:, javascript:, plain http:) or a link that does not parse. The readers build links from what a store holds,
 * so the store's text never reaches the shell unchecked.
 */
export function openableLink(link: string): string {
  let protocol: string
  try {
    protocol = new URL(link).protocol
  } catch {
    throw new Error('This agent has no link Orbit can open.')
  }
  if (!OPENABLE_SCHEMES.has(protocol)) throw new Error(`Orbit does not open ${protocol} links.`)
  return link
}
