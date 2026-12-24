import { Button, Text, useDropdown } from '@orbit/design-system'
import { useEffect } from 'react'
import type { ReactNode } from 'react'
import { isDue } from '../../shared/dates'
import { isUnsent } from '../../shared/todos'
import type { TaskGroup, Todo } from '../../shared/types'
import boardStyles from '../board/Board.module.css'
import { GroupLabel } from '../board/GroupCard'
import { useAction } from '../state/useAction'
import type { DropSpot } from '../state/useDragDrop'
import { useInlineEdit } from '../state/useInlineEdit'
import styles from './ForYou.module.css'
import { MoreMenu } from '../MenuList'

export interface TaskGroupCardProps {
  group: TaskGroup
  today: string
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
  today,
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
  const card = useGroupCard({ name: group.name, onRename: (name) => onRename(group.id, name), naming, onNamed })
  const unsent = open.some(isUnsent)
  const { sentCount } = group
  return (
    <GroupCardFrame
      name={group.name}
      highlight={open.some(t => isDue(t.dueOn, today)) ? 'due' : 'open'}
      drop={drop}
      label={<GroupLabel name={group.name} edit={card.edit} busy={card.busy} />}
      count={open.length}
      countLabel={`${open.length} open`}
      end={<GroupMenu name={group.name} onRename={card.edit.begin} onDissolve={() => void card.run(() => onDissolve(group))} />}
      error={card.error}
    >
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
            <Button hierarchy="ghost" size="xs" className={styles.homeLink} onClick={() => onOpenOnHome(group.boardGroupId!)}>
              Open on Home
            </Button>
          )}
          {unsent && (
            <Button hierarchy="primary" size="xs" className={styles.footAction} disabled={card.busy} onClick={() => onScreenAndSend(group)}>
              Screen and send
            </Button>
          )}
        </div>
      )}
    </GroupCardFrame>
  )
}

/**
 * What a group card holds (the Tasks page's and the Shifts page's): one action for its rename and its buttons, so the
 * error it shows is the latest, and its name's edit in place, which opens when a drop just made the group (`naming`)
 * for Chad to type over, unless its name is `fixed` (Night shift).
 */
export function useGroupCard({
  name,
  onRename,
  naming = false,
  onNamed,
  fixed = false,
}: {
  name: string
  onRename(name: string): Promise<unknown>
  naming?: boolean
  onNamed?: (() => void) | undefined
  fixed?: boolean
}) {
  const action = useAction()
  const edit = useInlineEdit(name, (next) => void action.run(() => onRename(next)), onNamed)
  useEffect(() => {
    if (naming && !fixed) edit.begin()
  }, [naming]) // eslint-disable-line react-hooks/exhaustive-deps
  return { ...action, edit }
}

/**
 * A group card's frame, on a Home card's: a drop target (`drop`, lit while a dragged row held over it would join it),
 * its band (the group's mark and name, its count, then `end`), what it holds, and the latest error.
 */
export function GroupCardFrame({
  name,
  highlight,
  drop,
  label,
  count,
  countLabel,
  end,
  error,
  children,
}: {
  name: string
  highlight?: 'due' | 'open'
  drop?: DropSpot | undefined
  /** The band's lead: the group's mark and name (GroupLabel). */
  label: ReactNode
  count: number
  /** The count's accessible name, such as "3 open". */
  countLabel: string
  /** The band's right end: the card's buttons and its More menu. */
  end: ReactNode
  error: string | null
  children: ReactNode
}) {
  return (
    <li {...drop?.props} data-highlight={highlight} className={`${boardStyles.card} ${styles.groupCard}${highlight ? ` ${boardStyles.fresh}` : ''}${drop?.active ? ` ${boardStyles.dropTarget}` : ''}`} aria-label={name}>
      <div className={boardStyles.band}>
        {label}
        <Text variant="body-xs" tone="tertiary" as="span" aria-label={countLabel}>
          {count}
        </Text>
        {end}
      </div>
      {children}
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </li>
  )
}

/** A group card's More menu: Rename (its name opens in place) and Dissolve. */
export function GroupMenu({ name, onRename, onDissolve }: { name: string; onRename(): void; onDissolve(): void }) {
  const more = useDropdown<HTMLButtonElement>()
  return (
    <MoreMenu
      text={name}
      label={`Actions for ${name}`}
      items={[
        { label: 'Rename', onSelect: onRename },
        { label: 'Dissolve', onSelect: onDissolve },
      ]}
      dropdown={more}
    />
  )
}
