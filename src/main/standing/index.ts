/**
 * The Agents tab's plumbing: the hub that keeps every reader's last result and tells the windows when one changed, a
 * failing reader turned into the problem the tab shows, and the link that opens one agent. The readers come in from the
 * launch (app.ts); nothing here knows a store.
 */

import { watch, type FSWatcher } from 'node:fs'
import { basename, dirname } from 'node:path'
import { msFromIso } from '../../shared/dates'
import { errorMessage } from '../../shared/errors'
import {
  STANDING_REFRESH_AFTER_MS, type StandingAgent, type StandingList, type StandingProblem, type StandingSourceId, type StandingState,
} from '../../shared/standing'
import type { StandingReader } from './types'

/** The longest key or run id the renderer may name. */
export const STANDING_ID_MAX = 512

/** The schemes a standing agent's link may open with: a provider app's deep link, or a page on the web. */
const OPENABLE_SCHEMES = new Set(['claude:', 'codex:', 'https:'])

/** How long a burst of writes to a watched store (the Codex app's database) is collected into one read, in ms. */
export const STANDING_WATCH_MS = 1_000

/** Where a state sorts: what waits on Chad first, then what failed, then what runs, then the rest. */
const STATE_RANK: Record<StandingState, number> = { 'needs-you': 0, failed: 1, running: 2, scheduled: 3, paused: 3, done: 3 }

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

/** One reader's last read: its agents, or the problem it threw. */
type SourceResult = { agents: StandingAgent[] } | { problem: StandingProblem }

/** One source in the hub: its last read and that read's text (what a change is judged by), and the read under way. */
interface SourceEntry {
  result: SourceResult | null
  text: string | null
  reading: Promise<void> | null
  /** Invalidated while a read was under way: read once more when it ends. */
  again: boolean
  /** When its refresh last finished (epoch ms); null before the first. */
  fetchedAt: number | null
}

export interface StandingHub {
  /** Every reader's agents as last read, sorted, with each failing reader's problem; a source never read is read first. */
  list(): Promise<StandingList>
  /** Reads `source` again; when what it read differs from its last read, the windows are told once (onChange). */
  invalidate(source: StandingSourceId): Promise<void>
  /**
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
  const entries = new Map<StandingSourceId, SourceEntry>(
    readers.map((r) => [r.id, { result: null, text: null, reading: null, again: false, fetchedAt: null }]),
  )
  const byId = new Map(readers.map((r) => [r.id, r]))
  let disposed = false

  /** One read of `reader` into its entry; true when it differs from the last one. */
  async function readOnce(reader: StandingReader, entry: SourceEntry): Promise<boolean> {
    let result: SourceResult
    try {
      result = { agents: await reader.read() }
    } catch (err) {
      result = { problem: { source: reader.id, message: errorMessage(err) } }
    }
    const text = JSON.stringify(result)
    const changed = entry.text !== null && text !== entry.text
    entry.result = result
    entry.text = text
    return changed
  }

  function read(source: StandingSourceId): Promise<void> {
    const reader = byId.get(source)
    const entry = entries.get(source)
    if (!reader || !entry || disposed) return Promise.resolve()
    if (entry.reading) {
      entry.again = true
      return entry.reading
    }
    entry.reading = (async () => {
      let changed = false
      try {
        do {
          entry.again = false
          if (await readOnce(reader, entry)) changed = true
        } while (entry.again && !disposed)
      } finally {
        // Cleared in the same step the loop last checked `again`, never a tick later: an invalidate between the two would
        // set `again` for a loop that has ended, and be lost.
        entry.reading = null
      }
      if (changed && !disposed) onChange()
    })()
    return entry.reading
  }

  return {
    async list() {
      // A source never read is read first; one whose first read is under way is waited on, not read again.
      const firstReads = [...entries].map(([source, entry]) => (entry.result ? null : (entry.reading ?? read(source))))
      await Promise.all(firstReads)
      const agents: StandingAgent[] = []
      const problems: StandingProblem[] = []
      for (const r of readers) {
        const result = entries.get(r.id)!.result
        if (!result) continue
        if ('agents' in result) agents.push(...result.agents)
        else problems.push(result.problem)
      }
      return { agents: agents.sort(compareAgents), problems }
    },
    invalidate: read,
    async refresh(force = false) {
      await Promise.all(
        readers.map(async (reader) => {
          const entry = entries.get(reader.id)!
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
          entry.fetchedAt = fetched && entry.result && 'agents' in entry.result ? now() : null
        }),
      )
    },
    link: (key, runId) => standingLink(readers, key, runId),
    async dispose() {
      disposed = true
      await Promise.all(readers.map((reader) => reader.dispose?.()))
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

/** A folder watch: calls back with the changed file's name (null when the platform does not say). */
export type WatchFolder = (folder: string, onEvent: (name: string | null) => void) => Pick<FSWatcher, 'close' | 'on'>

const watchFolder: WatchFolder = (folder, onEvent) =>
  watch(folder, { persistent: false }, (_event, name) => onEvent(name === null ? null : name.toString()))

/**
 * Calls `onChange` on each write to one of `paths` (a store and its SQLite -wal, say); the caller collects a burst.
 * Watches each path's folder, not recursively, and counts only those file names, so the store's other files (its -shm,
 * which a reader's own open touches) never count. A folder that does not exist is not watched (the provider is not
 * installed). Returns what stops every watch; nothing is told after it. `watch` is for tests.
 */
export function watchStandingFiles(paths: string[], onChange: () => void, watch: WatchFolder = watchFolder): () => void {
  let closed = false
  const byFolder = new Map<string, Set<string>>()
  for (const path of paths) {
    const names = byFolder.get(dirname(path)) ?? new Set<string>()
    names.add(basename(path))
    byFolder.set(dirname(path), names)
  }
  const watchers: Pick<FSWatcher, 'close'>[] = []
  for (const [folder, names] of byFolder) {
    try {
      const watcher = watch(folder, (name) => {
        // No name (a platform that does not say which file) counts: a missed change would leave the tab stale.
        if (!closed && (name === null || names.has(name))) onChange()
      })
      watcher.on('error', (err: unknown) => console.warn(`[standing] watching ${folder} stopped: ${errorMessage(err)}`))
      watchers.push(watcher)
    } catch {
      // The folder does not exist: nothing there to read yet.
    }
  }
  return () => {
    closed = true
    for (const watcher of watchers) watcher.close()
  }
}
