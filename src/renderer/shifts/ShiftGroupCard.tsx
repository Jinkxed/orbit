import { Button, Text } from '@orbit/design-system'
import { MoonStar } from 'lucide-react'
import type { ReactNode } from 'react'
import type { ShiftGroup, ShiftItem } from '../../shared/shifts'
import boardStyles from '../board/Board.module.css'
import { GroupLabel } from '../board/GroupCard'
import taskStyles from '../foryou/ForYou.module.css'
import { GroupCardFrame } from '../foryou/GroupCard'
import { LinkActions } from '../links/LinkActions'
import { GroupMenu, useGroupCard } from '../grouping/groupControls'
import type { DropSpot } from '../state/useDragDrop'
import styles from './Shifts.module.css'

export interface ShiftGroupCardProps {
  group: ShiftGroup & { items: ShiftItem[] }
  /** One item as a row (ShiftItemRow). */
  row(item: ShiftItem): ReactNode
  /** Starts it now; a refusal (nothing in it, already running) shows on the card. */
  onStart(group: ShiftGroup): Promise<unknown>
  onRename(id: string, name: string): Promise<unknown>
  /** Moves its items back to Queued, which takes the group away. */
  onDissolve(group: ShiftGroup & { items: ShiftItem[] }): Promise<unknown>
  /** Makes the card a drop target (useShiftDrag); `active` while a dragged item held over it would join it. */
  drop?: DropSpot
  /** A drop just made it: its name opens for editing. */
  naming?: boolean
  /** Its name field closed, saved or not. */
  onNamed?(): void
}

/**
 * A shift group on the Shifts page, on the Tasks page's group card (a Home card's frame): its mark and name, its count,
 * Start (Start now on Night shift) and, on a group of the user's, a More menu (Rename, Dissolve), then its items as rows.
 * Night shift is always there and keeps its name: empty, it says what dropping on it does. An item dragged onto the card
 * joins it (`drop`); one a drop just made opens its name for editing (`naming`).
 */
export function ShiftGroupCard({ group, row, onStart, onRename, onDissolve, drop, naming = false, onNamed }: ShiftGroupCardProps) {
  const night = group.kind === 'night'
  const card = useGroupCard({ name: group.name, onRename: (name) => onRename(group.id, name), naming, onNamed, fixed: night })
  const count = group.items.length
  const landKey = `shift:${group.id}`
  return (
    <GroupCardFrame
      name={group.name}
      landKey={landKey}
      drop={drop}
      label={
        night ? (
          <>
            <MoonStar size={14} aria-hidden className={styles.nightMark} />
            <Text variant="body-emphasis-sm" as="span" className={`${boardStyles.titleLine} ${styles.groupName}`}>
              {group.name}
            </Text>
          </>
        ) : (
          <GroupLabel name={group.name} edit={card.edit} busy={card.busy} />
        )
      }
      count={count}
      countLabel={`${count} waiting`}
      end={
        <span className={styles.bandEnd}>
          <LinkActions kind="group" objectKey={landKey} />
          <Button hierarchy="secondary" size="xs" disabled={card.busy || count === 0} onClick={() => void card.run(() => onStart(group))}>
            {night ? 'Start now' : 'Start'}
          </Button>
          {!night && <GroupMenu name={group.name} onRename={card.edit.begin} onDissolve={() => void card.run(() => onDissolve(group))} />}
        </span>
      }
      error={card.error}
    >
      {count > 0 ? (
        <ul className={`${taskStyles.rows} ${taskStyles.groupRows}`} aria-label={`Waiting in ${group.name}`}>
          {group.items.map((item) => row(item))}
        </ul>
      ) : (
        <Text variant="body-sm" tone="tertiary" className={styles.emptyGroup}>
          Drop work here to run it tonight
        </Text>
      )}
    </GroupCardFrame>
  )
}
