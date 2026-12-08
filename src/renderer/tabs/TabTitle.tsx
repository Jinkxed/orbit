import { Text, VisuallyHidden } from '@orbit/design-system'
import styles from './GoalTabs.module.css'

/**
 * A tab's title in a strip (the top strip, the pinned row, a card's sessions): cut to fit, in emphasis when `emphasis`.
 * Icon only, it is kept for the tab's accessible name but not shown.
 */
export function TabTitle({ title, emphasis, iconOnly }: { title: string; emphasis: boolean; iconOnly: boolean }) {
  if (iconOnly) return <VisuallyHidden>{title}</VisuallyHidden>
  return (
    <Text variant={emphasis ? 'body-emphasis-sm' : 'body-sm'} tone="inherit" as="span" className={styles.title}>
      {title}
    </Text>
  )
}
