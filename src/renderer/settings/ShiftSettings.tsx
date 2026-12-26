import { DropdownSelect, HStack, Input, Text } from '@orbit/design-system'
import { useMemo, useState } from 'react'
import { ON_OFF_OPTIONS } from '../../shared/onOff'
import { modelKey } from '../../shared/models'
import { isTime } from '../../shared/schedule'
import { parseShiftSettings, SHIFT_SETTINGS_KEY, type ShiftSettings as ShiftSettingsValue } from '../../shared/shifts'
import type { AgentChoice, OrbitBridge } from '../../shared/types'
import { ModelPicker } from '../composer/ModelPicker'
import { EffortPicker } from '../composer/RunSettings'
import { useStartingChoice } from '../composer/send'
import { SETTINGS_LOOK } from './DefaultModelPicker'
import { SettingsError } from './HousekeepingPicker'
import { DayToggles } from './DayToggles'
import { SettingRow } from './SettingRow'
import styles from './Settings.module.css'
import { storedOf } from '../shifts/useShifts'
import { shiftable } from '../shifts/ShiftLinks'
import { useSettingsRecord } from '../state/useSettingsChoice'

type Settings = OrbitBridge['settings']

const SAME = 'default'
const OWN = 'own'
const MODEL_OPTIONS = [
  { value: SAME, label: 'Same as my default model' },
  { value: OWN, label: 'Another model' },
]

/**
 * Settings > Shifts: when Night shift starts and on which days (none turns it off), the model shifts run on (the default
 * model unless another is picked, with its effort, on the prompt box's own dropdowns), and whether the Mac is kept awake
 * while a shift has work running. Stored as JSON under `shifts`, each change saved at once; a time being typed that is
 * not a time yet stays on screen until it is one. The controls show only once the stored value is read, since each
 * save writes the whole value: one made on the defaults before then, or after a failed read, would overwrite it.
 */
export function ShiftSettings({ settings }: { settings: Settings }) {
  const { value: saved, loaded, save: store, error } = useSettingsRecord(settings, SHIFT_SETTINGS_KEY, parseShiftSettings)
  const [time, setTime] = useState<string | null>(null)
  const [choosingOther, setChoosingOther] = useState(false)
  const starting = useStartingChoice()
  // The shift model as a choice; none on the default model, or on a model no longer offered (then "Same as my default").
  const own = useMemo(() => storedOf(saved), [saved])
  const save = (patch: Partial<ShiftSettingsValue>) => store({ ...saved, ...patch })
  const pickModel = (next: AgentChoice) => {
    if (!shiftable(next.provider)) return
    setChoosingOther(false)
    save({ model: modelKey(next.model, next.provider), effort: next.effort })
  }

  return (
    <div role="group" aria-label="Shifts" className={styles.group}>
      {loaded && (
        <>
          <SettingRow label="Night shift" hint="Select the days it should start.">
            <div className={styles.times}>
              <Input
                type="time"
                aria-label="Night shift starts"
                className={styles.time}
                value={time ?? saved.nightTime}
                onChange={(e) => {
                  const value = e.target.value
                  if (!isTime(value)) return setTime(value)
                  setTime(null)
                  if (value !== saved.nightTime) save({ nightTime: value })
                }}
              />
              <DayToggles label="Night shift days" days={saved.nightDays} onChange={(nightDays) => save({ nightDays })} />
            </div>
          </SettingRow>
          {saved.nightDays.length === 0 && (
            <Text variant="body-sm" tone="tertiary">
              Night shift is off until a day is on.
            </Text>
          )}
          <SettingRow label="Model" hint="Individual items can override this choice.">
            <HStack gap="gap-sm" align="center" wrap>
              <DropdownSelect
                name="Shift model"
                options={MODEL_OPTIONS}
                value={own || choosingOther ? OWN : SAME}
                onValueChange={(next) => {
                  if (next === SAME) {
                    setChoosingOther(false)
                    save({ model: null, effort: null })
                  } else if (!own && shiftable(starting.provider)) {
                    pickModel(starting)
                  } else if (!own) {
                    setChoosingOther(true)
                  }
                }}
                hierarchy="secondary"
              />
              {(own || choosingOther) && (
                <>
                  <ModelPicker choice={own ?? starting} onChange={pickModel} look={SETTINGS_LOOK} offerFast={false} offerCopilot={false} />
                  {own && <EffortPicker model={own.model} provider={own.provider} effort={own.effort} look={SETTINGS_LOOK} onPick={(effort) => pickModel({ ...own, effort })} />}
                </>
              )}
            </HStack>
          </SettingRow>
          {!shiftable((own ?? starting).provider) && <Text variant="body-sm" tone="tertiary">Choose Claude, Codex or Gemini for shift work.</Text>}
          <div className={styles.row}>
            <Text variant="body-emphasis-sm">
              Keep this Mac awake while a shift runs
            </Text>
            <DropdownSelect
              name="Keep this Mac awake while a shift runs"
              options={ON_OFF_OPTIONS}
              value={saved.keepAwake ? 'on' : 'off'}
              onValueChange={(next) => save({ keepAwake: next === 'on' })}
              hierarchy="secondary"
            />
          </div>
        </>
      )}
      {error && <SettingsError error={error} />}
      <Text variant="body-sm" tone="tertiary">
        Shifts start while Orbit is running, also with its window closed.
      </Text>
    </div>
  )
}
