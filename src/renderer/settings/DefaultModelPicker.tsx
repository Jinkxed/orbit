import { HStack } from '@orbit/design-system'
import { useCallback, useState } from 'react'
import { modelKey } from '../../shared/models'
import { type AgentChoice, isCliProvider } from '../../shared/types'
import { ModelPicker } from '../composer/ModelPicker'
import { EffortPicker, type DropdownLook } from '../composer/RunSettings'
import { useStartingChoice } from '../composer/send'
import { SettingsError } from './HousekeepingPicker'
import { SettingRow } from './SettingRow'
import { useAgents } from '../state/useAgents'
import { saveFailed } from '../state/useSettingsChoice'

/** Settings rows' dropdowns: outlined and the same height as the fields. */
export const SETTINGS_LOOK: DropdownLook = { hierarchy: 'secondary', size: 'sm' }

/**
 * The Default model row: the model, effort and speed new sessions start on, picked with the prompt box's own Model and
 * Effort dropdowns (an agent not installed is dimmed, a hidden one left out). It shows what a new session starts on now
 * (useStartingChoice) and stores a pick with its provider as the preferred agent, the choice setup asks for; a failed write
 * keeps the default as it was and says why.
 */
export function DefaultModelPicker() {
  const { setDefault } = useAgents()
  const [error, setError] = useState<string | null>(null)
  const choice = useStartingChoice()
  // Stable, as `choice` is: ModelPicker drops a Fast the installed CLI cannot run through it (onChange) when either
  // changes, so a new one each render would write again after every failed write.
  const pick = useCallback(
    (next: AgentChoice) => {
      if (!isCliProvider(next.provider)) return
      setError(null)
      setDefault({ model: modelKey(next.model, next.provider), effort: next.effort, fast: next.fast }, next.provider).catch((err: unknown) => setError(saveFailed(err)))
    },
    [setDefault],
  )
  return (
    <>
      <SettingRow label="Default model" hint="Applies to new sessions. You can switch models before sending.">
        <HStack gap="gap-sm" align="center" wrap>
          <ModelPicker choice={choice} onChange={pick} look={SETTINGS_LOOK} />
          <EffortPicker model={choice.model} provider={choice.provider} effort={choice.effort} look={SETTINGS_LOOK} onPick={(effort) => pick({ ...choice, effort })} />
        </HStack>
      </SettingRow>
      {error && <SettingsError error={error} />}
    </>
  )
}
