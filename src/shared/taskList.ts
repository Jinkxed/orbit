import { isRecord } from './guards'

/** Where one step of a session's task list stands. */
export type TaskStatus = 'pending' | 'in_progress' | 'completed'

/** One step of the task list a session keeps (Claude's plan or todos, Codex's plan). */
export interface TaskStep {
  text: string
  status: TaskStatus
}

/**
 * One change a session's record makes to its task list: a whole new list (`replace`), the step in progress done and
 * the next one started (`advance`), steps marked done by 1-based number with one started (`mark`; other steps keep
 * their status), or every step done
 * (`close`, the turn's wrap-up).
 */
export type TaskUpdate =
  | { kind: 'replace'; steps: TaskStep[] }
  | { kind: 'advance' }
  | { kind: 'mark'; done: number[]; start: number | null }
  | { kind: 'close' }

/** One recorded call that changes the task list, with its own id when the record gives one (a Claude tool_use id). */
export interface TaskCall {
  id: string | null
  update: TaskUpdate
}

/** Whether these calls include a whole list, so nothing recorded before them matters. */
export const hasWholeList = (calls: TaskCall[]): boolean => calls.some((c) => c.update.kind === 'replace')

/** The list a record's calls leave, replayed in order; a call recorded twice (same id) applies once. */
export function replayTasks(calls: TaskCall[]): TaskStep[] | null {
  const applied = new Set<string>()
  let list: TaskStep[] | null = null
  for (const { id, update } of calls) {
    if (id !== null) {
      if (applied.has(id)) continue
      applied.add(id)
    }
    list = applyTaskUpdate(list, update)
  }
  return list
}

/** A recorded step status as one of the three; anything else reads as pending. */
export const taskStatus = (value: unknown): TaskStatus => (value === 'completed' || value === 'in_progress' ? value : 'pending')

/** A recorded list's steps: each object's `textKey` text (trimmed) and status; entries without text are dropped. */
export function readSteps(raw: unknown, textKey: string): TaskStep[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry) => {
    if (!isRecord(entry)) return []
    const text = entry[textKey]
    return typeof text === 'string' && text.trim() ? [{ text: text.trim(), status: taskStatus(entry['status']) }] : []
  })
}

/** The list after one update; null when there is none (never made, or cleared). The given list is never changed. */
export function applyTaskUpdate(list: TaskStep[] | null, update: TaskUpdate): TaskStep[] | null {
  if (update.kind === 'replace') return update.steps.length > 0 ? update.steps.map((s) => ({ ...s })) : null
  if (!list) return null
  const next = list.map((s) => ({ ...s }))
  if (update.kind === 'close') {
    for (const s of next) s.status = 'completed'
    return next
  }
  // advance is a mark: the step in progress done, the next pending step after it started.
  const { done, start } = update.kind === 'mark' ? update : advanceMark(next)
  for (const n of done) if (next[n - 1]) next[n - 1]!.status = 'completed'
  // Starting a step never changes another's: as the Claude app shows it, two steps can be in progress at once.
  if (start !== null && next[start - 1]) next[start - 1]!.status = 'in_progress'
  return next
}

/** An advance as 1-based step numbers: the step in progress done, the next pending step after it started. */
function advanceMark(list: TaskStep[]): { done: number[]; start: number | null } {
  const at = list.findIndex((s) => s.status === 'in_progress')
  const following = list.findIndex((s, i) => i > at && s.status === 'pending')
  return { done: at === -1 ? [] : [at + 1], start: following === -1 ? null : following + 1 }
}

/** How many steps are done. */
export const doneCount = (list: TaskStep[]): number => list.filter((s) => s.status === 'completed').length

/** The step being worked on, else the next one to do; null when every step is done. */
export const currentStep = (list: TaskStep[]): TaskStep | null =>
  list.find((s) => s.status === 'in_progress') ?? list.find((s) => s.status === 'pending') ?? null

/** Every step is done. */
export const tasksSettled = (list: TaskStep[]): boolean => list.every((s) => s.status === 'completed')

/** Progress in words: "3 of 6 done". */
export const taskProgress = (list: TaskStep[]): string => `${doneCount(list)} of ${list.length} done`

/** The list on one line: "3 of 6 done: <current step>". */
export function taskListLine(list: TaskStep[]): string {
  const count = taskProgress(list)
  const current = currentStep(list)
  return current ? `${count}: ${current.text}` : count
}
