import { Button, DropdownSelect, Input, Text } from '@orbit/design-system'
import { useState } from 'react'
import { defaultSchedule, formatHours, isTime, minutesOf, parseSchedule, SCHEDULE_KEY, workMinutes } from '../../shared/schedule'
import type { WorkSchedule } from '../../shared/schedule'
import type { OrbitBridge } from '../../shared/types'
import { SettingsError } from './HousekeepingPicker'
import { DayToggles } from './DayToggles'
import { SettingRow } from './SettingRow'
import styles from './Settings.module.css'
import { useSettingsChoice } from '../state/useSettingsChoice'
import { hoursSummary } from '../usage/format'
import { type ScheduledHours, useWeekHours } from '../usage/useWeekHours'

type Settings = OrbitBridge['settings']

export const SYSTEM_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone

/** Every IANA timezone the runtime knows, read once; underscores read as spaces. */
let zones: { value: string; label: string }[] | null = null
const zoneOptions = (current: string) => {
  zones ??= Intl.supportedValuesOf('timeZone').map((value) => ({ value, label: value.replace(/_/g, ' ') }))
  // A zone the list does not carry (an alias the system reports) still shows as chosen.
  return zones.some((z) => z.value === current) ? zones : [{ value: current, label: current.replace(/_/g, ' ') }, ...zones]
}

export const readSchedule = async (settings: Settings): Promise<WorkSchedule> => parseSchedule(await settings.get(SCHEDULE_KEY), SYSTEM_TZ)

/** Why a start and end cannot be saved, or null when they can. */
const timesProblem = ({ start, end }: WorkSchedule) => {
  if (!isTime(start) || !isTime(end)) return 'Enter a start and an end time'
  return minutesOf(end) > minutesOf(start) ? null : 'End must be after start'
}

const hoursProblem = (schedule: WorkSchedule) => timesProblem(schedule) ??
  (workMinutes(schedule).overLimit ? 'Choose fewer days or shorter hours to stay within 40 hours a week.' : null)

export function scheduleProblem(schedule: WorkSchedule) {
  return schedule.days.length ? hoursProblem(schedule) : 'Choose at least one work day.'
}

export function ScheduleFields({ value, onChange, onboarding }: {
  value: WorkSchedule
  onChange(schedule: WorkSchedule): void
  onboarding?: boolean
}) {
  const { lunch, week } = workMinutes(value)
  const breakLength = lunch === 60 ? '1-hour' : `${lunch}-minute`
  const hint = week > 0
    ? `${formatHours(week * 60_000)} per week` + (lunch ? ` after a ${breakLength} lunch four hours into each day.` : '. Up to 40 hours a week.')
    : 'Enter a start and end on the same day.'
  const setTime = (field: 'start' | 'end', time: string) => onChange({ ...value, [field]: time })
  return (
    <>
      <SettingRow
        label="Work days"
        hint={onboarding
          ? 'Choose the days you normally work.'
          : 'Night shift can start new items until your next workday begins. If you select no days, the cutoff is 12 hours after the scheduled or manual start.'}
      >
        <DayToggles label="Work days" days={value.days} onChange={(days) => onChange({ ...value, days })} />
      </SettingRow>
      <SettingRow label="Hours" hint={hint}>
        <div className={styles.times}>
          <Input type="time" aria-label="Start" className={styles.time} value={value.start} onChange={(e) => setTime('start', e.target.value)} />
          <Text variant="body-sm" tone="tertiary">
            to
          </Text>
          <Input type="time" aria-label="End" className={styles.time} value={value.end} onChange={(e) => setTime('end', e.target.value)} />
        </div>
      </SettingRow>
      <SettingRow label="Time zone" hint="Applies to both work hours and Night shift.">
        <DropdownSelect
          name="Time zone"
          options={zoneOptions(value.timeZone)}
          value={value.timeZone}
          onValueChange={(timeZone) => timeZone !== value.timeZone && onChange({ ...value, timeZone })}
          hierarchy="secondary"
        />
      </SettingRow>
    </>
  )
}

function AgentHours({ hours }: { hours: ScheduledHours }) {
  const { periods, totals, previousTotals, detail } = hoursSummary(hours)
  return (
    <>
      <div className={styles.row}>
        <Text variant="body-emphasis-sm">Agent hours</Text>
        <Text variant="body-sm" tone="primary" role="status">{periods}</Text>
      </div>
      <Text variant="body-sm" tone="secondary">{totals}</Text>
      <Text variant="body-sm" tone="secondary">{previousTotals}</Text>
      {detail && <Text variant="body-sm" tone="secondary">{detail}</Text>}
      <Text variant="body-sm" tone="secondary">
        Weeks start Monday in your time zone. Each active session counts separately, including side sessions, nights and days off.
        This week uses scheduled hours so far. Last week uses the full schedule.
      </Text>
    </>
  )
}

export function ScheduleSettings({ settings }: { settings: Settings }) {
  const [attempt, setAttempt] = useState(0)
  return <ScheduleEditor key={attempt} settings={settings} retryRead={() => setAttempt((n) => n + 1)} />
}

function ScheduleEditor({ settings, retryRead }: { settings: Settings; retryRead(): void }) {
  const { value: saved, write, error, loaded, saving } = useSettingsChoice(settings, defaultSchedule(SYSTEM_TZ), readSchedule)
  const [draft, setDraft] = useState<WorkSchedule | null>(null)
  const week = useWeekHours()
  const value = draft ?? saved
  const problem = hoursProblem(value)
  const unavailable = week && week !== 'unset' && 'retry' in week
  const retry = () => {
    if (!loaded) retryRead()
    if (unavailable) week.retry()
  }

  const save = (next: WorkSchedule) => write(next, [[SCHEDULE_KEY, JSON.stringify(next)]])
  const edit = (next: WorkSchedule) => {
    if (hoursProblem(next)) {
      setDraft(next)
      // While a time field is incomplete, keep independent changes if the saved times still fit.
      if (timesProblem(next) && (next.days !== saved.days || next.timeZone !== saved.timeZone)) {
        const independent = { ...saved, days: next.days, timeZone: next.timeZone }
        if (!hoursProblem(independent)) save(independent)
      }
      return
    }
    setDraft(null)
    save(next)
  }

  return (
    <div role="group" aria-label="Schedule" className={styles.group}>
      {loaded && <ScheduleFields value={value} onChange={edit} />}
      {problem && <SettingsError error={problem} />}
      {week === 'unset' && loaded && (
        <SettingRow label="Agent hours" hint={saved.days.length ? 'Confirm these hours to see your agent hours ratio.' : 'Choose at least one work day to see your agent hours ratio.'}>
          {!!saved.days.length && <Button hierarchy="primary" disabled={saving || !!problem} onClick={() => save(saved)}>Use this schedule</Button>}
        </SettingRow>
      )}
      {week && week !== 'unset' && !unavailable && <AgentHours hours={week} />}
      {(unavailable || (!loaded && error)) && (
        <SettingRow label="Work schedule unavailable" hint="Try reading your saved hours again.">
          <Button hierarchy="secondary" onClick={retry}>Try again</Button>
        </SettingRow>
      )}
      {error && <SettingsError error={error} />}
    </div>
  )
}
