import { InputControlItem, Text } from '@orbit/design-system'
import { useEffect, useRef, useState } from 'react'
import type { WorkSchedule } from '../../shared/schedule'
import { DEFAULT_SHIFT_SETTINGS, nightWords, parseShiftSettings, SHIFT_SETTINGS_KEY, type ShiftSettings } from '../../shared/shifts'
import type { OrbitBridge } from '../../shared/types'
import { SettingsError } from '../settings/HousekeepingPicker'
import { inertWhen } from '../inert'
import { ScheduleFields, scheduleProblem, readSchedule } from '../settings/ScheduleSettings'
import { SettingRow } from '../settings/SettingRow'
import { readFailed, saveFailed } from '../state/useSettingsChoice'
import { SetupActions } from './SetupActions'
import styles from './SetupPage.module.css'

export function ScheduleStep({ settings, saveSchedule, saving, onSaving, onContinue, onBack }: {
  settings: OrbitBridge['settings']
  saveSchedule: OrbitBridge['shifts']['saveSchedule']
  saving: boolean
  onSaving(saving: boolean): void
  onContinue(): void
  onBack(): void
}) {
  const [schedule, setSchedule] = useState<WorkSchedule | null>(null)
  const [shifts, setShifts] = useState<ShiftSettings | null>(null)
  const [nightEnabled, setNightEnabled] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const writePending = useRef(false)

  useEffect(() => {
    let live = true
    Promise.all([readSchedule(settings), settings.get(SHIFT_SETTINGS_KEY)]).then(
      ([workSchedule, savedShifts]) => {
        if (!live) return
        const value = parseShiftSettings(savedShifts)
        setSchedule(workSchedule)
        setShifts(savedShifts ? value : { ...value, keepAwake: false })
        setNightEnabled(Boolean(savedShifts) && value.nightDays.length > 0)
      },
      (err: unknown) => { if (live) setError(readFailed(err)) },
    )
    return () => { live = false }
  }, [settings])

  const problem = schedule && scheduleProblem(schedule)
  const message = problem ?? error
  const nightDays = shifts?.nightDays.length ? shifts.nightDays : DEFAULT_SHIFT_SETTINGS.nightDays
  const save = async () => {
    if (!schedule || !shifts || problem || writePending.current) return
    writePending.current = true
    onSaving(true)
    setError(null)
    try {
      const next = { ...shifts, nightDays: nightEnabled ? nightDays : [] }
      await saveSchedule(JSON.stringify(schedule), JSON.stringify(next))
      onContinue()
    } catch (err) {
      setError(saveFailed(err))
    } finally {
      writePending.current = false
      onSaving(false)
    }
  }

  return (
    <>
      <Text variant="body-sm" tone="secondary" className={styles.lede}>
        Orbit compares recorded agent hours with your scheduled hours so far this week. Nights and days off count toward agent hours.
      </Text>
      {schedule && shifts ? (
        <>
          <fieldset aria-label="Work schedule" className={styles.schedule} disabled={saving} {...inertWhen(saving)}>
            <ScheduleFields onboarding value={schedule} onChange={setSchedule} />
          </fieldset>
          <fieldset aria-label="Shift preferences" className={styles.schedule} disabled={saving} {...inertWhen(saving)}>
            <SettingRow label="Night shift" hint={`While Orbit is running, start queued Night shift items at ${nightWords({ ...shifts, nightDays })}.`}>
              <InputControlItem variant="checkbox" label="Enable Night shift" disabled={saving}
                state={nightEnabled ? 'selected' : 'enabled'} onToggle={() => setNightEnabled(!nightEnabled)} />
            </SettingRow>
            <SettingRow label="Keep this Mac awake" hint="Keep your Mac awake while a shift has work running.">
              <InputControlItem variant="checkbox" label="Keep awake during shifts" disabled={saving}
                state={shifts.keepAwake ? 'selected' : 'enabled'} onToggle={() => setShifts({ ...shifts, keepAwake: !shifts.keepAwake })} />
            </SettingRow>
          </fieldset>
        </>
      ) : !error && <Text variant="body-sm" tone="secondary" role="status">Loading work schedule</Text>}
      {message && <SettingsError error={message} />}
      <SetupActions
        busy={saving}
        continueDisabled={!schedule || !shifts || Boolean(problem)}
        onContinue={() => void save()}
        onBack={() => { if (!writePending.current) onBack() }}
      />
    </>
  )
}
