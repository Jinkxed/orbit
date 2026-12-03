import { Button, Text } from '@orbit/design-system'
import { CalendarClock, ChevronRight, Circle, CircleCheck, Sparkles } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { dueLabel } from '../../shared/dates'
import { sectionTodos } from '../../shared/todos'
import type { Goal, NewTodo, Todo, TodoPatch, TodoSuggestion } from '../../shared/types'
import { ColumnHead } from '../board/status'
import { useAction } from '../state/useAction'
import styles from './ForYou.module.css'
import { QuickAdd } from './QuickAdd'
import { PausedLine, TellBox } from './TellBox'
import { TodoRow } from './TodoRow'

export interface ForYouProps {
  /** Open follow-ups and those closed lately, as todos.list returns them. */
  todos: Todo[]
  suggestions: TodoSuggestion[]
  goals: Goal[]
  /** The local day (YYYY-MM-DD), from the shell's useToday, so the sections turn at midnight. */
  today: string
  /** Set when the shell arrived here from "New Todo": quick add takes focus once, then calls onFocused. */
  focusQuickAdd: boolean
  /** Spends the focus request, so leaving and coming back does not focus again. */
  onFocused(): void
  onCreate(input: NewTodo): Promise<unknown>
  onUpdate(id: string, patch: TodoPatch): Promise<unknown>
  onClose(id: string): Promise<unknown>
  onReopen(id: string): Promise<unknown>
  onUndo(eventId: string): Promise<unknown>
  onOpenSource(id: string): Promise<unknown>
  onAccept(suggestionId: string): Promise<unknown>
  onDismiss(suggestionId: string): Promise<unknown>
  /** Dismisses an open follow-up (closes it as dismissed; it can be reopened from Done this week). */
  onDismissTodo(id: string): Promise<unknown>
  /** Deletes a follow-up (soft); resolves to the event id that undo reverses. */
  onDeleteTodo(id: string): Promise<string>
  /** Why the For You session's batching is paused, or null while it runs. */
  paused: string | null
  /** Sends a message to the For You session; resolves to its one-line reply. */
  onTell(text: string): Promise<{ reply: string | null }>
  /** Retry on a paused session. */
  onResume(): Promise<unknown>
}

/**
 * The For You tab: a paused session's one line, quick add, then Due (due today or overdue, oldest first), Open (newest
 * first), Suggested (only while For You has proposals waiting) and Done this week (collapsed; reopen from there), and
 * Tell For You at the bottom. Which section a follow-up sits in follows the local day, which turns at midnight
 * without a new list. After a delete, one line at the top of the list names it with Undo for DELETED_MS.
 */
export function ForYou({
  todos,
  suggestions,
  goals,
  today,
  focusQuickAdd,
  onFocused,
  onCreate,
  onUpdate,
  onClose,
  onReopen,
  onUndo,
  onOpenSource,
  onAccept,
  onDismiss,
  onDismissTodo,
  onDeleteTodo,
  paused,
  onTell,
  onResume,
}: ForYouProps) {
  const [doneOpen, setDoneOpen] = useState(false)
  const { due, open: rest, done } = useMemo(() => sectionTodos(todos, today), [todos, today])
  const goalsById = useMemo(() => new Map(goals.map((g) => [g.id, g])), [goals])
  const waiting = suggestions.filter((s) => s.state === 'pending')
  const quickRef = useRef<HTMLInputElement>(null)
  const pageRef = useRef<HTMLDivElement>(null)
  const [deleted, setDeleted] = useState<{ text: string; eventId: string } | null>(null)

  // The deleted line lasts DELETED_MS; a newer delete replaces it and starts its own wait.
  useEffect(() => {
    if (!deleted) return
    const timer = setTimeout(() => setDeleted(null), DELETED_MS)
    return () => clearTimeout(timer)
  }, [deleted])

  const deleteTodo = async (t: Todo) => {
    const eventId = await onDeleteTodo(t.id)
    setDeleted({ text: t.text, eventId })
  }

  // Arriving here (the tab click left focus on the tab) the page takes focus, so typing starts a todo at once. Not when
  // New todo asked quick add to take it, and never away from a field someone is typing in or an open dialog or menu.
  useEffect(() => {
    if (focusQuickAdd) return
    const active = document.activeElement as HTMLElement | null
    const editing = active?.matches('input, textarea, select') || active?.isContentEditable
    if (editing || document.querySelector('[role="dialog"], [role="menu"]')) return
    pageRef.current?.focus({ preventScroll: true })
    // Only on arrival; a later change to the request is QuickAdd's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Typing on the page itself (or a row, which takes no focus of its own) starts a new follow-up: focus moves before
  // the key's character lands, so the typed letter begins it. Fields, buttons and menus keep their own keys.
  const typeToAdd = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1) return
    const target = e.target as HTMLElement
    if (target === e.currentTarget || (target.tagName === 'LI' && !target.isContentEditable)) quickRef.current?.focus()
  }

  const row = (t: Todo) => (
    <TodoRow
      key={t.id}
      todo={t}
      goal={t.goalId ? goalsById.get(t.goalId) : undefined}
      today={today}
      onUpdate={onUpdate}
      onClose={onClose}
      onReopen={onReopen}
      onUndo={onUndo}
      onOpenSource={onOpenSource}
      onDismiss={onDismissTodo}
      onDelete={() => deleteTodo(t)}
    />
  )

  return (
    // The page takes focus on arrival or when clicked (tabIndex -1, never in the tab order) so its typing reaches
    // typeToAdd.
    <div ref={pageRef} className={styles.page} tabIndex={-1} onKeyDown={typeToAdd}>
      <Text variant="heading-h3" as="h1">
        For You
      </Text>
      {paused !== null && <PausedLine reason={paused} onResume={onResume} />}
      <QuickAdd goals={goals} focusQuickAdd={focusQuickAdd} onFocused={onFocused} onCreate={onCreate} inputRef={quickRef} />
      {deleted && <DeletedLine key={deleted.eventId} text={deleted.text} onUndo={() => onUndo(deleted.eventId)} onDone={() => setDeleted(null)} />}
      {due.length > 0 && (
        <Section label="Due" icon={<CalendarClock size={14} aria-hidden className={styles.dueIcon} />} count={due.length}>
          {due.map(row)}
        </Section>
      )}
      <Section label="Open" icon={<Circle size={14} aria-hidden className={styles.openIcon} />} count={rest.length}>
        {rest.length > 0 ? (
          rest.map(row)
        ) : (
          <li className={styles.empty}>
            <Text variant="body-sm" tone="tertiary">
              {due.length > 0 ? 'Nothing else open.' : 'Nothing open. Add a follow-up above.'}
            </Text>
          </li>
        )}
      </Section>
      {waiting.length > 0 && (
        <Section label="Suggested" icon={<Sparkles size={14} aria-hidden className={styles.suggestIcon} />} count={waiting.length}>
          {waiting.map((s) => (
            <SuggestionRow key={s.id} suggestion={s} todos={todos} today={today} onAccept={onAccept} onDismiss={onDismiss} />
          ))}
        </Section>
      )}
      {done.length > 0 && (
        <section aria-label="Done this week" className={styles.section}>
          <ColumnHead
            icon={
              <>
                <ChevronRight size={14} aria-hidden className={doneOpen ? styles.chevronOpen : styles.chevron} />
                <CircleCheck size={14} aria-hidden className={styles.doneIcon} />
              </>
            }
            label="Done this week"
            count={done.length}
            expanded={doneOpen}
            onToggle={() => setDoneOpen(!doneOpen)}
            className={styles.disclosure}
          />
          {doneOpen && <ul className={styles.rows}>{done.map(row)}</ul>}
        </section>
      )}
      <TellBox onTell={onTell} />
    </div>
  )
}

/** How long the line after a delete stays, with its Undo. */
const DELETED_MS = 8000

/** The quiet line after a delete: what went, and Undo, which restores it and ends the line (a failure shows here). */
function DeletedLine({ text, onUndo, onDone }: { text: string; onUndo(): Promise<unknown>; onDone(): void }) {
  const { run, error } = useAction()
  return (
    <div role="status" className={styles.deleted}>
      <Text variant="body-sm" tone="secondary" as="span">
        Deleted "{text}".
      </Text>
      <Button hierarchy="ghost" size="xs" onClick={() => void run(onUndo).then((ok) => ok && onDone())}>
        Undo
      </Button>
      {error && (
        <Text variant="body-sm" tone="system-destructive" as="span" role="alert">
          {error}
        </Text>
      )}
    </div>
  )
}

/** A titled list on the page: an icon, the name and a count over a hairline, like a board column's head. */
function Section({ label, icon, count, children }: { label: string; icon: ReactNode; count: number; children: ReactNode }) {
  return (
    <section aria-label={label} className={styles.section}>
      <ColumnHead icon={icon} label={label} count={count} />
      <ul className={styles.rows}>{children}</ul>
    </section>
  )
}

/** What a waiting suggestion would do, in words, naming the follow-ups it acts on. */
function describe(s: TodoSuggestion, todos: Todo[], today: string): string {
  const name = (id: string) => `"${todos.find((t) => t.id === id)?.text ?? 'a follow-up'}"`
  const due = (day: string) => `due ${dueLabel(day, today).toLowerCase()}`
  const { op } = s
  switch (op.op) {
    case 'add':
      return `Add "${op.text}"${op.due ? `, ${due(op.due)}` : ''}`
    case 'close':
      return `Close ${name(op.id)}: ${op.why}`
    case 'merge':
      return `Merge ${op.drop.length} into ${name(op.keep)}`
    case 'edit': {
      const changes = [
        op.text !== undefined ? `to "${op.text}"` : null,
        op.due !== undefined ? (op.due ? due(op.due) : 'with no due day') : null,
      ].filter(Boolean)
      return [`Edit ${name(op.id)}`, changes.join(', ')].filter(Boolean).join(' ')
    }
  }
}

/** One proposal waiting on Chad, in words, with Accept and Dismiss. */
function SuggestionRow({
  suggestion,
  todos,
  today,
  onAccept,
  onDismiss,
}: {
  suggestion: TodoSuggestion
  todos: Todo[]
  today: string
  onAccept(id: string): Promise<unknown>
  onDismiss(id: string): Promise<unknown>
}) {
  // One action at a time; the buttons stay enabled (a disabled ghost fills grey) and run() refuses a second click.
  const { run, error } = useAction()
  const text = describe(suggestion, todos, today)
  return (
    <li className={styles.row} aria-label={text}>
      <div className={styles.line}>
        <Text variant="body-md" as="span" className={styles.suggestion}>
          {text}
        </Text>
        <div className={styles.meta}>
          <Button hierarchy="secondary" size="xs" onClick={() => void run(() => onAccept(suggestion.id))}>
            Accept
          </Button>
          <Button hierarchy="ghost" size="xs" onClick={() => void run(() => onDismiss(suggestion.id))}>
            Dismiss
          </Button>
        </div>
      </div>
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.rowError}>
          {error}
        </Text>
      )}
    </li>
  )
}
