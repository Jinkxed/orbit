/**
 * The Sites tab's plumbing: one list from every reader, each failing reader turned into the problem the tab shows, the
 * network sources fetched when the tab asks, and a site's address opened from what was read. The readers come in from
 * the launch (app.ts); nothing here knows a store.
 */
import type { DatabaseSync } from 'node:sqlite'
import { msFromIso } from '../../shared/dates'
import { errorMessage } from '../../shared/errors'
import { sitePinIndex, type SitePin } from '../../shared/siteGroups'
import { SITES_REFRESH_AFTER_MS, type Site, type SiteList, type SiteProblem, type SiteSourceId } from '../../shared/sites'
import { getExternalSession } from '../store/external'
import { getRun, refsOfSession } from '../store/runs'
import { outsideTitle, runTitle } from '../sessions'
import type { CollectionSite } from '../../shared/siteCollections'
import type { SiteCollectionsReader } from './mcp/reader'
import type { RefreshResult, SessionOf, SiteEdits, SiteReader } from './types'

/** The longest key the renderer may name. */
const KEY_MAX = 512

/** Newest first by when it was last updated (unknown last), then by title, so two reads list the same order. */
function compareSites(a: Site, b: Site): number {
  const [at, bt] = [msFromIso(a.updatedAt) ?? -Infinity, msFromIso(b.updatedAt) ?? -Infinity]
  return bt - at || a.title.localeCompare(b.title) || a.key.localeCompare(b.key)
}

export interface SitesHub {
  /** ChatGPT's current local latest-edit metadata. These lookups never fetch. */
  chatgptEdits?: SiteEdits
  codexAccountChanged?(): void
  /** Every reader's sites now, newest first, with each failing reader's problem. Never fetches. */
  list(): Promise<SiteList>
  collectionHint?: SiteCollectionsReader['collectionHint']
  /**
   * The last list read, for search: read again (list) only when none is held, or a change since (a fetch that found
   * something, a session that published, a title or address changed) let it go.
   */
  lastList(): Promise<SiteList>
  /** Direct links from the current local listing, without fetching or resolving publishing sessions. */
  pins(keys: string[]): Promise<SitePin[]>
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
  /** Changes a collection site's title through its collection (site MCPs); resolves with the site as it now is. */
  changeTitle(collectionKey: string, id: string, title: string, expectedServer?: string): Promise<CollectionSite>
  /** Changes a collection site's address; `confirmed` is the explicit confirm of a change that breaks the old link. */
  changeAddress(collectionKey: string, id: string, name: string, confirmed: boolean, expectedServer?: string): Promise<CollectionSite>
  /** Stops every reader's fetch; settles once each is gone. */
  dispose(): Promise<void>
}

/** The key the site collections' last read is kept under, beside the readers' ids. */
const COLLECTIONS = 'site-collections' as const

/**
 * `collections`: the site MCPs' collections (mcp/reader.ts), each a section of its own, read and fetched beside the
 * readers; their sites open by key as the readers' do.
 */
export function sitesHub(
  readers: SiteReader[],
  { onChange, now = Date.now, collections }: { onChange: (accountChanged?: true) => void; now?: () => number; collections?: SiteCollectionsReader },
): SitesHub {
  // Every fetching source: the network readers, then the collections.
  const fetchers: { id: SiteSourceId | typeof COLLECTIONS; refresh(force?: boolean): Promise<RefreshResult>; savedAt?: number | null }[] = [
    ...readers.flatMap((r) => (r.refresh ? [{ id: r.id, refresh: (force?: boolean) => r.refresh!(force), savedAt: r.savedAt }] : [])),
    ...(collections ? [{ id: COLLECTIONS, refresh: (force?: boolean) => collections.refresh(force), savedAt: collections.savedAt }] : []),
  ]
  // A saved copy (a past launch's fetch) is as fresh as a fetch this launch made.
  const fetchedAt = new Map<SiteSourceId | typeof COLLECTIONS, number>(fetchers.flatMap((f) => (f.savedAt != null ? [[f.id, f.savedAt]] : [])))
  const chatgpt = readers.find(r => r.id === 'chatgpt-sites')
  let account = 0
  // Each listed site's address by key, from the last list: what Open takes, with no read of every source per click.
  let addresses = new Map<string, string>()
  let last: Promise<SiteList> | null = null
  // Keep the shortcut index even for a partial listing. Search can retry independently.
  let shortcuts: Promise<ReturnType<typeof sitePinIndex>> | null = null
  const changed = (accountChanged?: true) => {
    shortcuts = null
    last = null
    if (accountChanged) onChange(true)
    else onChange()
  }
  async function list(mode?: 'pins'): Promise<SiteList> {
    const started = account
    const sites: Site[] = []
    const problems: SiteProblem[] = []
    const reads = await Promise.allSettled(readers.map((r) => r.read(mode)))
    if (account !== started) return list(mode)
    reads.forEach((read, i) => {
      if (read.status === 'fulfilled') sites.push(...read.value)
      else problems.push({ source: readers[i]!.id, message: errorMessage(read.reason) })
    })
    const listed = collections?.read() ?? []
    addresses = new Map([...sites.map((s): [string, string] => [s.key, s.url]), ...listed.flatMap((c) => c.sites.flatMap((s): [string, string][] => (s.url ? [[s.key, s.url]] : [])))])
    return { sites: mode ? sites : sites.sort(compareSites), problems, collections: listed, collectionProblems: collections?.problems() ?? [] }
  }
  const read = (): Promise<SiteList> => {
    shortcuts = null
    const reading = list()
    last = reading
    // A read that failed, or where a source or collection could not be read, is not held: the next search reads again.
    reading.then(
      (l) => last === reading && (l.problems.length > 0 || l.collectionProblems.length > 0 || l.collections.some((c) => c.error)) && (last = null),
      () => last === reading && (last = null),
    )
    return reading
  }
  // A change through a collection lets the held list go once it has landed, so no search holds the list from before it.
  const thenForget = async <T>(change: Promise<T>): Promise<T> => {
    try {
      return await change
    } finally {
      shortcuts = null
      last = null
    }
  }
  return {
    list: read,
    chatgptEdits: chatgpt?.edits,
    codexAccountChanged() {
      account++
      chatgpt?.accountChanged?.()
      fetchedAt.delete('chatgpt-sites')
      addresses.clear()
      changed(true)
    },
    collectionHint: collections?.collectionHint,
    lastList: () => last ?? read(),
    async pins(keys) {
      if (!shortcuts) {
        const index = (last ?? list('pins')).then(sitePinIndex)
        shortcuts = index
        index.catch(() => { if (shortcuts === index) shortcuts = null })
      }
      return (await shortcuts)(keys)
    },
    async refresh(force = false) {
      const results = await Promise.all(
        fetchers.map(async (r) => {
          // A fetch time ahead of now (the clock set back since) is no fresh fetch.
          const age = now() - (fetchedAt.get(r.id) ?? -Infinity)
          if (!force && age >= 0 && age < SITES_REFRESH_AFTER_MS) return false
          const started = account
          let result
          try {
            result = await r.refresh(force)
          } catch (err) {
            // A reader that rejects (its binary lookup threw) fails alone: the others' changes still tell the windows.
            console.warn(`[sites] ${r.id} refresh failed: ${errorMessage(err)}`)
            result = { changed: false, ok: false }
          }
          if (r.id === 'chatgpt-sites' && started !== account) return false
          const { changed: found, ok } = result
          // A fetch that failed is not fresh: the next arrival fetches again. One that was stopped leaves it to the
          // fetch that replaced it.
          if (ok === true) fetchedAt.set(r.id, now())
          else if (ok === false) fetchedAt.delete(r.id)
          return found
        }),
      )
      if (results.some(Boolean)) changed()
    },
    changed,
    async link(key) {
      if (typeof key !== 'string' || !key || key.length > KEY_MAX) throw new Error('Invalid site key')
      // A key the last list did not have (a site listed since in another window) reads the sources again.
      const url = addresses.get(key) ?? ((await list()), addresses.get(key))
      if (!url) throw new Error('This site is no longer listed.')
      return url
    },
    async changeTitle(collectionKey, id, title, expectedServer) {
      if (!collections) throw new Error('No site collection is listed.')
      return thenForget(collections.changeTitle(collectionKey, id, title, expectedServer))
    },
    async changeAddress(collectionKey, id, name, confirmed, expectedServer) {
      if (!collections) throw new Error('No site collection is listed.')
      return thenForget(collections.changeAddress(collectionKey, id, name, confirmed, expectedServer))
    },
    async dispose() {
      await Promise.all([...readers.map((r) => r.dispose?.()), collections?.dispose()])
    },
  }
}

/**
 * Where Orbit shows a provider session, for a site's session link, named as Orbit names it: a run under its native ref,
 * else its outside row awaiting filing; null when Orbit lists neither.
 */
export const sessionOfIn =
  (db: DatabaseSync): SessionOf =>
  (provider, nativeRef) => {
    const refs = refsOfSession(db, provider, nativeRef)
    const run = refs.runs[0] && getRun(db, refs.runs[0])
    if (run) return { ref: { type: 'run', id: run.id }, title: runTitle(db, run) }
    const outside = refs.outside[0] && getExternalSession(db, refs.outside[0])
    return outside ? { ref: { type: 'outside', id: outside.id }, title: outsideTitle(outside) } : null
  }
