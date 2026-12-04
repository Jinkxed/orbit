import { Button, Text, useDropdown } from '@orbit/design-system'
import type { ReactNode } from 'react'
import { isUnsent } from '../../shared/todos'
import type { TaskGroup, Todo } from '../../shared/types'
import boardStyles from '../board/Board.module.css'
import { GroupLabel } from '../board/GroupCard'
import { useAction } from '../state/useAction'
import { useInlineEdit } from '../state/useInlineEdit'
import styles from './ForYou.module.css'
import { MoreMenu } from './TodoRow'

export interface TaskGroupCardProps {
  group: TaskGroup
  /** Its open tasks, as the page orders them; the card lists them as rows (`row`). */
  open: Todo[]
  /** One task as a compact row (TodoRow). */
  row(todo: Todo): ReactNode
  onRename(id: string, name: string): Promise<unknown>
  /** Dissolves it; the page names what went, with Undo. */
  onDissolve(group: TaskGroup): Promise<unknown>
  /** Opens Screen and send for it. */
  onScreenAndSend(group: TaskGroup): void
  /** Opens Home on its Home group's card. */
  onOpenOnHome(boardGroupId: string): void
}

/**
 * A task group on the Tasks page, on a Home card's frame: a group mark and its name (click to rename in place), its
 * count and a More menu (Rename, Dissolve); its open tasks as compact rows; then its foot: Screen and send while it
 * has open tasks not yet sent, and once sent "Sent: N", with Open on Home while its Home group is live.
 */
export function TaskGroupCard({ group, open, row, onRename, onDissolve, onScreenAndSend, onOpenOnHome }: TaskGroupCardProps) {
  const { run, busy, error } = useAction()
  const edit = useInlineEdit(group.name, (name) => void run(() => onRename(group.id, name)))
  const more = useDropdown<HTMLButtonElement>()
  const unsent = open.some(isUnsent)
  const { sentCount } = group
  return (
    <li className={`${boardStyles.card} ${styles.groupCard}`} aria-label={group.name}>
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
        {open.map(row)}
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

