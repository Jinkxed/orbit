import { Button } from '@orbit/design-system'
import { ToggleLeft, ToggleRight } from 'lucide-react'
import { SUGGESTED_REPLIES_KEY } from '../../shared/housekeeping'
import { readOnOff } from '../../shared/onOff'
import type { OrbitBridge } from '../../shared/types'
import { SettingsError } from './HousekeepingPicker'
import { SettingRow } from './SettingRow'
import { useSettingsChoice } from '../state/useSettingsChoice'

const LABEL = 'Suggested replies'
const HINT = 'When on, the housekeeping model uses your latest prompt and the agent’s reply to suggest a follow-up. Requires Housekeeping to be on.'
const readStored = readOnOff(SUGGESTED_REPLIES_KEY)

export function SuggestedRepliesSetting({ settings }: { settings: OrbitBridge['settings'] }) {
  const { value, ready, write, error } = useSettingsChoice(settings, 'on', readStored)
  const on = value === 'on'
  const toggle = () => {
    const next = on ? 'off' : 'on'
    write(next, [[SUGGESTED_REPLIES_KEY, next]])
  }

  return (
    <>
      <SettingRow label={LABEL} hint={HINT}>
        {ready && (
          <Button
            role="switch"
            aria-label={LABEL}
            aria-checked={on}
            aria-description={HINT}
            startIcon={on ? <ToggleRight /> : <ToggleLeft />}
            onClick={toggle}
          >
            {on ? 'On' : 'Off'}
          </Button>
        )}
      </SettingRow>
      {error && <SettingsError error={error} />}
    </>
  )
}
