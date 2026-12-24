import { Text } from '@orbit/design-system'
import { useState } from 'react'
import type { OrbitBridge } from '../../shared/types'
import { ForYouSettings } from '../settings/ForYouSettings'
import { HousekeepingPicker } from '../settings/HousekeepingPicker'
import { NavigationSettings, type NavigationPreferences } from '../settings/NavigationSettings'
import { OpenStartedPicker } from '../settings/OpenStartedPicker'
import settingsStyles from '../settings/Settings.module.css'
import styles from './SetupPage.module.css'
import { SetupActions } from './SetupActions'

export function DefaultsStep({
  settings,
  navigation,
  onContinue,
  onBack,
}: {
  settings: OrbitBridge['settings']
  navigation: NavigationPreferences
  onContinue(): void
  onBack(): void
}) {
  const [sessionSaving, setSessionSaving] = useState(false)
  const [housekeepingSaving, setHousekeepingSaving] = useState(false)
  const [tasksSaving, setTasksSaving] = useState(false)
  const busy = navigation.savingNavigation || sessionSaving || housekeepingSaving || tasksSaving

  return (
    <>
      <Text variant="body-sm" tone="secondary" className={styles.lede}>
        Choose how sessions open and how agents help with your task list.
      </Text>
      <div className={`${settingsStyles.compactRows} ${styles.defaults}`}>
        <div role="group" aria-label="Navigation and sessions" className={settingsStyles.group}>
          <Text variant="body-emphasis-md" as="h2" className={styles.sectionTitle}>Workspace</Text>
          <NavigationSettings preferences={navigation} activeNavOnly />
          <OpenStartedPicker settings={settings} onSaving={setSessionSaving} />
        </div>
        <div className={settingsStyles.group}>
          <Text variant="body-emphasis-md" as="h2" className={styles.sectionTitle}>Tasks</Text>
          <ForYouSettings settings={settings} onSaving={setTasksSaving} />
          <Text variant="body-sm" tone="tertiary">After each session, Orbit can update your list or suggest tasks for you to review.</Text>
        </div>
        <div role="group" aria-label="Housekeeping" className={settingsStyles.group}>
          <HousekeepingPicker settings={settings} onSaving={setHousekeepingSaving} />
          <Text variant="body-sm" tone="tertiary">Generates session titles and flags questions that need your attention.</Text>
        </div>
      </div>
      <SetupActions busy={busy} onContinue={onContinue} onBack={onBack} />
    </>
  )
}
