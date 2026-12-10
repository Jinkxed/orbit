import {
  DropdownMenu,
  DropdownMenuFooter,
  DropdownMenuList,
  MenuOption,
  Search as SearchField,
  Text,
} from '@orbit/design-system'
import { Circle, CircleCheck } from 'lucide-react'
import { forwardRef, useEffect, useId, useImperativeHandle, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { dueLabel } from '../../shared/dates'
import { errorMessage } from '../../shared/errors'
import { SECTION_SHOWN } from '../../shared/search'
import type { AgentHit, SiteHit, TaskHit } from '../../shared/search'
import { formatAgo } from '../../shared/status'
import type { Provider, SearchResults, SessionHit } from '../../shared/types'
import { HostBadge, type HostKey } from '../board/brands'
import { folderName } from '../board/folders'
import styles from './Search.module.css'

/** Typing settles this long before a search runs, so each keystroke is not its own query. */
const DEBOUNCE_MS = 150

/** A task, site or agent result picked: the tab it lives on, and its row's key there (a task's id, a site's or agent's key). */
export interface SearchTarget {
  view: 'for-you' | 'sites' | 'agents'
  key: string
  /** A site's provider, by which the host filter shows or hides it. */
  provider?: Provider
}

export interface SearchBarProps {
  /** Every tracked session (on the board or gone quiet off it), task, site and agent, searched in main. */
  search(query: string): Promise<SearchResults>
  /** Today, YYYY-MM-DD, for a task's due date. */
  today: string
  /** A session result was picked. */
  onOpenSession(session: SessionHit): void
  /** A task, site or agent result was picked. */
  onLand(target: SearchTarget): void
}

/** The sections, in screen order. */
type SectionId = 'sessions' | 'tasks' | 'sites' | 'agents'

/**
 * One result in screen order: a session, task, site or agent, or a section's Show more row (`hidden` results under it).
 */
type Item =
  | { kind: 'session'; session: SessionHit }
  | { kind: 'task'; task: TaskHit; target: SearchTarget }
  | { kind: 'site'; site: SiteHit; target: SearchTarget }
  | { kind: 'agent'; agent: AgentHit; target: SearchTarget }
  | { kind: 'more'; section: SectionId; hidden: number }

interface Section {
  id: SectionId
  label: string
  /** Every result the section has, as its items. */
  all: Item[]
  /** What it shows now: all of them once expanded, else the first SECTION_SHOWN and a Show more row. */
  shown: Item[]
}

/**
 * The search's answer for a query, and which asking it answers (a refocus asks again). On a failure, no results and
 * why; when only some kinds failed, the others' results with why (SearchResults.error).
 */
interface Answer extends SearchResults {
  query: string
  asked: number
}

const NO_RESULTS: SearchResults = { sessions: [], tasks: [], sites: [], agents: [] }

/** Each section's results as items, in screen order; a section with none is left out. */
function sectionsOf(results: SearchResults, expanded: ReadonlySet<SectionId>): Section[] {
  const kinds: { id: SectionId; label: string; all: Item[] }[] = [
    { id: 'sessions', label: 'Sessions', all: results.sessions.map((session) => ({ kind: 'session', session })) },
    { id: 'tasks', label: 'Tasks', all: results.tasks.map((task) => ({ kind: 'task', task, target: { view: 'for-you', key: task.id } })) },
    {
      id: 'sites',
      label: 'Sites',
      all: results.sites.map((site) => ({ kind: 'site', site, target: { view: 'sites', key: site.key, provider: site.provider } })),
    },
    { id: 'agents', label: 'Agents', all: results.agents.map((agent) => ({ kind: 'agent', agent, target: { view: 'agents', key: agent.key } })) },
  ]
  return kinds
    .filter((k) => k.all.length > 0)
    .map((k) => {
      const hidden = expanded.has(k.id) ? 0 : Math.max(0, k.all.length - SECTION_SHOWN)
      const shown = hidden > 0 ? [...k.all.slice(0, SECTION_SHOWN), { kind: 'more' as const, section: k.id, hidden }] : k.all
      return { ...k, shown }
    })
}

/** A result's first line: its mark (a host, or a task's state) in the fixed box, then its name as stored. */
const named = (mark: ReactNode, name: string) => (
  <span className={styles.labelRow}>
    <span className={styles.mark}>{mark}</span>
    <span className={styles.verbatim} title={name}>
      {name}
    </span>
  </span>
)

/** A result's second line, under its name: `text`, with `title` on hover. */
const under = (text: string, title?: string) => (
  <span className={`${styles.under} ${styles.verbatim}`} title={title}>
    {text}
  </span>
)

const host = (key: HostKey) => <HostBadge provider={key} size={12} />

const TASK_STATE: Record<Exclude<TaskHit['state'], 'open'>, string> = { done: 'Done', dismissed: 'Dismissed' }

/** A result row's face: what it is called, a second line when it has one, and what sits at its end. */
function face(item: Item, now: number, today: string): { label: ReactNode; description?: ReactNode; count: ReactNode } {
  switch (item.kind) {
    case 'session': {
      const { session } = item
      return {
        label: named(host(session.route ?? session.provider), session.title),
        // The folder's name, as the session's card shows it; the whole path on hover.
        description: session.folder ? under(folderName(session.folder), session.folder) : undefined,
        count: formatAgo(session.activityAt, now),
      }
    }
    case 'task': {
      const { task } = item
      const open = task.state === 'open'
      return {
        // The Tasks tab's marks: an open circle for an open task, a checked one for a closed task.
        label: named(open ? <Circle size={12} aria-hidden /> : <CircleCheck size={12} aria-hidden />, task.text),
        count: task.state === 'open' ? (task.dueOn ? dueLabel(task.dueOn, today) : '') : TASK_STATE[task.state],
      }
    }
    case 'site': {
      const { site } = item
      return {
        label: named(host(site.provider), site.title),
        description: under(site.where, site.url ?? undefined),
        count: site.updatedAt ? formatAgo(site.updatedAt, now) : '',
      }
    }
    case 'agent': {
      const { agent } = item
      return {
        label: named(host(agent.provider), agent.name),
        description: under(agent.where),
        count: agent.lastRunAt ? formatAgo(agent.lastRunAt, now) : '',
      }
    }
    case 'more':
      return { label: <span className={styles.under}>Show {item.hidden} more</span>, count: '' }
  }
}

function itemKey(item: Item): string {
  switch (item.kind) {
    case 'session':
      return `session:${item.session.kind}:${item.session.id}`
    case 'task':
      return `task:${item.task.id}`
    case 'site':
      return `site:${item.site.key}`
    case 'agent':
      return `agent:${item.agent.key}`
    case 'more':
      return `more:${item.section}`
  }
}

/**
 * Search across every session, task, site and agent, open or closed, done or not: a field at the end of the tab row
 * with results dropping down under it in sections (Sessions, Tasks, Sites, Agents, each showing its first
 * SECTION_SHOWN until its Show more row is chosen). Arrow keys move through the results;
 * Enter or a click opens one. Escape clears the field, then hands focus back to where it was. All text renders as text. The ref is the input,
 * which Command K focuses.
 */
export const SearchBar = forwardRef<HTMLInputElement, SearchBarProps>(function SearchBar(
  { search, today, onOpenSession, onLand },
  ref,
) {
  const [query, setQuery] = useState('')
  const [focused, setFocused] = useState(false)
  const [answer, setAnswer] = useState<Answer | null>(null)
  // Bumped on each focus, so a query kept in the field is asked again (a session renamed or started since). The
  // answer held from before is then an older asking's: drawn, but no choice until this one answers.
  const [asked, setAsked] = useState(0)
  // The highlighted result by its key, so a list that comes back re-sorted (sessions worked) keeps the same one lit.
  const [activeKey, setActiveKey] = useState<string | null>(null)
  // The sections whose Show more was chosen, for the text in the field; new text folds them again.
  const [expanded, setExpanded] = useState<ReadonlySet<SectionId>>(new Set())
  const listId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  useImperativeHandle(ref, () => inputRef.current!, [])
  // What had focus before the field (a composer, say), for Escape to hand it back.
  const returnTo = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const text = query.trim()
    if (!text) {
      setAnswer(null)
      return
    }
    // A later keystroke cancels this one, and an answer that arrives after it is dropped.
    let current = true
    const timer = setTimeout(() => {
      const settle = (results: SearchResults) => {
        if (current) setAnswer({ query: text, asked, ...results })
      }
      search(text).then(settle, (err: unknown) => settle({ ...NO_RESULTS, error: errorMessage(err) }))
    }, DEBOUNCE_MS)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [query, search, asked])

  const text = query.trim()
  // The answer for the text in the field, as last asked. An older one (another text, or this text before the field was
  // left and come back to) stays drawn while the new one is on its way, so the list does not jump, but its results are
  // not choices: Enter only opens what matches now, never a session filed or dismissed since.
  const answered = answer?.query === text && answer.asked === asked ? answer : null
  const live = answered !== null
  const results = answer ?? NO_RESULTS
  const sections = useMemo(() => sectionsOf(results, expanded), [results, expanded])
  // The order on screen: each section's shown rows, so the keys follow this, not the index.
  const items = useMemo<Item[]>(() => (live ? sections.flatMap((s) => s.shown) : []), [sections, live])
  const optionId = (i: number) => `${listId}-${i}`
  const drawn = sections.length > 0
  // The list shows only while the field has focus and text, and has something to show: results, or the answer for
  // the text (a failure, or No matches) once it has come.
  const open = focused && text !== '' && (drawn || live)
  const choosing = open && items.length > 0
  // The first result until one is picked out, or when the one picked out has left the list.
  const at = Math.max(0, items.findIndex((item) => itemKey(item) === activeKey))

  // The active result stays in view as the arrow keys move it, and when fresh results make it choosable again.
  const activeId = choosing ? optionId(at) : null
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' })
    // Not on every change to the items: an answer that comes again would pull a list Chad scrolls by wheel back to the active row.
  }, [activeId, live])

  const choose = (item: Item) => {
    if (item.kind === 'more') {
      // The section opens in place, the field keeps focus, and the first result it was hiding is the active one.
      const all = sections.find((s) => s.id === item.section)?.all ?? []
      setExpanded((old) => new Set(old).add(item.section))
      const next = all[SECTION_SHOWN]
      if (next) setActiveKey(itemKey(next))
      return
    }
    setQuery('')
    inputRef.current?.blur()
    if (item.kind === 'session') onOpenSession(item.session)
    else onLand(item.target)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // A key that belongs to an input method's composition (its Enter commits, its Escape cancels) is not for search.
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Escape') {
      e.preventDefault()
      if (query) {
        setQuery('')
        return
      }
      // Back where it was; when that cannot take focus (gone, or hidden under Settings), the field just lets go.
      returnTo.current?.focus()
      if (document.activeElement === e.currentTarget) e.currentTarget.blur()
      return
    }
    if (!choosing) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const step = e.key === 'ArrowDown' ? 1 : -1
      setActiveKey(itemKey(items[(at + step + items.length) % items.length]!))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const item = items[at]
      if (item) choose(item)
    }
  }

  const now = Date.now()
  let shown = -1
  const option = (item: Item) => {
    // An older text's result: drawn in place, but no option to choose until the new answer comes.
    if (!live) return <MenuOption key={itemKey(item)} aria-disabled {...face(item, now, today)} />
    const i = ++shown
    return (
      <MenuOption
        key={itemKey(item)}
        id={optionId(i)}
        data-index={i}
        // The highlighted result is the selected option, as the combobox's active descendant.
        active={i === at}
        selected={i === at}
        {...face(item, now, today)}
        // By key, so pointing at the first result holds it there too when the list re-sorts.
        onMouseMove={() => itemKey(item) !== activeKey && setActiveKey(itemKey(item))}
        onClick={() => choose(item)}
      />
    )
  }

  return (
    <div className={styles.bar}>
      <SearchField
        ref={inputRef}
        size="xs"
        role="combobox"
        aria-label="Search"
        aria-keyshortcuts="Meta+K"
        aria-expanded={open && drawn}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={activeId ?? undefined}
        placeholder="Search  ⌘K"
        title="Search sessions, tasks, sites and agents (Command K)"
        autoComplete="off"
        spellCheck={false}
        value={query}
        className={styles.field}
        onChange={(e) => {
          setQuery(e.target.value)
          // New text starts again from the first result, every section folded.
          setActiveKey(null)
          setExpanded(new Set())
        }}
        onFocus={(e) => {
          returnTo.current = e.relatedTarget instanceof HTMLElement ? e.relatedTarget : null
          setFocused(true)
          setAsked((n) => n + 1)
        }}
        onBlur={() => setFocused(false)}
        onKeyDown={onKeyDown}
      />
      {open && (
        // Keeps focus in the input on any press in the menu (a result, a heading, the scrollbar), so it stays open and
        // the keyboard still drives it after a click.
        <DropdownMenu className={styles.menu} onMouseDown={(e) => e.preventDefault()}>
          <DropdownMenuList id={listId} role="listbox" aria-label="Results" hidden={!drawn}>
            {sections.map((section) => (
              <div key={section.id} role="group" aria-label={section.label} className={styles.group}>
                <Text variant="body-emphasis-sm" as="div" className={styles.groupHead} aria-hidden>
                  {section.label}
                </Text>
                {section.shown.map((item) => option(item))}
              </div>
            ))}
          </DropdownMenuList>
          {answered?.error ? (
            <DropdownMenuFooter>
              <Text variant="body-sm" tone="system-destructive" role="alert">
                {answered.error}
              </Text>
            </DropdownMenuFooter>
          ) : (
            items.length === 0 &&
            answered && (
              <Text variant="body-sm" tone="secondary" className={styles.status}>
                No matches
              </Text>
            )
          )}
        </DropdownMenu>
      )}
    </div>
  )
})
