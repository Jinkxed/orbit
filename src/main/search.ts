import { todayLocal } from '../shared/dates'
import { errorMessage } from '../shared/errors'
import { searchLists } from '../shared/search'
import type { SiteList } from '../shared/sites'
import type { StandingList } from '../shared/standing'
import type { SearchHit, SearchResults, SessionHit, Todo } from '../shared/types'

/** Where a search reads each kind from; a hub not made (no sites or standing reader at this launch) is undefined. */
export interface SearchSources {
  /** The tracked sessions matching (searchSessions). */
  sessions(): SessionHit[]
  /** The goal index's hits (store/search). */
  hits(): SearchHit[]
  /** The tasks as todos.list answers. */
  todos(): Todo[]
  /** The Sites tab's last read (SitesHub.lastList). */
  sites(): Promise<SiteList> | undefined
  /** The Agents tab's last read, never a fetch. */
  standing(): Promise<StandingList> | undefined
}

/**
 * One search's whole answer: sessions, the goal index, then tasks, sites and agents. Each kind is read on its own: one
 * that cannot be read finds nothing and is named in `error` with why, beside what the others found; the search fails
 * only when every kind failed.
 */
export async function searchEverything(query: string, from: SearchSources): Promise<SearchResults> {
  // Each kind's failure in kind order, whatever order they settle in; a kind with no hub at this launch is absent.
  const failed: (string | undefined)[] = []
  let absent = 0
  let at = 0
  const read = async <T>(label: string, get: () => T | Promise<T> | undefined): Promise<T | null> => {
    const slot = at++
    try {
      const found = await get()
      if (found === undefined) absent++
      return found ?? null
    } catch (err) {
      const why = errorMessage(err)
      failed[slot] = `${label} could not be searched: ${/[.!?]$/.test(why) ? why : `${why}.`}`
      return null
    }
  }
  const reads = [
    read('Sessions', () => from.sessions()),
    read('Goals, decisions, files and runs', () => from.hits()),
    read('Tasks', () => from.todos()),
    read('Sites', () => from.sites()),
    read('Agents', () => from.standing()),
  ] as const
  const [sessions, hits, todos, sites, standing] = await Promise.all(reads)
  const errors = failed.filter((e): e is string => e !== undefined)
  if (errors.length === reads.length - absent) throw new Error(errors.join(' '))
  return {
    sessions: sessions ?? [],
    hits: hits ?? [],
    ...searchLists(query, { todos: todos ?? [], today: todayLocal(), sites, standing }),
    ...(errors.length > 0 ? { error: errors.join(' ') } : {}),
  }
}
