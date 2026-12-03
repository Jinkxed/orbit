import {
  DropdownMenu,
  DropdownMenuFooter,
  DropdownMenuList,
  MenuOption,
  Search as SearchField,
  Tag,
  Text,
} from '@orbit/design-system'
import { forwardRef, useEffect, useId, useImperativeHandle, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { errorMessage } from '../../shared/errors'
import { activityAt, rowTitle } from '../../shared/outside'
import { indexSessions, matchSessions } from '../../shared/sessionSearch'
import { formatAgo } from '../../shared/status'
import type { Goal, OutsideRow, SearchHit } from '../../shared/types'
import { HostBadge } from '../board/brands'
import { folderName } from '../board/folders'
import { relativeTo } from '../goal/Files'
import { GoalGlyph } from '../goal/look'
import { FileIcon } from '../theme/icons'
import styles from './Search.module.css'

/** Typing settles this long before a search runs, so each keystroke is not its own query. */
const DEBOUNCE_MS = 150

const KIND_LABEL: Record<SearchHit['kind'], string> = {
  goal: 'Goal',
  decision: 'Decision',
  file: 'File',
  run: 'Run',
}

export interface SearchBarProps {
  search(query: string): Promise<SearchHit[]>
  /** Goals as listed, for each result group's icon and color. */
  goals: Goal[]
  /** Every tracked session, on the board or gone quiet off it; matched here by title, first message and folder. */
  sessions: OutsideRow[]
  /** A goal, decision, file or run result was picked. */
  onSelect(hit: SearchHit): void
  /** A session result was picked. */
  onOpenSession(row: OutsideRow): void
}

interface HitGroup {
  goal: Goal
  hits: SearchHit[]
}

/** One result in screen order: a session, or a hit from the goal index. */
type Item = { kind: 'session'; row: OutsideRow } | { kind: 'hit'; hit: SearchHit }

/** The goal index's answer for a query; on a failure, no hits and why. */
interface Answer {
  query: string
  hits: SearchHit[]
  error?: string
}

/** The hits grouped by goal, groups in the order their best hit ranked; a hit whose goal is not listed is left out. */
function groupByGoal(hits: SearchHit[], goals: ReadonlyMap<string, Goal>): HitGroup[] {
  const groups = new Map<string, HitGroup>()
  for (const hit of hits) {
    const goal = goals.get(hit.goalId)
    if (!goal) continue
    const group = groups.get(hit.goalId) ?? { goal, hits: [] }
    group.hits.push(hit)
    groups.set(hit.goalId, group)
  }
  return [...groups.values()]
}

/** A file hit reads by its name, then its folder, relative to the goal's folder when it lies inside it. */
function splitPath(absolute: string, home: string): { name: string; folder: string } {
  const path = relativeTo(absolute, home)
  const at = path.lastIndexOf('/')
  return at < 0 ? { name: path, folder: '' } : { name: path.slice(at + 1), folder: path.slice(0, at) }
}

/** A result row's face: what it is called, a second line when it has one, and what sits at its end. */
function face(item: Item, goal: Goal | undefined, now: number): { label: ReactNode; description?: ReactNode; count: ReactNode } {
  if (item.kind === 'session') {
    const { row } = item
    return {
      label: (
        <span className={styles.labelRow}>
          <span className={styles.mark}>
            <HostBadge provider={row.provider} size={12} />
          </span>
          <span className={styles.verbatim} title={rowTitle(row)}>
            {rowTitle(row)}
          </span>
        </span>
      ),
      // The folder's name, as the session's card shows it; the whole path on hover.
      description: row.folder ? (
        <span className={`${styles.under} ${styles.verbatim}`} title={row.folder}>
          {folderName(row.folder)}
        </span>
      ) : undefined,
      count: formatAgo(activityAt(row), now),
    }
  }
  const { hit } = item
  const file = hit.kind === 'file' && goal ? splitPath(hit.text, goal.homeFolder) : null
  return {
    label: file ? (
      <span className={styles.labelRow} title={hit.text}>
        <span className={styles.mark}>
          <FileIcon path={hit.text} size="xs" />
        </span>
        <span className={styles.verbatim}>{file.name}</span>
      </span>
    ) : (
      <span className={styles.verbatim} title={hit.text}>
        {hit.text}
      </span>
    ),
    description: file?.folder ? <span className={`${styles.under} ${styles.verbatim}`}>{file.folder}</span> : undefined,
    count: KIND_LABEL[hit.kind],
  }
}

const itemKey = (item: Item): string => (item.kind === 'session' ? `session:${item.row.id}` : `${item.hit.kind}:${item.hit.refId}`)

/**
 * Search across every session and every goal, open or closed, done or not: a field at the end of the tab row with
 * results dropping down under it, sessions first, then results grouped by goal. Arrow keys move through the results;
 * Enter or a click opens one. Escape clears the field, then hands focus back to where it was. All text renders as text. The ref is the input,
 * which Command K focuses.
 */
export const SearchBar = forwardRef<HTMLInputElement, SearchBarProps>(function SearchBar(
  { search, goals, sessions, onSelect, onOpenSession },
  ref,
) {
  const [query, setQuery] = useState('')
  const [focused, setFocused] = useState(false)
  const [answer, setAnswer] = useState<Answer | null>(null)
  // Bumped on each focus, so a query kept in the field asks the goal index again (a goal made since is found).
  const [asked, setAsked] = useState(0)
  // The highlighted result by its key, so a list that re-sorts under it (sessions working) keeps the same one lit.
  const [activeKey, setActiveKey] = useState<string | null>(null)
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
      const settle = (hits: SearchHit[], error?: string) => {
        if (current) setAnswer({ query: text, hits, error })
      }
      search(text).then(
        (hits) => settle(hits),
        (err: unknown) => settle([], errorMessage(err)),
      )
    }, DEBOUNCE_MS)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [query, search, asked])

  // Lowercased once per change to the sessions while the field has focus, so a keystroke only scans; none of it is built
  // while search is not in use.
  const index = useMemo(() => (focused ? indexSessions(sessions) : []), [focused, sessions])
  const text = query.trim()
  // Sessions match the text in the field as it is typed: they are here already, so they never wait on the goal index
  // (and still show when it fails). Nothing is matched while the list is hidden, so a query left in the field does not
  // rescan as sessions change.
  const sessionHits = useMemo(() => (focused && text ? matchSessions(index, text) : []), [focused, index, text])
  // The goal index's answer for the text in the field. An older text's answer stays drawn while the new one is on its
  // way, so the list does not jump at each keystroke, but its results are not choices: Enter only opens what matches.
  const goalAnswer = answer?.query === text ? answer : null
  const live = goalAnswer !== null
  const lookOf = useMemo(() => new Map(goals.map((g) => [g.id, g])), [goals])
  const groups = useMemo(() => groupByGoal(answer?.hits ?? [], lookOf), [answer, lookOf])
  // The order on screen: sessions, then each goal's hits under it, so the keys follow this, not the index.
  const items = useMemo<Item[]>(
    () => [
      ...sessionHits.map((row) => ({ kind: 'session' as const, row })),
      ...(live ? groups.flatMap((g) => g.hits.map((hit) => ({ kind: 'hit' as const, hit }))) : []),
    ],
    [sessionHits, groups, live],
  )
  const optionId = (i: number) => `${listId}-${i}`
  const drawn = items.length > 0 || groups.length > 0
  // The list shows only while the field has focus and text, and has something to show: results, or the goal index's
  // answer (a failure, or No matches) once it has one for the text.
  const open = focused && text !== '' && (drawn || live)
  const choosing = open && items.length > 0
  // The first result until one is picked out, or when the one picked out has left the list.
  const at = Math.max(0, items.findIndex((item) => itemKey(item) === activeKey))

  // The active result stays in view as the arrow keys move it, and when fresh results make it choosable again.
  const activeId = choosing ? optionId(at) : null
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' })
    // Not on every change to the items: sessions working would pull a list Chad scrolls by wheel back to the active row.
  }, [activeId, live])

  const choose = (item: Item) => {
    setQuery('')
    inputRef.current?.blur()
    if (item.kind === 'session') onOpenSession(item.row)
    else onSelect(item.hit)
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
  const option = (item: Item, goal?: Goal) => {
    // An older text's goal result: drawn in place, but no option to choose until the new answer comes.
    if (item.kind === 'hit' && !live) return <MenuOption key={itemKey(item)} aria-disabled {...face(item, goal, now)} />
    const i = ++shown
    return (
      <MenuOption
        key={itemKey(item)}
        id={optionId(i)}
        data-index={i}
        // The highlighted result is the selected option, as the combobox's active descendant.
        active={i === at}
        selected={i === at}
        {...face(item, goal, now)}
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
        title="Search sessions, goals, decisions, files and runs (Command K)"
        autoComplete="off"
        spellCheck={false}
        value={query}
        className={styles.field}
        onChange={(e) => {
          setQuery(e.target.value)
          // New text starts again from the first result.
          setActiveKey(null)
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
            {sessionHits.length > 0 && (
              <div role="group" aria-label="Sessions" className={styles.group}>
                <Text variant="body-emphasis-sm" as="div" className={styles.groupHead} aria-hidden>
                  Sessions
                </Text>
                {sessionHits.map((row) => option({ kind: 'session', row }))}
              </div>
            )}
            {groups.map(({ goal, hits }) => {
              const done = goal.doneAt !== null
              return (
                <div key={goal.id} role="group" aria-label={done ? `${goal.title}, done` : goal.title} className={styles.group}>
                  <div className={styles.groupHead} aria-hidden>
                    <GoalGlyph icon={goal.icon} color={goal.color} />
                    <Text variant="body-emphasis-sm" as="span" className={`${styles.groupTitle} ${styles.verbatim}`}>
                      {goal.title}
                    </Text>
                    {done && (
                      <Tag>
                        Done
                      </Tag>
                    )}
                  </div>
                  {hits.map((hit) => option({ kind: 'hit', hit }, goal))}
                </div>
              )
            })}
          </DropdownMenuList>
          {goalAnswer?.error ? (
            <DropdownMenuFooter>
              <Text variant="body-sm" tone="system-destructive" role="alert">
                {goalAnswer.error}
              </Text>
            </DropdownMenuFooter>
          ) : (
            items.length === 0 &&
            goalAnswer && (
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
