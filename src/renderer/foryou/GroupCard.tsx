import { Button, Text, useDropdown } from '@orbit/design-system'
import { useEffect } from 'react'
import type { ReactNode } from 'react'
import { isUnsent } from '../../shared/todos'
import type { TaskGroup, Todo } from '../../shared/types'
import boardStyles from '../board/Board.module.css'
import { GroupLabel } from '../board/GroupCard'
import { useAction } from '../state/useAction'
import type { DropSpot } from '../state/useDragDrop'
import { useInlineEdit } from '../state/useInlineEdit'
import styles from './ForYou.module.css'
import { MoreMenu } from './TodoRow'

export interface TaskGroupCardProps {
  group: TaskGroup
  /** Its open tasks, as the page orders them; the card lists them as rows (`row`). */
  open: Todo[]
  /** One task as a row (TodoRow). */
  row(todo: Todo): ReactNode
  onRename(id: string, name: string): Promise<unknown>
  /** Dissolves it; the page names what went, with Undo. */
  onDissolve(group: TaskGroup): Promise<unknown>
  /** Opens Screen and send for it. */
  onScreenAndSend(group: TaskGroup): void
  /** Opens Home on its Home group's card. */
  onOpenOnHome(boardGroupId: string): void
  /** Makes the card a drop target (useTaskDrag); `active` while a dragged task held over it would join it. */
  drop?: DropSpot
  /** A drop just made it: its name opens for editing. */
  naming?: boolean
  /** Its name field closed, saved or not. */
  onNamed?(): void
}

/**
 * A task group on the Tasks page, on a Home card's frame: a group mark and its name (click to rename in place), its
 * count and a More menu (Rename, Dissolve); its open tasks as rows; then its foot: Screen and send while it
 * has open tasks not yet sent, and once sent "Sent: N", with Open on Home while its Home group is live. A task dragged
 * onto it joins it (`drop`); one a drop just made opens its name for editing (`naming`).
 */
export function TaskGroupCard({
  group,
  open,
  row,
  onRename,
  onDissolve,
  onScreenAndSend,
  onOpenOnHome,
  drop,
  naming = false,
  onNamed,
}: TaskGroupCardProps) {
  const { run, busy, error } = useAction()
  const edit = useInlineEdit(group.name, (name) => void run(() => onRename(group.id, name)), onNamed)
  // A group a drop just made opens its name for Chad to type over.
  useEffect(() => {
    if (naming) edit.begin()
  }, [naming]) // eslint-disable-line react-hooks/exhaustive-deps
  const more = useDropdown<HTMLButtonElement>()
  const unsent = open.some(isUnsent)
  const { sentCount } = group
  return (
    <li
      {...drop?.props}
      className={`${boardStyles.card} ${styles.groupCard}${drop?.active ? ` ${boardStyles.dropTarget}` : ''}`}
      aria-label={group.name}
    >
      <div className={boardStyles.band}>
        <GroupLabel name={group.name} edit={edit} busy={busy} />
        <Text variant="body-xs" tone="tertiary" as="span" aria-label={`${open.length} open`}>
          {open.length}
        </Text>
        <MoreMenu
          text={group.name}
          label={`Actions for ${group.name}`}
          items={[
            { label: 'Rename', onSelect: edit.begin },
            { label: 'Dissolve', onSelect: () => void run(() => onDissolve(group)) },
          ]}
          dropdown={more}
        />
      </div>
      <ul className={`${styles.rows} ${styles.groupRows}`} aria-label={`Tasks in ${group.name}`}>
        {open.map((t) => row(t))}
      </ul>
      {(unsent || sentCount > 0) && (
        <div className={styles.groupFoot}>
          {sentCount > 0 && (
            <Text variant="body-xs" tone="tertiary" as="span">
              Sent: {sentCount}
            </Text>
          )}
          {group.boardGroupId && (
            <Button hierarchy="ghost" size="xs" onClick={() => onOpenOnHome(group.boardGroupId!)}>
              Open on Home
            </Button>
          )}
          {unsent && (
            <Button hierarchy="secondary" size="xs" className={styles.footAction} disabled={busy} onClick={() => onScreenAndSend(group)}>
              Screen and send
            </Button>
          )}
        </div>
      )}
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </li>
  )
}

