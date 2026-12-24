import { Text } from '@orbit/design-system'
import { useId, type ReactNode } from 'react'
import styles from './Settings.module.css'

/** One description for the whole row, including rows with several controls. */
export function SettingRow({ label, hint, children }: { label: string; hint: string; children: ReactNode }) {
  const id = useId()
  return (
    <div className={styles.row} role="group" aria-describedby={id}>
      <div className={styles.label}>
        <Text variant="body-emphasis-sm">{label}</Text>
        <Text id={id} variant="body-sm" tone="secondary" className={styles.hint}>{hint}</Text>
      </div>
      {children}
    </div>
  )
}
