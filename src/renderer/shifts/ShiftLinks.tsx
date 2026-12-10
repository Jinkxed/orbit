import { Button, Text } from '@orbit/design-system'
import type { ShiftLink } from '../../shared/shifts'
import boardStyles from '../board/Board.module.css'
import styles from './ShiftLinks.module.css'

/**
 * A card's shift, under its title: "Shift: 1 decision", a link to the shift on the Shifts tab, made as the card's
 * "Waiting on you in X" line (WaitingLine). Its accessible name is its text, so it never repeats the title's "Open X".
 */
export function ShiftLine({ link, onView }: { link: ShiftLink; onView(shiftId: string): void }) {
  return (
    <button type="button" className={boardStyles.open} onClick={() => onView(link.shiftId)}>
      <Text variant="body-sm" tone="secondary" as="span" className={boardStyles.titleLine}>
        Shift: <span className={boardStyles.waitingLink}>{link.label}</span>
      </Text>
    </button>
  )
}

/**
 * A thread's shift, under its top row: on a worker's thread "Shift worker · Verifying · View shift · Take over" (Take over
 * while the worker can still be taken), on the thread a shift was handed off from "Handed off to a shift · 1 decision ·
 * View shift".
 */
export function ShiftStrip({
  link,
  canTakeOver,
  busy = false,
  onView,
  onTakeOver,
}: {
  link: ShiftLink
  canTakeOver: boolean
  busy?: boolean
  onView(shiftId: string): void
  onTakeOver(): void
}) {
  const worker = link.role === 'worker'
  return (
    <section aria-label="Shift" className={styles.strip}>
      <Text variant="body-sm" tone="secondary" as="span">
        {worker ? 'Shift worker' : 'Handed off to a shift'}
      </Text>
      <Text variant="body-sm" tone="tertiary" as="span" aria-hidden>
        ·
      </Text>
      <Text variant="body-sm" tone="tertiary" as="span">
        {link.label}
      </Text>
      <Button hierarchy="ghost" size="xs" onClick={() => onView(link.shiftId)}>
        View shift
      </Button>
      {worker && canTakeOver && (
        <Button hierarchy="ghost" size="xs" disabled={busy} onClick={onTakeOver}>
          Take over
        </Button>
      )}
    </section>
  )
}
