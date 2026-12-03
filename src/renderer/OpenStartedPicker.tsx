import { DropdownSelect, Text } from '@orbit/design-system'
import type { OrbitBridge } from '../shared/types'
import { OPEN, OPEN_STARTED_KEY, opensStarted, STAY } from './composer/send'
import { SettingsError } from './HousekeepingPicker'
import styles from './Settings.module.css'
import { useSettingsChoice } from './state/useSettingsChoice'

const OPTIONS = [
  { value: OPEN, label: 'Open' },
  { value: STAY, label: 'Run in background' },
]

const readChoice = async (settings: OrbitBridge['settings']): Promise<string> => ((await opensStarted(settings)) ? OPEN : STAY)

/**
 * The New sessions row: whether sending from a composer opens the new session's thread, or starts it and leaves
 * the view where it is (the board, or the thread it was started from) to check back on later.
 */
export function OpenStartedPicker({ settings }: { settings: OrbitBridge['settings'] }) {
  const { value, write, error } = useSettingsChoice(settings, OPEN, readChoice)
  return (
    <>
      <div className={styles.row}>
        <Text variant="body-sm" tone="secondary">
          New sessions
        </Text>
        <DropdownSelect name="New sessions" options={OPTIONS} value={value} onValueChange={(next) => write(next, [[OPEN_STARTED_KEY, next]])} size="xs" hierarchy="secondary" />
      </div>
      {error && <SettingsError error={error} />}
    </>
  )
}
