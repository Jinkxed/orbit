import { Button } from '@orbit/design-system'
import { ToggleLeft, ToggleRight } from 'lucide-react'
import { readOnOff } from '../../shared/onOff'
import type { OrbitBridge } from '../../shared/types'
import { SettingsError } from './HousekeepingPicker'
import { SettingRow } from './SettingRow'
import { useSettingsChoice } from '../state/useSettingsChoice'

const KEY = 'ui.board.solarSystemBackground'
const LABEL = 'Solar system background'
const HINT = 'Show the animated solar system on Home.'
const readStored = readOnOff(KEY)

export function useSolarSystemBackground(settings: OrbitBridge['settings']) {
  const { value, ready, write, error } = useSettingsChoice(settings, 'on', readStored)
  const enabled = value === 'on'
  const toggle = () => {
    const next = enabled ? 'off' : 'on'
    write(next, [[KEY, next]])
  }
  return { enabled, ready, toggle, error }
}

export type SolarSystemBackgroundPreference = ReturnType<typeof useSolarSystemBackground>

export function SolarSystemBackgroundSetting({ enabled, ready, toggle, error }: SolarSystemBackgroundPreference) {
  return (
    <>
      <SettingRow label={LABEL} hint={HINT}>
        {ready && (
          <Button
            role="switch"
            aria-label={LABEL}
            aria-checked={enabled}
            aria-description={HINT}
            startIcon={enabled ? <ToggleRight /> : <ToggleLeft />}
            onClick={toggle}
          >
            {enabled ? 'On' : 'Off'}
          </Button>
        )}
      </SettingRow>
      {error && <SettingsError error={error} />}
    </>
  )
}
