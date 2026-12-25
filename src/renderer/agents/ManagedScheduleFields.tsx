import { Button, DropdownSelect, Input, Text, Textarea } from '@orbit/design-system'
import { hasManagedSchedule, normalizeManagedCron, sameManagedTiming, type ManagedBinding, type ManagedBridge, type ManagedProject, validSlackCheck, type SlackCheck, isManagedCadence, managedCronError, type ManagedCadence, type ManagedModel, type ManagedTiming } from '../../shared/managedRuns'
import { effortLabel } from '../../shared/models'
import { nextCronFire, scheduleInWords } from '../../shared/standing'
import { DAY_SHORT } from '../../shared/schedule'
import styles from './ManagedAgents.module.css'
import { DayToggles } from '../settings/DayToggles'

type Repeat = ManagedCadence | 'half-hour'
const HALF_HOUR = '*/30 * * * *'
const CADENCES = [
  { value: 'half-hour', label: 'Every 30 minutes' },
  { value: 'daily', label: 'Every day' }, { value: 'weekdays', label: 'Weekdays' }, { value: 'custom', label: 'Specific days' },
  { value: 'cron', label: 'Cron' },
]

export function managedDaysLabel({ cadence, days }: Pick<ManagedTiming, 'cadence' | 'days'>) {
  if (cadence === 'custom') return days?.length ? days.map((day) => DAY_SHORT[day]).join(', ') : 'Choose days'
  return cadence === 'weekdays' ? 'Weekdays' : 'Every day'
}

export function managedDate(at: number, timeZone: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(at)
}

export function ManagedRepeat({ cadence, disabled, onChange }: {
  cadence: Repeat
  disabled: boolean
  onChange(cadence: Repeat): void
}) {
  return <DropdownSelect name="Repeat" options={CADENCES} hierarchy="secondary" value={cadence} disabled={disabled}
    onValueChange={(value) => { if (value === 'half-hour' || isManagedCadence(value)) onChange(value) }} />
}

export const MANAGED_DEFAULT_EFFORT = 'Provider default'
export const MANAGED_SESSION_CHANGE = 'Changing the folder, model, or reasoning effort starts a new session on the next run.'

export function ManagedEffort({ model, effort, disabled, onChange }: {
  model: ManagedModel
  effort: string | null
  disabled: boolean
  onChange(effort: string | null): void
}) {
  const options = [{ value: '', label: MANAGED_DEFAULT_EFFORT }, ...model.efforts.map((value) => ({ value, label: effortLabel(value) }))]
  if (effort !== null && !model.efforts.includes(effort))
    options.push({ value: effort, label: `${effortLabel(effort)} (unavailable)` })
  return <DropdownSelect name="Reasoning effort" options={options} hierarchy="secondary" value={effort ?? ''} disabled={disabled}
    onValueChange={(value) => onChange(value || null)} />
}

export function ManagedDays({ days, disabled, onChange }: {
  days: number[]
  disabled: boolean
  onChange(days: number[]): void
}) {
  return <>
    <DayToggles label="Schedule days" days={days} disabled={disabled} onChange={onChange} />
    {!days.length && <Text variant="body-sm" tone="secondary">Choose one or more days.</Text>}
  </>
}

export function cronLabel(cron: string) {
  const words = scheduleInWords(cron)
  return words === cron ? cron : words + ' · ' + cron
}

type Settings = ManagedTiming & { slackCheck?: SlackCheck }

export function timingForm(saved?: Settings | null) {
  const cadence: Repeat = saved?.cron === HALF_HOUR ? 'half-hour' : saved?.cadence ?? 'daily'
  return {
    time: saved?.time ?? '', cadence, days: saved?.days ?? [], cron: saved?.cron ?? '',
    slackCheck: saved?.slackCheck, enableOverride: undefined as boolean | undefined,
  }
}

export function scheduleEdit(form: ReturnType<typeof timingForm>, saved: ManagedBinding | null | undefined, revision: number) {
  const { time, cadence, days, cron, slackCheck } = form
  const timing: Settings = cadence === 'half-hour' ? { time: null, cadence: 'cron', cron: HALF_HOUR }
    : cadence === 'cron' ? { time: null, cadence, cron: normalizeManagedCron(cron) }
    : { time: time || null, cadence, ...(cadence === 'custom' && { days }) }
  if (slackCheck) timing.slackCheck = slackCheck
  const dirty = timing.time !== (saved?.time ?? null) || timing.cadence !== (saved?.cadence ?? 'daily') ||
    timing.cron !== saved?.cron || timing.days?.join() !== saved?.days?.join() ||
    slackCheck?.channelId !== saved?.slackCheck?.channelId || slackCheck?.match !== saved?.slackCheck?.match
  // Resolve the zone and compare cron dates once when the user asks to review.
  const review = async (api: ManagedBridge, folder: string): Promise<ScheduleReview> => {
    const { project, timeZone } = await api.reviewFolder(folder)
    const enable = hasManagedSchedule(timing) && (saved?.revision !== revision || saved.enabled || !sameManagedTiming(timing, saved))
    return { project, timeZone, enable }
  }
  const invalid = cadence === 'cron' ? !!managedCronError(cron) : cadence === 'custom' && !days.length
  return { timing, dirty, review, invalid: invalid || (!!slackCheck && (!validSlackCheck(slackCheck) || !(timing.time || timing.cron))) }
}

export type ScheduleReview = { project: ManagedProject; timeZone: string; enable: boolean }

export function ScheduleApproval({ enabled, disabled, onChange }: {
  enabled: boolean
  disabled: boolean
  onChange(enabled: boolean): void
}) {
  return <label className={styles.approval}>
    <input type="checkbox" checked={enabled} disabled={disabled} onChange={event => onChange(event.target.checked)} />
    Enable schedule on approval
  </label>
}

export function ManagedCron({ value, disabled, onChange }: {
  value: string
  disabled: boolean
  onChange(value: string): void
}) {
  const error = managedCronError(value)
  const next = error ? null : nextCronFire(value, new Date())
  const label = scheduleInWords(value)
  const hint = next && label === value
    ? 'Next local time ' + next.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : label
  return <>
    <label>
      Cron expression
      <Input value={value} placeholder="*/15 * * * *" disabled={disabled} maxLength={256}
        onChange={(event) => onChange(event.target.value)} />
    </label>
    <Text variant="body-sm" tone={error && value ? 'system-destructive' : 'secondary'}>
      {value ? error ?? hint : 'Minute, hour, day of month, month, weekday. Use */15 * * * * for every 15 minutes.'}
    </Text>
  </>
}

export function SlackFields({ value, disabled, onChange }: {
  value?: SlackCheck
  disabled: boolean
  onChange(value?: SlackCheck): void
}) {
  if (!value) return <div><Button hierarchy="ghost" disabled={disabled}
    onClick={() => onChange({ channelId: '', match: '' })}>Add Slack check</Button></div>
  return <>
    <label>Public Slack channel ID
      <Input value={value.channelId} disabled={disabled} maxLength={16} placeholder="C0123456789"
        onChange={event => onChange({ ...value, channelId: event.target.value.trim() })} />
    </label>
    <label>When should the agent run?
      <Textarea value={value.match} disabled={disabled} maxLength={500} rows={2} placeholder="Requests for a release review"
        onChange={event => onChange({ ...value, match: event.target.value })} />
    </label>
    <Text variant="body-sm" tone="secondary">
      On schedule, Codex checks Slack. Housekeeping screens new excerpts. Quiet checks use no model.
      Files and large batches go straight to the agent. Run now skips this filter.
    </Text>
    <div><Button hierarchy="ghost" disabled={disabled} onClick={() => onChange()}>Remove Slack check</Button></div>
  </>
}

export function scheduleLabel(config: ManagedTiming) {
  if (config.cron) return cronLabel(config.cron)
  const { time } = config
  if (!time) return 'Manual runs only'
  const clock = new Date(`2000-01-01T${time}:00Z`).toLocaleTimeString(undefined, {
    hour: 'numeric', minute: '2-digit', timeZone: 'UTC',
  })
  return `${managedDaysLabel(config)} at ${clock}`
}
