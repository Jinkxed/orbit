import { Text } from '@orbit/design-system'
import { Bot, CalendarClock, Circle, ListChecks } from 'lucide-react'
import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { dueLabel, isDue } from '../../shared/dates'
import { kindTodos, type openTaskCounts, sectionOpenTodos } from '../../shared/todos'
import type { Todo, TaskGroup } from '../../shared/types'
import { Disclosure, KIND_WORDS } from '../foryou/TaskSections'
import { useAction } from '../state/useAction'
import { DoneCheck } from './status'
import styles from './Board.module.css'

interface HomeTasksProps {
  counts: ReturnType<typeof openTaskCounts>
  todos: Todo[]
  groups: TaskGroup[]
  today: string
  onOpen(id: string): void
  onClose(id: string): Promise<unknown>
}

/** Home uses the same due list as the navigation count, including tasks inside groups. */
export const HomeTasks = memo(function HomeTasks({ counts, todos, groups, today, onOpen, onClose }: HomeTasksProps) {
  const [showAgent, setShowAgent] = useState(false)
  const [showChecks, setShowChecks] = useState(false)
  const sections = useMemo(() => sectionOpenTodos(todos, today), [todos, today])
  const names = useMemo(() => new Map(groups.map(g => [g.id, g.name])), [groups])
  const agents = useMemo(() => showAgent ? kindTodos(todos, 'agent') : [], [todos, showAgent])
  const checks = useMemo(() => showChecks ? kindTodos(todos, 'check') : [], [todos, showChecks])
  const list = (items: Todo[]) => (
    <ul className={styles.cards}>
      {items.map(todo => (
        <HomeTask key={todo.id} todo={todo} group={todo.groupId ? names.get(todo.groupId) : undefined} today={today} onOpen={onOpen} onClose={onClose} />
      ))}
    </ul>
  )
  return (
    <>
      {sections.due.length > 0 && (
        <div className={styles.taskSet}>
          <Text variant="body-emphasis-sm" as="h3"><CalendarClock className={styles.taskDue} size={14} aria-hidden />Due</Text>
          {list(sections.due)}
        </div>
      )}
      {sections.open.length > 0 && (
        <div className={styles.taskSet}>
          <Text variant="body-emphasis-sm" as="h3"><Circle size={14} aria-hidden />Open</Text>
          {list(sections.open)}
        </div>
      )}
      {!sections.due.length && !sections.open.length && <Text variant="body-sm" tone="secondary">No open follow-ups</Text>}
      {counts.agent > 0 && (
        <Disclosure label={KIND_WORDS.agent.place} icon={<Bot size={14} aria-hidden />} count={counts.agent}
          expanded={showAgent} onToggle={() => setShowAgent(!showAgent)}>
          {() => list(agents)}
        </Disclosure>
      )}
      {counts.check > 0 && (
        <Disclosure label={KIND_WORDS.check.place} icon={<ListChecks size={14} aria-hidden />} count={counts.check}
          expanded={showChecks} onToggle={() => setShowChecks(!showChecks)}>
          {() => list(checks)}
        </Disclosure>
      )}
    </>
  )
})

const HomeTask = memo(function HomeTask({ todo, group, today, onOpen, onClose }: Pick<HomeTasksProps, 'today' | 'onOpen' | 'onClose'> & {
  todo: Todo
  group: string | undefined
}) {
  const { run, error } = useAction()
  const row = useRef<HTMLLIElement>(null)
  const dateId = useId()
  const contextId = useId()
  // The close button stays focusable while the write settles. Only hand focus back if it is still here.
  useLayoutEffect(() => {
    const item = row.current
    return () => {
      if (!item?.contains(document.activeElement)) return
      // A sweep can remove several siblings together. Wait until the DOM has settled, and never
      // override a focus transfer to another view or a click elsewhere.
      const board = item.closest('[data-home-board]')
      const next = item.nextElementSibling
      const previous = item.previousElementSibling
      const before = item.closest(`section, .${styles.taskSet}`)?.previousElementSibling
      queueMicrotask(() => {
        if (!board?.isConnected || document.activeElement !== document.body) return
        const adjacent = next?.isConnected ? next : previous
        if (adjacent?.isConnected) {
          adjacent.querySelector('button')?.focus({ preventScroll: true })
          return
        }
        const prior = before?.isConnected && before.querySelector<HTMLButtonElement>('li:last-child button, button[aria-expanded="false"]')
        const target = prior || board.querySelector<HTMLButtonElement>('[data-drawer-switch] [aria-pressed="true"]')
        target?.focus()
      })
    }
  }, [])
  const context = group ?? todo.source?.title
  return (
    <li ref={row} className={`${styles.card} ${styles.homeTask}`} aria-label={todo.text}>
      <DoneCheck done={false} icon={<Circle />} label={`Close ${todo.text}`} onToggle={() => void run(() => onClose(todo.id))} />
      <button
        type="button"
        className={styles.open}
        aria-label={`Open task ${todo.text}`}
        aria-describedby={[todo.dueOn && dateId, context && contextId].filter(Boolean).join(' ') || undefined}
        onClick={() => onOpen(todo.id)}
      >
        <Text variant="body-emphasis-sm" as="span">{todo.text}</Text>
        {todo.dueOn && <Text id={dateId} variant="body-xs" as="span" tone="secondary" className={isDue(todo.dueOn, today) ? styles.taskDue : undefined}>{dueLabel(todo.dueOn, today)}</Text>}
        {context && <Text id={contextId} variant="body-xs" tone="tertiary" as="span" title={context}>{context}</Text>}
      </button>
      {error && <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>}
    </li>
  )
})
