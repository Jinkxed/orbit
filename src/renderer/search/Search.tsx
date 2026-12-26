import {
  DropdownMenuFooter,
  DropdownMenuList,
  MenuOption,
  PaletteInput,
  Text,
  useRefs,
} from '@orbit/design-system'
import { ArrowUpRight, Bot, ChevronRight, Circle, CircleCheck, Compass, Globe, ListTodo, MessageSquare } from 'lucide-react'
import { forwardRef, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { featureTarget } from './featureTargets'
import { findCapabilities, type Capability, type CapabilityDestination } from '../../shared/capabilities'
import { dueLabel } from '../../shared/dates'
import { errorMessage } from '../../shared/errors'
import { SECTION_SHOWN, searchLists, type SearchLists } from '../../shared/search'
import type { AgentHit, ListHits, SiteHit, TaskHit } from '../../shared/search'
import { formatAgo } from '../../shared/status'
import type { OutsideRow, Provider, SearchResults, SessionHit } from '../../shared/types'
import { HostBadge, type HostKey } from '../board/brands'
import { activityAt, sessionHit } from '../../shared/outside'
import { searchTerms } from '../../shared/text'
import { useDocumentVisible } from '../state/attended'
import { StatusIcon } from '../board/status'
import type { PanelRow } from '../thread/ConversationPanel'
import { folderName } from '../board/folders'
import { orbitObjectPlace } from '../../shared/navigate'
import { linkKind } from '../../shared/urls'
import { requestOpenLink } from '../links/LinkActions'
import { OpenLink } from '../openExternal'
import styles from './Search.module.css'

/** Typing settles this long before a search runs, so each keystroke is not its own query. */
const DEBOUNCE_MS = 150

/** A desktop view and the exact key of the row to reveal there. */
export interface SearchTarget {
  view: 'for-you' | 'sites' | 'agents' | 'shifts'
  key: string
  /** A site's provider, by which the host filter shows or hides it. */
  provider?: Provider
}

export interface SearchBarProps extends Partial<SearchLists> {
  /** Every tracked session (on the board or gone quiet off it), task, site and agent, searched in main. */
  search(query: string, folder?: string): Promise<SearchResults>
  cancelSearch?(): Promise<boolean>
  boardRows?: readonly OutsideRow[]
  initialScope?: SearchScope
  onDismiss?(picked: boolean): void
  /** Today, YYYY-MM-DD, for a task's due date. */
  today: string
  /** A session result was picked. */
  onOpenSession(session: SessionHit): void
  /** A task, site or agent result was picked. */
  onLand(target: SearchTarget): void
  onOpenCapability?(destination: CapabilityDestination): void
}

/** The sections, in screen order. */
const labels = { sessions: 'Sessions', tasks: 'Tasks', sites: 'Sites', agents: 'Agents' }
type SectionId = keyof typeof labels
type GroupId = SectionId | 'capabilities' | 'links'
const sectionIcons = { sessions: MessageSquare, tasks: ListTodo, sites: Globe, agents: Bot }

function SectionHeading({ id, label, onScope }: { id: SectionId; label: string; onScope(id: SectionId): void }) {
  const Icon = sectionIcons[id]
  return (
    <button type="button" className={styles.groupHead} aria-label={`Search ${labels[id]}`} onClick={() => onScope(id)}>
      <Icon size={15} aria-hidden className={styles.category} />
      {label}
      <ChevronRight size={14} aria-hidden />
    </button>
  )
}

interface FamilyScope {
  parent: string
  rows: readonly PanelRow[]
  open(id: string | null): void
}
export type SearchScope = SectionId | { folder: string } | FamilyScope

export function scopeLabel(scope: SearchScope): string {
  if (typeof scope === 'string') return labels[scope]
  return 'folder' in scope ? folderName(scope.folder) : 'Session & children'
}

type Item =
  | { kind: 'link'; href: string; route: 'session' | 'orbit-object' }
  | { kind: 'conversation'; row: PanelRow | null; title: string }
  | { kind: 'session'; session: SessionHit; recentKey?: string }
  | { kind: 'task'; task: TaskHit; target: SearchTarget }
  | { kind: 'site'; site: SiteHit; target: SearchTarget }
  | { kind: 'agent'; agent: AgentHit; target: SearchTarget }
  | { kind: 'capability'; entry: Capability }
  | { kind: 'more'; section: GroupId; hidden: number }

interface Section {
  id: GroupId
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
  folder?: string
  asked: number
}

const NO_RESULTS: SearchResults = { sessions: [], tasks: [], sites: [], agents: [] }

function sectionOf(id: GroupId, label: string, all: Item[], expanded: ReadonlySet<GroupId>): Section {
  const hidden = expanded.has(id) ? 0 : Math.max(0, all.length - SECTION_SHOWN)
  const shown = hidden > 0 ? [...all.slice(0, SECTION_SHOWN), { kind: 'more' as const, section: id, hidden }] : all
  return { id, label, all, shown }
}

/** Each section's results as items, in screen order; a section with none is left out. */
function sectionsOf(results: ListHits, sessions: Item[], expanded: ReadonlySet<GroupId>): Section[] {
  const kinds: { id: SectionId; all: Item[] }[] = [
    { id: 'sessions', all: sessions },
    { id: 'tasks', all: results.tasks.map((task) => ({ kind: 'task', task, target: { view: 'for-you', key: task.id } })) },
    {
      id: 'sites',
      all: results.sites.map((site) => ({ kind: 'site', site, target: { view: 'sites', key: site.key, provider: site.provider } })),
    },
    { id: 'agents', all: results.agents.map((agent) => ({ kind: 'agent', agent, target: { view: 'agents', key: agent.key } })) },
  ]
  return kinds
    .filter((k) => k.all.length > 0)
    .map(({ id, all }) => sectionOf(id, labels[id], all, expanded))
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
    case 'link':
      return { label: named(<ArrowUpRight size={14} aria-hidden />, 'Open Orbit link'), description: under(item.href), count: '' }
    case 'conversation':
      return {
        label: named(item.row ? <StatusIcon status={item.row.look} /> : <MessageSquare size={14} aria-hidden />, item.title),
        count: item.row ? item.row.mark?.label ?? 'Subagent' : 'Parent session',
      }
    case 'session': {
      const { session } = item
      return {
        label: named(host(session.route ?? session.provider), session.title),
        description: session.message
          ? under(`${session.message.role === 'user' ? 'You' : 'Assistant'} · ${session.message.snippet.replace(/\s+/g, ' ')}`, session.folder ?? undefined)
          : session.folder ? under(folderName(session.folder), session.folder) : undefined,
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
    case 'capability': {
      const { entry } = item
      return {
        label: named(<Compass size={14} aria-hidden />, entry.title),
        description: under(entry.purpose, entry.purpose),
        count: featureTarget(entry.destination).label,
      }
    }
    case 'more':
      return { label: <span className={styles.under}>Show {item.hidden} more</span>, count: '' }
  }
}

function itemKey(item: Item): string {
  switch (item.kind) {
    case 'link':
      return item.href
    case 'conversation':
      return item.row ? `child:${item.row.id}` : 'parent'
    case 'session':
      return item.recentKey ? `card:${item.recentKey}` : `session:${item.session.kind}:${item.session.id}`
    case 'task':
      return `task:${item.task.id}`
    case 'site':
      return `site:${item.site.key}`
    case 'agent':
      return `agent:${item.agent.key}`
    case 'capability':
      return `capability:${item.entry.id}`
    case 'more':
      return `more:${item.section}`
  }
}

/** Search every row, including finished conversations tucked inside a folded group. */
function conversations(family: FamilyScope, text: string): Section[] {
  const words = searchTerms(text.toLowerCase())
  const all: Item[] = [null, ...family.rows].flatMap((row) => {
    const title = row?.title ?? family.parent
    return words.every((w) => title.toLowerCase().includes(w)) ? [{ kind: 'conversation' as const, row, title }] : []
  })
  return all.length ? [{ id: 'sessions', label: labels.sessions, all, shown: all }] : []
}

/**
 * Hold places before cutting the recent list. A tool call can otherwise replace even the first row
 * with a session from outside the cutoff. Keep the board's card identity across a continuation,
 * and the run id while a new run is still getting its native card key.
 */
function useRecentSessions(rows: readonly OutsideRow[] | undefined) {
  type Place = { row: OutsideRow; key: string }
  const shown = useRef<Place[]>([])
  const recent = useMemo(() => {
    if (!rows) return []
    const remaining = new Map(rows.map((row) => [row.cardKey, row]))
    const held: Place[] = []
    for (const { row: old, key } of shown.current) {
      const row = remaining.get(old.cardKey) ?? (old.kind === 'run' && rows.find((r) => r.kind === 'run' && r.id === old.id))
      if (row && remaining.delete(row.cardKey)) held.push({ row, key })
    }
    if (held.length === SECTION_SHOWN) return held
    const newest = [...remaining.values()].sort((a, b) => activityAt(b).localeCompare(activityAt(a)))
    return held.concat(newest.slice(0, SECTION_SHOWN - held.length).map((row) => ({ row, key: row.cardKey })))
  }, [rows])
  useLayoutEffect(() => { shown.current = recent }, [recent])
  return recent
}

export const SearchBar = forwardRef<HTMLInputElement, SearchBarProps>(function SearchBar(
  { search, cancelSearch, today, onOpenSession, onLand, onOpenCapability, boardRows, todos, sites, standing, initialScope, onDismiss },
  ref,
) {
  // undefined follows the opener's live scope, null explicitly widens to all of Orbit.
  const [override, setOverride] = useState<SectionId | null>()
  const scope = override === undefined ? initialScope : override
  const family = scope && typeof scope === 'object' && 'parent' in scope ? scope : null
  const folder = scope && typeof scope === 'object' && 'folder' in scope ? scope.folder : undefined
  const [query, setQuery] = useState('')
  const [focused, setFocused] = useState(false)
  const [answer, setAnswer] = useState<Answer | null>(null)
  // Bumped on each focus, so a query kept in the field is asked again (a session renamed or started since). The
  // answer held from before is then an older asking's: drawn, but no choice until this one answers.
  const [asked, setAsked] = useState(0)
  // The highlighted result by its key, so a list that comes back re-sorted (sessions worked) keeps the same one lit.
  const [activeKey, setActiveKey] = useState<string | null>(null)
  // The sections whose Show more was chosen, for the text in the field; new text folds them again.
  const [expanded, setExpanded] = useState<ReadonlySet<GroupId>>(new Set())
  const listId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const changeScope = (next: SectionId | null) => {
    setOverride(next)
    setExpanded(new Set())
    setActiveKey(null)
    inputRef.current?.focus()
  }
  const clear = () => changeScope(null)

  const visible = useDocumentVisible()
  const openLink = useContext(OpenLink)
  const text = query.trim()
  const linkRoute = /^orbit:/i.test(text) ? linkKind(text) : null
  const link = linkRoute === 'session' ? text : linkRoute === 'orbit-object' ? orbitObjectPlace(text) : null
  useEffect(() => {
    if (!visible) return
    if (link || family || (!text && !folder)) {
      setAnswer(null)
      return
    }
    // A later keystroke cancels this one, and an answer that arrives after it is dropped.
    let current = true
    let pending = false
    const timer = setTimeout(() => {
      const settle = (results: SearchResults) => {
        pending = false
        if (current) setAnswer({ query: text, asked, folder, ...results })
      }
      pending = true
      const request = folder ? search(text, folder) : search(text)
      request.then(settle, (err: unknown) => settle({ ...NO_RESULTS, error: errorMessage(err) }))
    }, DEBOUNCE_MS)
    return () => {
      current = false
      clearTimeout(timer)
      if (pending) void cancelSearch?.().catch(() => {})
    }
  }, [text, link, search, cancelSearch, asked, folder, family, visible])
  // The answer for the text in the field, as last asked. An older one (another text, or this text before the field was
  // left and come back to) stays drawn while the new one is on its way, so the list does not jump, but its results are
  // not choices: Enter only opens what matches now, never a session filed or dismissed since.
  const answerHere = answer?.folder === folder ? answer : null
  const answered = answerHere?.query === text && answerHere.asked === asked ? answerHere : null
  const recent = !text && !folder && !family
  const recentSessions = useRecentSessions(recent && (!scope || scope === 'sessions') ? boardRows : undefined)
  const live = !!link || recent || !!family || !!answered
  const capabilityQuery = !link && onOpenCapability && focused && visible && !scope ? text : ''
  const capabilities = useMemo<Item[]>(() => capabilityQuery
    ? findCapabilities(capabilityQuery).map((entry) => ({ kind: 'capability', entry }))
    : [], [capabilityQuery])
  const recordSections = useMemo(() => {
    if (link && (linkRoute === 'session' || linkRoute === 'orbit-object')) {
      return [sectionOf('links', 'Orbit links', [{ kind: 'link', href: link, route: linkRoute }], expanded)]
    }
    if (family) return conversations(family, text)
    if (recent) {
      const sessions = recentSessions.map(({ row, key }): Item => ({ kind: 'session', session: sessionHit(row), recentKey: key }))
      const lists = searchLists(null, { today, todos: todos ?? [], sites: sites ?? null, standing: standing ?? null })
      const groups = sectionsOf(lists, sessions, expanded)
      if (scope) return groups.filter((s) => s.id === scope)
      return groups.map((group) => ({
        ...group,
        label: group.id === 'agents' ? group.label : `Recent ${group.label.toLowerCase()}`,
        shown: group.shown.slice(0, group.id === 'sessions' ? 3 : 2),
      }))
    }
    const results = answerHere ?? NO_RESULTS
    const groups = sectionsOf(results, results.sessions.map((session) => ({ kind: 'session', session })), expanded)
    return typeof scope === 'string' ? groups.filter((s) => s.id === scope) : groups
  }, [link, linkRoute, family, text, recent, recentSessions, today, todos, sites, standing, expanded, answerHere, scope])
  const sections = useMemo(() => capabilities.length
    ? [...recordSections, sectionOf('capabilities', 'Capabilities', capabilities, expanded)]
    : recordSections, [recordSections, capabilities, expanded])
  // The order on screen: each section's shown rows, so the keys follow this, not the index.
  const items = useMemo(() => sections.flatMap((s) => live || s.id === 'capabilities' ? s.shown : []), [sections, live])
  const optionId = (i: number) => `${listId}-${i}`
  const drawn = sections.length > 0
  const open = visible && focused && (drawn || !!answered || !!family)
  const choosing = open && items.length > 0
  // The first result until one is picked out, or when the one picked out has left the list.
  const at = Math.max(0, items.findIndex((item) => itemKey(item) === activeKey))

  // The active result stays in view as the arrow keys move it, and when fresh results make it choosable again.
  const activeId = choosing ? optionId(at) : null
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' })
    // Not on every change to the items: an answer that comes again would pull a list Chad scrolls by wheel back to the active row.
  }, [activeId, live, text])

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
    onDismiss?.(true)
    if (item.kind === 'link') {
      if (item.route === 'orbit-object') requestOpenLink(item.href)
      else openLink(item.href, null)
    } else if (item.kind === 'conversation') family?.open(item.row?.id ?? null)
    else if (item.kind === 'session') onOpenSession(item.session)
    else if (item.kind === 'capability') onOpenCapability?.(item.entry.destination)
    else onLand(item.target)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // A key that belongs to an input method's composition (its Enter commits, its Escape cancels) is not for search.
    if (e.nativeEvent.isComposing) return
    if (scope && e.key === 'Backspace' && !query) {
      e.preventDefault()
      clear()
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
  const option = (item: Item, enabled: boolean) => {
    // An older text's result: drawn in place, but no option to choose until the new answer comes.
    if (!enabled) return <MenuOption key={itemKey(item)} aria-disabled {...face(item, now, today)} />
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
    <div className={styles.bar}
      onKeyDown={(e) => {
        if (!e.nativeEvent.isComposing && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
          e.preventDefault()
          clear()
          inputRef.current?.select()
        }
      }}>
      <PaletteInput
        ref={useRefs(inputRef, ref)}
        scope={scope ? { label: scopeLabel(scope), title: folder ?? family?.parent, clear } : undefined}
        onDismiss={() => onDismiss?.(false)}
        role="combobox"
        aria-label="Search"
        aria-keyshortcuts="Meta+K Control+K"
        aria-expanded={open && drawn}
        aria-controls={open && drawn ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={activeId ?? undefined}
        placeholder={scope ? 'Search…' : 'Search Orbit…'}
        title={scope ? `Search ${scopeLabel(scope)}` : onOpenCapability
          ? 'Search sessions, tasks, sites, agents and capabilities (Command K)' : 'Search sessions, tasks, sites and agents (Command K)'}
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value)
          // New text starts again from the first result, every section folded.
          setActiveKey(null)
          setExpanded(new Set())
        }}
        onFocus={() => {
          setFocused(true)
          setAsked((n) => n + 1)
        }}
        onBlur={(e) => {
          if (!e.currentTarget.closest('[role="dialog"]')?.contains(e.relatedTarget)) setFocused(false)
        }}
        onKeyDown={onKeyDown}
      />
      {open && (
        // Keeps focus in the input on any press in the menu (a result, a heading, the scrollbar), so it stays open and
        // the keyboard still drives it after a click.
        <div className={styles.menu} onMouseDown={(e) => e.preventDefault()}>
          <DropdownMenuList id={listId} role="listbox" aria-label="Results" hidden={!drawn}>
            {sections.map((section) => (
              <div key={section.id} role="group" aria-label={section.label} className={styles.group}>
                {section.id === 'capabilities' ? (
                  <div className={styles.groupLabel} aria-hidden>
                    <Compass size={15} className={styles.category} />
                    {section.label}
                  </div>
                ) : section.id !== 'links' && !scope && <SectionHeading id={section.id} label={section.label} onScope={changeScope} />}
                {section.shown.map((item) => option(item, live || section.id === 'capabilities'))}
              </div>
            ))}
          </DropdownMenuList>
          {answered?.indexingMessages && (
            <Text role="status" variant="body-sm" tone="secondary" className={styles.status}>
              Older messages are still being indexed. Reopen search to refresh.
            </Text>
          )}
          {answered?.error ? (
            <DropdownMenuFooter>
              <Text variant="body-sm" tone="system-destructive" role="alert">
                {answered.error}
              </Text>
            </DropdownMenuFooter>
          ) : (
            !answered?.indexingMessages && items.length === 0 &&
            (answered || family) && (
              <Text variant="body-sm" tone="secondary" className={styles.status}>
                No matches
              </Text>
            )
          )}
        </div>
      )}
      {scope && text && (
        <DropdownMenuFooter>
          <button type="button" className={styles.widen} onMouseDown={(e) => e.preventDefault()} onClick={clear}>
            <ArrowUpRight size={14} aria-hidden /> Search all of Orbit
          </button>
        </DropdownMenuFooter>
      )}
    </div>
  )
})
