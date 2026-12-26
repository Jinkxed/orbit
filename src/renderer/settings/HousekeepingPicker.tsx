import { DropdownSelect, Text } from '@orbit/design-system'
import { isHiddenProvider, backgroundAgent, runnable } from '../../shared/agents'
import { HOUSEKEEPING_BACKENDS, HOUSEKEEPING_KEY, HOUSEKEEPING_OFF as OFF, housekeepingChoice, MODEL_NAME } from '../../shared/housekeeping'
import type { HousekeepingBackend } from '../../shared/housekeeping'
import type { OrbitBridge, Provider } from '../../shared/types'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { SettingRow } from './SettingRow'
import { useAgents } from '../state/useAgents'
import { useSettingsChoice } from '../state/useSettingsChoice'


const readStored = (settings: OrbitBridge['settings']) => settings.get(HOUSEKEEPING_KEY)

/** Shows the stored choice and its fallback, as determined by housekeepingChoice. */
export function HousekeepingPicker({ settings, onSaving }: {
  settings: OrbitBridge['settings']
  onSaving?(saving: boolean): void
}) {
  const { detected, preferred: fallback, stored: preference } = useAgents()
  const preferred = backgroundAgent(preference, fallback)
  const { value: stored, write, error } = useSettingsChoice<string | null>(settings, null, readStored, onSaving)
  const { shown, stale } = housekeepingChoice(stored, preferred, detected)
  const options = [...runnable(HOUSEKEEPING_BACKENDS, shown, detected).map((b) => ({ value: b, label: MODEL_NAME[b] })), { value: OFF, label: 'Off' }]
  return (
    <>
      <SettingRow label="Housekeeping" hint="This model writes titles, spots follow-ups for Needs you, and may suggest a reply after a turn.">
        <DropdownSelect name="Housekeeping" options={options} value={shown} onValueChange={(next) => write(next, [[HOUSEKEEPING_KEY, next]])} hierarchy="secondary" />
      </SettingRow>
      {shown === OFF && (
        <Text variant="body-sm" tone="tertiary">
          Suggested replies are off. New follow-ups in plain text stay in Recent. Question cards and approvals still show in Needs you.
        </Text>
      )}
      {stale && <StaleNote stale={stale} using={preferred} />}
      {error && <SettingsError error={error} />}
    </>
  )
}

/** Says that a stored choice's agent is not installed, and which agent runs in its place until it is again. */
export function StaleNote({ stale, using }: { stale: Provider; using: Provider }) {
  const { hidden } = useAgents()
  return (
    <Text variant="body-sm" tone="tertiary">
      {PROVIDER_NAME[stale]} is {isHiddenProvider(hidden, stale) ? 'hidden' : 'not installed'}; using {PROVIDER_NAME[using]}
    </Text>
  )
}

/** The line a settings control shows when its stored choice could not be read or its last pick could not be saved. */
export function SettingsError({ error, className }: { error: string; className?: string }) {
  return (
    <Text variant="body-sm" tone="system-destructive" role="alert" className={className}>
      {error}
    </Text>
  )
}
