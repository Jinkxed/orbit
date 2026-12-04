import { HoverTooltip, Tag } from '@orbit/design-system'
import type { TagColor } from '@orbit/design-system'
import type { ScreenVerdict, TaskScreen, Todo } from '../../shared/types'
import styles from './ForYou.module.css'

/** A screen verdict's tag words. */
const VERDICT_LABEL: Record<ScreenVerdict, string> = {
  ready: 'Ready',
  needs_detail: 'Needs detail',
  human_only: 'Only you',
  not_needed: 'Not needed',
}

/** Ready in the accent Tasks uses; the two that hold a task back in the warning tint; Not needed quiet. */
const VERDICT_COLOR: Record<ScreenVerdict, TagColor> = {
  ready: 'lilac',
  needs_detail: 'warning',
  human_only: 'warning',
  not_needed: 'default',
}

/** Where a task came from: Auto (the Tasks session took it from a session's turn) or Manual (Chad's). A hairline tag. */
export function OriginTag({ todo }: { todo: Pick<Todo, 'origin'> }) {
  return (
    <Tag color="outline" className={styles.tag}>
      {todo.origin === 'session' ? 'Auto' : 'Manual'}
    </Tag>
  )
}

/** A screen's verdict, its one-sentence reason on hover (and in its name, for the keyboard). */
export function VerdictTag({ screen }: { screen: Pick<TaskScreen, 'verdict' | 'reason'> }) {
  const label = VERDICT_LABEL[screen.verdict]
  return (
    <HoverTooltip content={screen.reason} inline role="note" aria-label={`${label}: ${screen.reason}`} className={styles.tagTip}>
      <Tag color={VERDICT_COLOR[screen.verdict]} className={styles.tag}>
        {label}
      </Tag>
    </HoverTooltip>
  )
}
