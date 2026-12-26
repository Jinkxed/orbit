import { Text } from '@orbit/design-system'
import { formatWhen } from '../../shared/status'
import type { OrbitBridge } from '../../shared/types'
import { LinkActions } from '../links/LinkActions'
import styles from './ForYou.module.css'

export type PendingReminder = Awaited<ReturnType<NonNullable<OrbitBridge['links']>['reminders']>>[number]

/** A pending reminder's own identity is distinct from its source session or optional task. */
export function ReminderRow({ reminder, now }: { reminder: PendingReminder; now: number }) {
  const due = new Date(reminder.dueAt).toISOString()
  return (
    <li className={styles.row} data-land-key={`reminder:${reminder.id}`}>
      <div className={styles.line}>
        <Text variant="body-sm" as="span" className={styles.reminderText}>{reminder.message}</Text>
        <div className={styles.taskActions}>
          <Text variant="body-sm" tone="tertiary" as="time" dateTime={due}>{formatWhen(due, now)}</Text>
          <LinkActions kind="reminder" objectKey={reminder.id} />
        </div>
      </div>
    </li>
  )
}
