import { fitGroupLabel } from '../../shared/board'
import type { TaskGroup, Todo } from '../../shared/types'
import { useGroupDrag } from '../grouping/useGroupDrag'

export interface TaskDragActions {
  shownGroup(todo: Todo): string | null
  createGroup(name: string, todoIds: string[]): Promise<TaskGroup>
  move(todoId: string, groupId: string | null): Promise<unknown>
  /** Runs a drop's action, showing its error (useAction's run). */
  run(work: () => Promise<unknown>): Promise<unknown>
  /** A drop made this group: its name opens for editing. */
  onGrouped(group: TaskGroup): void
}

/** A new group's name: the title of the session both tasks came from, else "New group". */
export function defaultTaskGroupName(a: Todo, b: Todo): string {
  const s = a.source
  const t = b.source
  const same = s !== null && t !== null && s.provider === t.provider && s.nativeRef === t.nativeRef
  const title = same ? s.title?.trim() || t.title?.trim() : undefined
  return title ? fitGroupLabel(title) : 'New group'
}

/** The type a task's drag carries; a drag without it (a session card, a file from Finder) is never a task's. */
export const TASK_DRAG_TYPE = 'application/x-orbit-task'

export function useTaskDrag({ shownGroup, createGroup, move, run, onGrouped }: TaskDragActions) {
  return useGroupDrag<Todo, TaskGroup>({
    type: TASK_DRAG_TYPE, run, key: todo => todo.id, groupOf: shownGroup,
    accepts: (item, t) => {
      // Open belongs to Yours. Other kinds can leave from their More menu.
      if (t.kind === 'section') return item.kind === 'yours'
      if (t.kind === 'group') return t.group.kind === null || t.group.kind === item.kind
      return item.kind === t.item.kind
    },
    pair: async (a, b) => onGrouped(await createGroup(defaultTaskGroupName(a, b), [a.id, b.id])),
    move: (todo, id) => move(todo.id, id),
  })
}
