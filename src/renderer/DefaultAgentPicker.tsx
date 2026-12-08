import { DropdownSelect, Text } from '@orbit/design-system'
import { useState } from 'react'
import { runnable } from '../shared/agents'
import { CLI_PROVIDERS, isCliProvider } from '../shared/types'
import { SettingsError } from './HousekeepingPicker'
import { PROVIDER_NAME } from '../shared/providerNames'
import styles from './Settings.module.css'
import { useAgents } from './state/useAgents'
import { saveFailed } from './state/useSettingsChoice'

/**
 * The Default agent row: the choice setup asks for, made later. Lists the agents that can run (any not found missing),
 * shows the one defaults follow, and stores a pick; a failed write keeps the agent as it was and says why.
 */
export function DefaultAgentPicker() {
  const { detected, preferred, setPreferred } = useAgents()
  const [error, setError] = useState<string | null>(null)
  const options = runnable(CLI_PROVIDERS, preferred, detected).map((p) => ({ value: p, label: PROVIDER_NAME[p] }))
  const pick = (next: string) => {
    if (!isCliProvider(next) || next === preferred) return
    setError(null)
    setPreferred(next).catch((err: unknown) => setError(saveFailed(err)))
  }
  return (
    <>
      <div className={styles.row}>
        <Text variant="body-sm" tone="secondary">
          Default agent
        </Text>
        <DropdownSelect name="Default agent" options={options} value={preferred} onValueChange={pick} size="xs" hierarchy="secondary" />
      </div>
      {error && <SettingsError error={error} />}
    </>
  )
}
