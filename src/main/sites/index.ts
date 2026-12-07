/**
 * The Sites tab's plumbing: one list from every reader, each failing reader turned into the problem the tab shows, the
 * network sources fetched when the tab asks, and a site's address opened from what was read. The readers come in from
 * the launch (app.ts); nothing here knows a store.
 */
import type { DatabaseSync } from 'node:sqlite'
import { msFromIso } from '../../shared/dates'
import { errorMessage } from '../../shared/errors'
import { SITES_REFRESH_AFTER_MS, type Site, type SiteList, type SiteProblem, type SiteSourceId } from '../../shared/sites'
import { getExternalSession } from '../store/external'
import { getRun, refsOfSession } from '../store/runs'
import { outsideTitle, runTitle } from '../sessions'
import type { SessionOf, SiteReader } from './types'

/** The longest key the renderer may name. */
const KEY_MAX = 512

/** Newest first by when it was last updated (unknown last), then by title, so two reads list the same order. */
function compareSites(a: Site, b: Site): number {
  const [at, bt] = [msFromIso(a.updatedAt) ?? -Infinity, msFromIso(b.updatedAt) ?? -Infinity]
  return bt - at || a.title.localeCompare(b.title) || a.key.localeCompare(b.key)
}

export interface SitesHub {
  /** Every reader's sites now, newest first, with each failing reader's problem. Never fetches. */
  list(): Promise<SiteList>
  /**
   * Fetches the network sources again, each only when `force` or its last fetch is older than SITES_REFRESH_AFTER_MS;
   * tells the windows once (onChange) when a fetch found something different. A failed fetch is a problem its read
   * shows, and counts as stale, so the next arrival fetches again.
   */
  refresh(force?: boolean): Promise<void>
  /** A session's records showed a site published, updated or deleted: tells the windows. */
  changed(): void
  /** The address of the site `key` names, as the sources last listed it; rejects when none lists it. */
  link(key: unknown): Promise<string>
  /** Stops every reader's fetch; settles once each is gone. */
  dispose(): Promise<void>
}

export function sitesHub(readers: SiteReader[], { onChange, now = Date.now }: { onChange: () => void; now?: () => number }): SitesHub {
  const fetchedAt = new Map<SiteSourceId, number>()
  // Each listed site's address by key, from the last list: what Open takes, with no read of every source per click.
  let addresses = new Map<string, string>()
  async function list(): Promise<SiteList> {
    const sites: Site[] = []
    const problems: SiteProblem[] = []
    const reads = await Promise.allSettled(readers.map((r) => r.read()))
    reads.forEach((read, i) => {
      if (read.status === 'fulfilled') sites.push(...read.value)
      else problems.push({ source: readers[i]!.id, message: errorMessage(read.reason) })
    })
    addresses = new Map(sites.map((s) => [s.key, s.url]))
    return { sites: sites.sort(compareSites), problems }
  }
  return {
    list,
    async refresh(force = false) {
      const changed = await Promise.all(
        readers.map(async (r) => {
          if (!r.refresh) return false
          const at = fetchedAt.get(r.id)
          if (!force && at !== undefined && now() - at < SITES_REFRESH_AFTER_MS) return false
          let result
          try {
            result = await r.refresh(force)
          } catch (err) {
            // A reader that rejects (its binary lookup threw) fails alone: the others' changes still tell the windows.
            console.warn(`[sites] ${r.id} refresh failed: ${errorMessage(err)}`)
            result = { changed: false, ok: false }
          }
          const { changed, ok } = result
          // A fetch that failed is not fresh: the next arrival fetches again. One that was stopped leaves it to the
          // fetch that replaced it.
          if (ok === true) fetchedAt.set(r.id, now())
          else if (ok === false) fetchedAt.delete(r.id)
          return changed
        }),
      )
      if (changed.some(Boolean)) onChange()
    },
    changed: onChange,
    async link(key) {
      if (typeof key !== 'string' || !key || key.length > KEY_MAX) throw new Error('Invalid site key')
      // A key the last list did not have (a site listed since in another window) reads the sources again.
      const url = addresses.get(key) ?? ((await list()), addresses.get(key))
      if (!url) throw new Error('This site is no longer listed.')
      return url
    },
    async dispose() {
      await Promise.all(readers.map((r) => r.dispose?.()))
    },
  }
}

/**
 * Where Orbit shows a provider session, for a site's session link, named as Orbit names it: a run under its native ref
 * (with its goal), else its outside row awaiting filing; null when Orbit lists neither.
 */
export const sessionOfIn =
  (db: DatabaseSync): SessionOf =>
  (provider, nativeRef) => {
    const refs = refsOfSession(db, provider, nativeRef)
    const run = refs.runs[0] && getRun(db, refs.runs[0].id)
    if (run) return { ref: { type: 'run', id: run.id }, goalId: run.goalId, title: runTitle(db, run) }
    const outside = refs.outside[0] && getExternalSession(db, refs.outside[0])
    return outside ? { ref: { type: 'outside', id: outside.id }, goalId: null, title: outsideTitle(outside) } : null
  }
