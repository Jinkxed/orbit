import { DropdownSelect } from '@orbit/design-system'
import type { OrbitBridge } from '../../shared/types'
import { OPEN, OPEN_STARTED_KEY, opensStarted, STAY } from '../composer/send'
import { SettingsError } from './HousekeepingPicker'
import { SettingRow } from './SettingRow'
import { useSettingsChoice } from '../state/useSettingsChoice'

const OPTIONS = [
  { value: OPEN, label: 'Open' },
  { value: STAY, label: 'Run in background' },
]

const readChoice = async (settings: OrbitBridge['settings']): Promise<string> => ((await opensStarted(settings)) ? OPEN : STAY)

/**
 * The New sessions row: whether sending from a composer opens the new session's thread, or starts it and leaves
 * the view where it is (the board, or the thread it was started from) to check back on later.
 */
export function OpenStartedPicker({ settings, onSaving }: {
  settings: OrbitBridge['settings']
  onSaving?(saving: boolean): void
}) {
  const { value, write, error } = useSettingsChoice(settings, OPEN, readChoice, onSaving)
  return (
    <>
      <SettingRow label="New sessions" hint="Open the thread after sending or stay where you are while it runs.">
        <DropdownSelect name="New sessions" options={OPTIONS} value={value} onValueChange={(next) => write(next, [[OPEN_STARTED_KEY, next]])} hierarchy="secondary" />
      </SettingRow>
      {error && <SettingsError error={error} />}
    </>
  )
}
