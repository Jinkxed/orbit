import { DropdownSelect, Text } from '@orbit/design-system'
import { runnable } from '../shared/agents'
import { HOUSEKEEPING_BACKENDS, HOUSEKEEPING_KEY, HOUSEKEEPING_OFF as OFF, housekeepingChoice } from '../shared/housekeeping'
import type { HousekeepingBackend } from '../shared/housekeeping'
import type { OrbitBridge, Provider } from '../shared/types'
import { PROVIDER_NAME } from './providerNames'
import styles from './Settings.module.css'
import { useAgents } from './state/useAgents'
import { useSettingsChoice } from './state/useSettingsChoice'

/** Each backend by the model it runs (main's HOUSEKEEPING_MODELS): Haiku, Terra, and Gemini 4 Hydrogen, low effort. */
const MODEL_NAME: Record<HousekeepingBackend, string> = { claude: 'Haiku', codex: 'Terra', gemini: 'Hydrogen' }

const readStored = (settings: OrbitBridge['settings']) => settings.get(HOUSEKEEPING_KEY)

/**
 * The Housekeeping row: which model writes generated titles, update lines and decision candidates, and judges whether a
 * finished turn ends on a question written as text, or none. It shows the setting as main reads it
 * (housekeepingChoice), offers the backends that can run (any not found missing) and Off, and a stored one whose agent
 * is missing stays shown and says what runs instead. Off says what that costs: new questions in text are not detected
 * (judgments already made still count), so only question cards and approvals newly put a session in Needs you. A
 * failed write shows the setting as it still is, with why.
 */
export function HousekeepingPicker({ settings }: { settings: OrbitBridge['settings'] }) {
  const { detected, preferred } = useAgents()
  const { value: stored, write, error } = useSettingsChoice<string | null>(settings, null, readStored)
  const { shown, stale } = housekeepingChoice(stored, preferred, detected)
  const options = [...runnable(HOUSEKEEPING_BACKENDS, shown, detected).map((b) => ({ value: b, label: MODEL_NAME[b] })), { value: OFF, label: 'Off' }]
  return (
    <>
      <div className={styles.row}>
        <Text variant="body-sm" tone="secondary">
          Housekeeping
        </Text>
        <DropdownSelect name="Housekeeping" options={options} value={shown} onValueChange={(next) => write(next, [[HOUSEKEEPING_KEY, next]])} size="xs" hierarchy="secondary" />
      </div>
      {shown === OFF && (
        <Text variant="body-sm" tone="tertiary">
          New questions asked in plain text are not detected, so those sessions stay in Recent. Question cards and approvals still show in Needs you.
        </Text>
      )}
      {stale && <StaleNote stale={stale} using={preferred} />}
      {error && <SettingsError error={error} />}
    </>
  )
}

/** Says that a stored choice's agent is not installed, and which agent runs in its place until it is again. */
export function StaleNote({ stale, using }: { stale: Provider; using: Provider }) {
  return (
    <Text variant="body-sm" tone="tertiary">
      {PROVIDER_NAME[stale]} is not installed; using {PROVIDER_NAME[using]}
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
