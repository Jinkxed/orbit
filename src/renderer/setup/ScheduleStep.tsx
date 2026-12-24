import { Text } from '@orbit/design-system'
import { useEffect, useRef, useState } from 'react'
import { SCHEDULE_KEY, type WorkSchedule } from '../../shared/schedule'
import type { OrbitBridge } from '../../shared/types'
import { SettingsError } from '../settings/HousekeepingPicker'
import { inertWhen } from '../inert'
import { ScheduleFields, scheduleProblem, readSchedule } from '../settings/ScheduleSettings'
import { readFailed, saveFailed } from '../state/useSettingsChoice'
import { SetupActions } from './SetupActions'
import styles from './SetupPage.module.css'

export function ScheduleStep({ settings, saving, onSaving, onContinue, onBack }: {
  settings: OrbitBridge['settings']
  saving: boolean
  onSaving(saving: boolean): void
  onContinue(): void
  onBack(): void
}) {
  const [schedule, setSchedule] = useState<WorkSchedule | null>(null)
  const [error, setError] = useState<string | null>(null)
  const writePending = useRef(false)

  useEffect(() => {
    let live = true
    readSchedule(settings).then(
      (value) => { if (live) setSchedule(value) },
      (err: unknown) => { if (live) setError(readFailed(err)) },
    )
    return () => { live = false }
  }, [settings])

  const problem = schedule && scheduleProblem(schedule)
  const message = problem ?? error
  const save = async () => {
    if (!schedule || problem || writePending.current) return
    writePending.current = true
    onSaving(true)
    setError(null)
    try {
      await settings.set(SCHEDULE_KEY, JSON.stringify(schedule))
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
      {schedule ? (
        <fieldset className={styles.schedule} disabled={saving} {...inertWhen(saving)}>
          <ScheduleFields onboarding value={schedule} onChange={setSchedule} />
        </fieldset>
      ) : !error && <Text variant="body-sm" tone="secondary" role="status">Loading work schedule</Text>}
      {message && <SettingsError error={message} />}
      <SetupActions
        busy={saving}
        continueDisabled={!schedule || Boolean(problem)}
        onContinue={() => void save()}
        onBack={() => { if (!writePending.current) onBack() }}
      />
    </>
  )
}
