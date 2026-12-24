import { Text } from '@orbit/design-system'
import { useState } from 'react'
import { WorkPreferences, type WorkProps } from '../settings/WorkPreferences'
import { SetupActions } from './SetupActions'
import styles from './SetupPage.module.css'

export function DefaultsStep({ settings, approvalHook, onContinue, onBack }: WorkProps & {
  onContinue(): void
  onBack(): void
}) {
  const [busy, setBusy] = useState(false)
  return (
    <>
      <Text variant="body-sm" tone="secondary" className={styles.lede}>
        Choose how much agents do on their own and when you want to hear from them. Revisit these choices in Settings.
      </Text>
      <div className={styles.defaults}>
        <WorkPreferences settings={settings} approvalHook={approvalHook} onSaving={setBusy} />
      </div>
      <SetupActions busy={busy} onContinue={onContinue} onBack={onBack} />
    </>
  )
}
