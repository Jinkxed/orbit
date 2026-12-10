import { Button, DropdownSelect, Input, Text } from '@orbit/design-system'
import { useState } from 'react'
import { defaultSchedule, isTime, minutesOf, parseSchedule, SCHEDULE_KEY } from '../shared/schedule'
import type { WeekHours, WorkSchedule } from '../shared/schedule'
import type { OrbitBridge } from '../shared/types'
import { SettingsError } from './HousekeepingPicker'
import styles from './Settings.module.css'
import { useSettingsChoice } from './state/useSettingsChoice'
import { formatRatio, hoursSummary } from './usage/format'
import { useWeekHours } from './usage/useWeekHours'

type Settings = OrbitBridge['settings']

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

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
const timesProblem = (start: string, end: string) => {
  if (!isTime(start) || !isTime(end)) return 'Enter a start and an end time'
  return minutesOf(end) > minutesOf(start) ? null : 'End must be after start'
}

/** This week's hours as one line: "Agents 61h · You 24h · 2.5x", the ratio "n/a" before any scheduled time passed. */
const hoursLine = (h: WeekHours) => `${hoursSummary(h)} · ${formatRatio(h.ratio)}`

/**
 * The Schedule section of Settings: the days and hours Chad works, in a timezone (the system's unless he picks one),
 * stored as JSON under `schedule`. It is the human side of the agents-to-you hours ratio, shown under it for this week.
 * Each change is saved at once, except a start and end that do not make a day (the end not after the start), which
 * stay on screen with why until fixed. The hours come from the WeekHoursProvider, which reads them again whenever the
 * schedule is saved.
 */
export function ScheduleSettings({ settings }: { settings: Settings }) {
  const { value: saved, write, error } = useSettingsChoice(settings, defaultSchedule(SYSTEM_TZ), readSchedule)
  // Times being edited that cannot be saved yet; null when what shows is what is saved.
  const [draft, setDraft] = useState<{ start: string; end: string } | null>(null)
  const week = useWeekHours()

  const save = (next: WorkSchedule) => write(next, [[SCHEDULE_KEY, JSON.stringify(next)]])

  const times = draft ?? { start: saved.start, end: saved.end }
  const problem = draft && timesProblem(draft.start, draft.end)

  const setTime = (field: 'start' | 'end', value: string) => {
    const next = { ...times, [field]: value }
    if (timesProblem(next.start, next.end)) {
      setDraft(next)
      return
    }
    setDraft(null)
    save({ ...saved, ...next })
  }

  const toggleDay = (day: number) =>
    save({ ...saved, days: saved.days.includes(day) ? saved.days.filter((d) => d !== day) : [...saved.days, day].sort((a, b) => a - b) })

  return (
    <div role="group" aria-label="Schedule" className={styles.group}>
      <div className={styles.row}>
        <Text variant="body-sm" tone="secondary">
          Work days
        </Text>
        <div role="group" aria-label="Work days" className={styles.days}>
          {DAYS.map((label, day) => {
            const on = saved.days.includes(day)
            return (
              <Button key={label} hierarchy={on ? 'primary' : 'secondary'} size="xs" aria-pressed={on} onClick={() => toggleDay(day)}>
                {label}
              </Button>
            )
          })}
        </div>
      </div>
      <div className={styles.row}>
        <Text variant="body-sm" tone="secondary">
          Hours
        </Text>
        <div className={styles.times}>
          <Input type="time" aria-label="Start" className={styles.time} value={times.start} onChange={(e) => setTime('start', e.target.value)} />
          <Text variant="body-sm" tone="tertiary">
            to
          </Text>
          <Input type="time" aria-label="End" className={styles.time} value={times.end} onChange={(e) => setTime('end', e.target.value)} />
        </div>
      </div>
      {problem && <SettingsError error={problem} />}
      <div className={styles.row}>
        <Text variant="body-sm" tone="secondary">
          Time zone
        </Text>
        <DropdownSelect
          name="Time zone"
          options={zoneOptions(saved.timeZone)}
          value={saved.timeZone}
          onValueChange={(timeZone) => timeZone !== saved.timeZone && save({ ...saved, timeZone })}
          size="xs"
          hierarchy="secondary"
        />
      </div>
      <div className={styles.row}>
        <Text variant="body-sm" tone="secondary">
          This week
        </Text>
        <Text variant="body-sm" tone="primary" role="status">
          {week ? hoursLine(week) : ''}
        </Text>
      </div>
      {error && <SettingsError error={error} />}
    </div>
  )
}
