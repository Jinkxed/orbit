import { ChevronRight } from 'lucide-react'
import type { ReactNode } from 'react'
import type { TodoKind } from '../../shared/types'
import { ColumnHead } from '../board/status'
import styles from './ForYou.module.css'

/**
 * A kind in words: where it lists, as a row's Move to entry names it (`place`), and what the task is, as a waiting
 * suggestion names it (`phrase`).
 */
export const KIND_WORDS: Record<TodoKind, { place: string; phrase: string }> = {
  yours: { place: 'Yours', phrase: 'yours' },
  agent: { place: 'Agent backlog', phrase: 'an agent task' },
  check: { place: 'Checks', phrase: 'a check' },
}

/**
 * A collapsed section on the page (Done this week, Agent backlog, Checks): its head is the toggle, a chevron before the
 * icon, and what it holds shows only while it is open.
 */
export function Disclosure({
  label,
  icon,
  count,
  expanded,
  onToggle,
  children,
}: {
  label: string
  icon: ReactNode
  count: number
  expanded: boolean
  onToggle(): void
  children(): ReactNode
}) {
  return (
    <section aria-label={label} className={styles.section}>
      <ColumnHead
        icon={
          <>
            <ChevronRight size={14} aria-hidden className={expanded ? styles.chevronOpen : styles.chevron} />
            {icon}
          </>
        }
        label={label}
        count={count}
        expanded={expanded}
        onToggle={onToggle}
        className={styles.disclosure}
      />
      {expanded && children()}
    </section>
  )
}
