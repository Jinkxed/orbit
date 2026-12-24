import { sessionRefKey } from './board'
import { addDays, isDue, todayLocal } from './dates'
import { TODO_KINDS, type Todo, type TodoEventKind, type TodoKind } from './types'

/** How many local days, today included, a closed todo stays on the list (the "Done this week" section). */
export const CLOSED_VISIBLE_DAYS = 7

/**
 * How far back main reads closed todos, in ms: one day wider than CLOSED_VISIBLE_DAYS so every row the local-day rule
 * (closedThisWeek) could show is sent whatever the time zone; the renderer's sectioning decides what actually shows.
 */
export const CLOSED_LIST_MS = (CLOSED_VISIBLE_DAYS + 1) * 24 * 60 * 60 * 1000

/**
 * How long a check stays open from when its clock (kind_at) started: when it became a check, or was last reopened. The
 * change it confirms is no longer news after this.
 */
export const CHECK_STALE_MS = 7 * 24 * 60 * 60 * 1000

/** Why a check closed when its session was marked done; un-marking the session reopens the checks closed with it. */
export const SESSION_DONE_WHY = 'session marked done'

/** Whether `v` is one of TODO_KINDS. */
export const isTodoKind = (v: unknown): v is TodoKind => TODO_KINDS.includes(v as TodoKind)

/** A task's kind; anything but one of TODO_KINDS is refused. */
export function checkKind(kind: unknown): TodoKind {
  if (!isTodoKind(kind)) throw new Error(`Invalid todo kind ${String(kind)}`)
  return kind
}

/** Group similar with housekeeping off. */
export const GROUP_NEEDS_HOUSEKEEPING = 'Group similar needs housekeeping (Settings > General)'
/** A task's screen with housekeeping off. */
export const NOT_SCREENED_OFF = 'Not screened: housekeeping is off'

const DATE = /^\d{4}-\d{2}-\d{2}$/

/** Whether a todo counts as not sent: never sent, or its session failed (a stopped one stays sent). */
export const isUnsent = (t: Pick<Todo, 'sent'>): boolean => t.sent === null || t.sent.failed

/** The open todos in task group `groupId` not yet sent (isUnsent): what its dialog screens and sends. */
export const unsentInGroup = (todos: Todo[], groupId: string): Todo[] =>
  todos.filter((t) => t.state === 'open' && t.groupId === groupId && isUnsent(t))

/** Text folded for the duplicate check (Tasks may not add what is already open): lower case, runs of spacing as one space, trimmed. */
export const foldText = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim()

/** A todo's text, trimmed; empty text is refused. */
export function checkText(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) throw new Error('A todo needs text')
  return trimmed
}

/** A due day as YYYY-MM-DD, or null for none; anything else is refused. */
export function checkDate(date: string | null | undefined): string | null {
  if (date === null || date === undefined) return null
  if (!DATE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) throw new Error(`Invalid date ${date}, expected YYYY-MM-DD`)
  return date
}

/** Whether a todo closed at `closedAt` (ISO) was closed on one of the last CLOSED_VISIBLE_DAYS local days, `today` included. */
export function closedThisWeek(closedAt: string, today: string): boolean {
  return todayLocal(Date.parse(closedAt)) >= addDays(today, -(CLOSED_VISIBLE_DAYS - 1))
}

/** Counts for navigation, the Home drawer and Tasks. Include grouped items and skip sorting hidden lists. */
export function openTaskCounts(todos: Todo[], today: string) {
  const counts = { yours: 0, agent: 0, check: 0, due: 0 }
  for (const task of todos) {
    if (task.state !== 'open') continue
    counts[task.kind]++
    if (task.kind === 'yours' && isDue(task.dueOn, today)) counts.due++
  }
  return counts
}

/**
 * The Tasks sections on `today`: due (open Yours tasks due today or overdue, oldest due first, then oldest added), open
 * (the rest of the open Yours tasks, newest first) and done (closed this week, of any kind, newest closed first). Agent
 * work and checks have their own sections (kindTodos, checksBySession). The one rule for what shows.
 */
export function sectionOpenTodos(todos: Todo[], today: string): { due: Todo[]; open: Todo[] } {
  const open = todos.filter((t) => t.state === 'open' && t.kind === 'yours')
  return {
    due: open
      .filter((t) => isDue(t.dueOn, today))
      .sort((a, b) => a.dueOn!.localeCompare(b.dueOn!) || a.createdAt.localeCompare(b.createdAt)),
    open: open.filter((t) => !isDue(t.dueOn, today)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
  }
}

export function sectionTodos(todos: Todo[], today: string): { due: Todo[]; open: Todo[]; done: Todo[] } {
  return {
    ...sectionOpenTodos(todos, today),
    done: todos
      .filter((t) => t.state !== 'open' && t.closedAt !== null && closedThisWeek(t.closedAt, today))
      .sort((a, b) => b.closedAt!.localeCompare(a.closedAt!)),
  }
}

/** The open tasks of one kind, newest first. */
export const kindTodos = (todos: Todo[], kind: TodoKind): Todo[] =>
  todos.filter((t) => t.state === 'open' && t.kind === kind).sort((a, b) => b.createdAt.localeCompare(a.createdAt))

/** The key of the Checks group for checks with no session. */
export const NO_SESSION_KEY = 'none'

/**
 * The open checks grouped by the session that left them (provider and native ref), newest check first within a group
 * and the groups in the order their newest check comes, with the checks that have no session last under key 'none'.
 */
export function checksBySession(todos: Todo[]): { key: string; title: string | null; source: Todo['source']; checks: Todo[] }[] {
  const groups = new Map<string, { key: string; title: string | null; source: Todo['source']; checks: Todo[] }>()
  for (const t of kindTodos(todos, 'check')) {
    const key = t.source ? sessionRefKey(t.source.provider, t.source.nativeRef) : NO_SESSION_KEY
    const group = groups.get(key) ?? { key, title: t.source?.title ?? null, source: t.source, checks: [] }
    group.checks.push(t)
    groups.set(key, group)
  }
  const none = groups.get(NO_SESSION_KEY)
  groups.delete(NO_SESSION_KEY)
  return [...groups.values(), ...(none ? [none] : [])]
}

/** The event that records a todo moving into `state`: reopened, closed (done) or dismissed. */
export function kindForState(state: Todo['state']): TodoEventKind {
  return state === 'open' ? 'reopened' : state === 'done' ? 'closed' : 'dismissed'
}

/** The state a close of this kind leaves a todo in. */
export const stateForClose = (kind: 'closed' | 'dismissed'): Todo['state'] => (kind === 'closed' ? 'done' : 'dismissed')

/**
 * The kind of event an undo records, from the todo as it is (`now`) and as the undo leaves it (`target`): a removal
 * is a dismissal, a change of state is that state's kind, anything else is an edit.
 */
export function undoKind(now: { state: Todo['state']; deleted: boolean }, target: { state: Todo['state']; deleted: boolean }): TodoEventKind {
  if (target.deleted && !now.deleted) return 'dismissed'
  return target.state !== now.state ? kindForState(target.state) : 'edited'
}
