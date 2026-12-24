import { Text } from '@orbit/design-system'
import { useState } from 'react'
import type { OrbitBridge } from '../../shared/types'
import { inertWhen } from '../inert'
import { AppearanceSettings } from '../settings/AppearanceSettings'
import { SettingsError } from '../settings/HousekeepingPicker'
import { NavigationSettings, type NavigationPreferences } from '../settings/NavigationSettings'
import { OpenStartedPicker } from '../settings/OpenStartedPicker'
import settingsStyles from '../settings/Settings.module.css'
import { SetupActions } from './SetupActions'
import styles from './SetupPage.module.css'

export function WorkspaceStep({ settings, navigation, saving, error, onContinue, onBack }: {
  settings: OrbitBridge['settings']
  navigation: NavigationPreferences
  saving: boolean
  error: string | null
  onContinue(): void
  onBack(): void
}) {
  const [sessionSaving, setSessionSaving] = useState(false)
  const [themeSaving, setThemeSaving] = useState(false)
  const busy = saving || navigation.savingNavigation || sessionSaving || themeSaving
  return (
    <>
      <fieldset aria-label="Navigation and sessions" className={`${styles.workspace} ${settingsStyles.compactRows}`}
        disabled={saving} {...inertWhen(saving)}>
        <NavigationSettings preferences={navigation} activeNavOnly />
        <OpenStartedPicker settings={settings} onSaving={setSessionSaving} />
      </fieldset>
      <div className={styles.themeIntro}>
        <Text variant="body-emphasis-md" as="h2">Choose a color theme</Text>
        <Text variant="body-sm" tone="secondary">
          Orbit starts on the one that matches your Mac's appearance. Select a theme to preview it.
        </Text>
      </div>
      <div className={styles.themes}>
        <AppearanceSettings settings={settings} only="color" onSaving={setThemeSaving} disabled={saving} />
      </div>
      <SetupActions busy={busy} onContinue={onContinue} onBack={onBack} />
      {error && <SettingsError error={error} />}
    </>
  )
}
