import { fitGroupLabel } from '../../shared/board'
import type { TaskGroup, Todo } from '../../shared/types'
import { useDragDrop } from '../state/useDragDrop'

/** Where a dragged task can be dropped: on a task in no group, on a group card, or on the Open list (no group). */
export type TaskDropTarget = { kind: 'task'; todo: Todo } | { kind: 'group'; group: TaskGroup } | { kind: 'open' }

export interface TaskDragActions {
  createGroup(name: string, todoIds: string[]): Promise<TaskGroup>
  move(todoId: string, groupId: string | null): Promise<unknown>
  /** Runs a drop's action, showing its error (useAction's run). */
  run(work: () => Promise<unknown>): Promise<unknown>
  /** A drop made this group: its name opens for editing. */
  onGrouped(group: TaskGroup): void
  /** The group a task shows in on the page, or null when it lists in no group (its group has no card). */
  shownGroup(todo: Todo): string | null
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

const targetId = (t: TaskDropTarget): string => (t.kind === 'task' ? `task:${t.todo.id}` : t.kind === 'group' ? `group:${t.group.id}` : 'open')

/**
 * Dragging open tasks to group them (useDragDrop), as Home groups session cards (useCardDrag): dropping a task on
 * another task in no group makes a group of the two (the dragged one leaves any group it was in), on a group card adds
 * it to that group, on the Open list takes it out of its group (Due does not: a task with no due day would not land
 * there). Which group a task is in is the one it shows in (`shownGroup`). A drop that would change nothing (a task on
 * itself, on its own group, one of another kind, or a task in no group on Open) is refused, so its target never lights up and the event
 * passes to the target around it: a task in a group card hands it to the card. A task joins only a task, or a group
 * (TaskGroup.kind), of its own kind.
 */
export function useTaskDrag({ createGroup, move, run, onGrouped, shownGroup }: TaskDragActions) {
  const { source, target } = useDragDrop<Todo, TaskDropTarget>({
    type: TASK_DRAG_TYPE,
    targetId,
    run,
    actionFor: (item, t) => {
      const from = shownGroup(item)
      if (t.kind === 'task') {
        if (item.id === t.todo.id || shownGroup(t.todo) !== null || item.kind !== t.todo.kind) return null
        return async () => onGrouped(await createGroup(defaultTaskGroupName(item, t.todo), [item.id, t.todo.id]))
      }
      if (t.kind === 'group') {
        const { id, kind } = t.group
        return from === id || (kind !== null && kind !== item.kind) ? null : () => move(item.id, id)
      }
      // The Open list is Yours': another kind leaves its group from its More menu.
      return from !== null && item.kind === 'yours' ? () => move(item.id, null) : null
    },
  })
  return {
    /** Makes an open task's row draggable. */
    source: (todo: Todo) => source(todo, todo.id),
    target,
  }
}
