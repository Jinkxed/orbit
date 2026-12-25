/**
 * Search beyond sessions: the tasks the Tasks tab lists, the sites the Sites tab last read and the standing agents the
 * Agents tab last read, each matched in main from what it already holds (nothing is fetched for a search).
 */
import { expandHome } from './outside'
import type { SiteList } from './sites'
import { SITE_SOURCES } from './sites'
import { STANDING_SOURCES } from './standing'
import type { StandingList } from './standing'
import { searchTerms } from './text'
import { sectionTodos } from './todos'
import type { NormalizedEvent, Provider, SessionHit, Todo } from './types'
import { PLUGIN_CONTEXT, withoutOrbitContext } from './orbitContext'

export const hasTrigram = (term: string): boolean => [...term].length >= 3

// This selector is also embedded in the isolated mobile search worker. Keep it
// self-contained. A recorded instruction can itself quote the plugin banner.
export function authoredText(event: Pick<Extract<NormalizedEvent, { type: 'message' }>,
  'role' | 'text' | 'composerRequest' | 'requiresFreshInputs'>, first: string | undefined, banner: string) {
  if (event.role !== 'user') return event.text
  return event.composerRequest ?? (event.requiresFreshInputs ? first ?? event.text.split(banner, 1)[0]! : event.text)
}

/** Match the composer's words, excluding context Orbit attached before sending. */
export function recordedMessageText(event: Extract<NormalizedEvent, { type: 'message' }>): string {
  if (event.role === 'assistant') return event.text.trim()
  return withoutOrbitContext(authoredText(event, undefined, PLUGIN_CONTEXT))
}

// Keep a verbatim anchor for the thread, including markdown and line breaks.
export function messageExcerpt(role: 'user' | 'assistant', text: string, terms: string[]): NonNullable<SessionHit['message']> {
  const term = terms.find(hasTrigram)!
  const at = Math.max(0, text.toLowerCase().indexOf(term.toLowerCase()))
  let start = Math.max(0, at - 24)
  let end = at + term.length + 96
  if (/[\uDC00-\uDFFF]/.test(text[start] ?? '')) start--
  if (/[\uDC00-\uDFFF]/.test(text[end] ?? '')) end++
  const snippet = text.slice(start, end)
  // Repeated boilerplate can have the same excerpt but only one message holds the whole query.
  const lower = snippet.toLowerCase()
  const remaining = terms.filter(t => !lower.includes(t.toLowerCase()))
  return remaining.length ? { role, snippet, remaining } : { role, snippet }
}

/** An absolute or home-relative search folder as an absolute path, without trailing slashes except at root. */
export function searchFolderPath(folder: unknown, home: string): string {
  if (typeof folder !== 'string' || folder.includes('\0')) throw new Error('Invalid folder')
  const path = expandHome(folder, home)
  if (!path.startsWith('/')) throw new Error('Invalid folder')
  return path.replace(/\/+$/, '') || '/'
}

/** The most results of each kind a search answers with, as for sessions (SESSION_HITS_MAX). */
export const LIST_HITS_MAX = 20

/** Each section of the results shows this many until its Show more row is chosen, so one long section never hides the rest. */
export const SECTION_SHOWN = 5

/** A task matching a search: what its result line shows, and the id its row on the Tasks tab is found by. */
export interface TaskHit {
  id: string
  text: string
  state: Todo['state']
  /** The day it is due, YYYY-MM-DD; null when it has none. */
  dueOn: string | null
}

/** A site matching a search, from a source or a site collection; `key` finds its row on the Sites tab. */
export interface SiteHit {
  key: string
  title: string
  /** Its address; null when a collection's site has none now. */
  url: string | null
  /** The provider whose mark it carries: a source's provider, or the CLI a collection signs in with. */
  provider: Provider
  /** Where the Sites tab lists it: the source's name or the collection's label. */
  where: string
  /** ISO time it was last published or changed; null when unknown. */
  updatedAt: string | null
}

/** A standing agent matching a search; `key` finds its row on the Agents tab. */
export interface AgentHit {
  key: string
  name: string
  provider: Provider
  /** Where the Agents tab's source is named: Claude scheduled tasks, Codex Cloud and so on. */
  where: string
  /** ISO time of its latest run; null when it has not run. */
  lastRunAt: string | null
}

/** What the lists hold to search, each as its tab reads it; a list not read (no hub) is null and finds nothing. */
export interface SearchLists {
  /** As todos.list answers; only the ones the Tasks tab shows on `today` are searched. */
  todos: Todo[]
  /** Today, YYYY-MM-DD, local. */
  today: string
  sites: SiteList | null
  standing: StandingList | null
}

/** The tasks, sites and agents matching a query, each best first and at most LIST_HITS_MAX. */
export interface ListHits {
  tasks: TaskHit[]
  sites: SiteHit[]
  agents: AgentHit[]
}

/**
 * The items whose fields hold every word of the query, each as a case-insensitive substring of one of its fields;
 * those whose first field (the name it shows) holds every word come first, each group in the list's own order.
 */
function matching<T>(items: T[], terms: string[], fields: (item: T) => (string | null)[]): T[] {
  if (terms.length === 0) return []
  const words = terms.map((t) => t.toLocaleLowerCase())
  const named: T[] = []
  const rest: T[] = []
  for (const item of items) {
    const [name = '', ...others] = fields(item).map((f) => (f ?? '').toLocaleLowerCase())
    if (words.every((w) => name.includes(w))) named.push(item)
    else if (words.every((w) => name.includes(w) || others.some((f) => f.includes(w)))) rest.push(item)
  }
  return [...named, ...rest].slice(0, LIST_HITS_MAX)
}

/** A null query is the palette's initial list, drawn from the tabs already in memory. */
export function searchLists(query: string | null, { todos, today, sites, standing }: SearchLists): ListHits {
  const terms = query === null ? null : searchTerms(query)
  function pick<T>(items: T[], fields: (item: T) => (string | null)[], date: (item: T) => string | null): T[] {
    if (terms) return matching(items, terms, fields)
    return [...items].sort((a, b) => (date(b) ?? '').localeCompare(date(a) ?? '')).slice(0, SECTION_SHOWN)
  }
  // Only what the tab shows: every open task of any kind (Yours, Agent work, Checks) and those closed this week
  // (todos.list sends a day more of closed ones than Done this week keeps), so a picked task is always there to land
  // on; open ones before closed ones, in todos.list's order.
  const done = new Set(sectionTodos(todos, today).done)
  const tasks = pick(todos.filter((t) => t.state === 'open' || done.has(t)), (t) => [t.text, t.source?.title ?? null], (t) => t.closedAt ?? t.createdAt).map(
    (t): TaskHit => ({ id: t.id, text: t.text, state: t.state, dueOn: t.dueOn }),
  )
  const siteItems: SiteHit[] = [
    ...(sites?.collections ?? []).flatMap((c) =>
      c.sites.map((s): SiteHit => ({ key: s.key, title: s.title, url: s.url, provider: c.via, where: c.label, updatedAt: s.updatedAt })),
    ),
    ...(sites?.sites ?? []).map(
      (s): SiteHit => ({ key: s.key, title: s.title, url: s.url, provider: s.provider, where: SITE_SOURCES[s.source].name, updatedAt: s.updatedAt }),
    ),
  ]
  const agents = pick(standing?.agents ?? [], (a) => [a.name], (a) => a.lastRun?.at ?? null).map(
    (a): AgentHit => ({ key: a.key, name: a.name, provider: a.provider, where: STANDING_SOURCES[a.source].name, lastRunAt: a.lastRun?.at ?? null }),
  )
  return { tasks, sites: pick(siteItems, (s) => [s.title, s.url], (s) => s.updatedAt), agents }
}
