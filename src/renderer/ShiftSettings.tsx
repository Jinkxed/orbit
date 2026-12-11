import { DropdownSelect, HStack, Input, Text } from '@orbit/design-system'
import { useMemo, useState } from 'react'
import { ON_OFF_OPTIONS } from '../shared/onOff'
import { modelKey } from '../shared/models'
import { isTime } from '../shared/schedule'
import { DEFAULT_SHIFT_SETTINGS, parseShiftSettings, SHIFT_SETTINGS_KEY, type ShiftSettings as ShiftSettingsValue } from '../shared/shifts'
import type { AgentChoice, OrbitBridge } from '../shared/types'
import { ModelPicker } from './composer/ModelPicker'
import { EffortPicker } from './composer/RunSettings'
import { useStartingChoice } from './composer/send'
import { SETTINGS_LOOK } from './DefaultModelPicker'
import { SettingsError } from './HousekeepingPicker'
import { DayToggles } from './ScheduleSettings'
import styles from './Settings.module.css'
import { storedOf } from './shifts/useShifts'
import { useSettingsChoice } from './state/useSettingsChoice'

type Settings = OrbitBridge['settings']

const SAME = 'default'
const OWN = 'own'
const MODEL_OPTIONS = [
  { value: SAME, label: 'Same as my default model' },
  { value: OWN, label: 'Another model' },
]

const readShiftSettings = async (settings: Settings): Promise<ShiftSettingsValue> => parseShiftSettings(await settings.get(SHIFT_SETTINGS_KEY))

/**
 * Settings > Shifts: when Night shift starts and on which days (none turns it off), the model shifts run on (the default
 * model unless another is picked, with its effort, on the prompt box's own dropdowns), and whether the Mac is kept awake
 * while a shift has work running. Stored as JSON under `shifts`, each change saved at once; a time being typed that is
 * not a time yet stays on screen until it is one. The controls show only once the stored value is read, since each
 * save writes the whole value: one made on the defaults before then, or after a failed read, would overwrite it.
 */
export function ShiftSettings({ settings }: { settings: Settings }) {
  const { value: saved, loaded, write, error } = useSettingsChoice(settings, DEFAULT_SHIFT_SETTINGS, readShiftSettings)
  const [time, setTime] = useState<string | null>(null)
  const starting = useStartingChoice()
  // The shift model as a choice; none on the default model, or on a model no longer offered (then "Same as my default").
  const own = useMemo(() => storedOf(saved), [saved])
  const save = (patch: Partial<ShiftSettingsValue>) => {
    const next = { ...saved, ...patch }
    write(next, [[SHIFT_SETTINGS_KEY, JSON.stringify(next)]])
  }
  const pickModel = (next: AgentChoice) => save({ model: modelKey(next.model, next.provider), effort: next.effort })

  return (
    <div role="group" aria-label="Shifts" className={styles.group}>
      {loaded && (
        <>
          <div className={styles.row}>
            <Text variant="body-sm" tone="secondary">
              Night shift
            </Text>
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
          </div>
          {saved.nightDays.length === 0 && (
            <Text variant="body-sm" tone="tertiary">
              Night shift is off until a day is on.
            </Text>
          )}
          <div className={styles.row}>
            <Text variant="body-sm" tone="secondary">
              Model
            </Text>
            <HStack gap="gap-sm" align="center">
              <DropdownSelect
                name="Shift model"
                options={MODEL_OPTIONS}
                value={own ? OWN : SAME}
                onValueChange={(next) => (next === SAME ? save({ model: null, effort: null }) : !own && pickModel(starting))}
                size="xs"
                hierarchy="secondary"
              />
              {own && (
                <>
                  <ModelPicker choice={own} onChange={pickModel} look={SETTINGS_LOOK} offerFast={false} />
                  <EffortPicker model={own.model} provider={own.provider} effort={own.effort} look={SETTINGS_LOOK} onPick={(effort) => pickModel({ ...own, effort })} />
                </>
              )}
            </HStack>
          </div>
          <div className={styles.row}>
            <Text variant="body-sm" tone="secondary">
              Keep this Mac awake while a shift runs
            </Text>
            <DropdownSelect
              name="Keep this Mac awake while a shift runs"
              options={ON_OFF_OPTIONS}
              value={saved.keepAwake ? 'on' : 'off'}
              onValueChange={(next) => save({ keepAwake: next === 'on' })}
              size="xs"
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
