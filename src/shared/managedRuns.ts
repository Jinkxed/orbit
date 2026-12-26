import { isRecord } from './guards'
import { matchesCronDay, parseCron } from './standing'
import { isDays, isTime } from './schedule'
import type { AgentPlan, Revision } from './portableAgents'
import type { CliProvider } from './types'

export const MANAGED_CADENCES = ['daily', 'weekdays', 'custom', 'cron'] as const
export type ManagedCadence = (typeof MANAGED_CADENCES)[number]
export const isManagedCadence = (value: unknown): value is ManagedCadence =>
  MANAGED_CADENCES.some((cadence) => cadence === value)

export interface ManagedTiming {
  /** Optional wall-clock time in this Mac's timezone. */
  time: string | null
  cadence?: ManagedCadence
  /** Custom weekdays, 0 = Sunday through 6 = Saturday. */
  days?: number[]
  /** Five local cron fields, mutually exclusive with time and days. */
  cron?: string
}

export const hasManagedSchedule = (timing: ManagedTiming) => !!(timing.time || timing.cron)

export function managedCronError(value: string): string | null {
  const parsed = value.length <= 256 && parseCron(value)
  if (!parsed) return 'Enter five cron fields, for example */15 * * * *.'
  // A restricted weekday can also match by itself. Otherwise check against a leap year.
  if (!parsed.dayOrWeekday && ![...parsed.months].some(month =>
    Math.min(...parsed.days) <= new Date(2000, month, 0).getDate()))
    return 'This date never occurs. Check the day and month.'
  return null
}

export const normalizeManagedCron = (cron: string) => cron.trim().replace(/\s+/g, ' ')

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]
const WEEKDAYS = [1, 2, 3, 4, 5]
export const managedDays = (timing: ManagedTiming) => timing.days ?? (timing.cadence === 'weekdays' ? WEEKDAYS : EVERY_DAY)

// Compare when checks run, including alternate spellings such as MON-FRI and 1-5.
export function sameManagedTiming(a: ManagedTiming, b: ManagedTiming): boolean {
  if (!a.cron && !b.cron) return a.time === b.time && managedDays(a).join() === managedDays(b).join()
  if (a.cron === b.cron) return true
  if (!a.cron || !b.cron) return false
  const left = parseCron(a.cron)
  const right = parseCron(b.cron)
  if (!left || !right) return false
  for (const field of ['minutes', 'hours'] as const) {
    if (left[field].size !== right[field].size) return false
    for (const value of left[field]) if (!right[field].has(value)) return false
  }
  // Check each possible date and weekday, including leap day. A month with no
  // matching dates (for example, February for a check on the 31st) has no effect.
  for (const month of new Set([...left.months, ...right.months])) {
    const last = new Date(2000, month, 0).getDate()
    const inLeft = left.months.has(month)
    const inRight = right.months.has(month)
    for (let date = 1; date <= last; date++) {
      for (const weekday of EVERY_DAY) {
        if ((inLeft && matchesCronDay(left, date, weekday)) !== (inRight && matchesCronDay(right, date, weekday))) return false
      }
    }
  }
  return true
}

export function managedTiming({ time, cadence = 'daily', days, cron }: Record<string, unknown>): ManagedTiming {
  if (cadence === 'cron') {
    if (time != null || days !== undefined || typeof cron !== 'string')
      throw new Error('Supply a cron expression without a separate time or days.')
    const error = managedCronError(cron)
    if (error) throw new Error(error)
    return { time: null, cadence, cron: normalizeManagedCron(cron) }
  }
  if (cron !== undefined) throw new Error('Choose Cron to set a cron expression.')
  if (time !== null && !isTime(time)) throw new Error('Enter a valid local schedule time or leave it blank.')
  if (!isManagedCadence(cadence)) throw new Error('Choose a schedule repeat option.')
  if (cadence === 'custom') {
    if (!Array.isArray(days) || !isDays([...days]) || !days.length || new Set(days).size !== days.length)
      throw new Error('Choose one or more distinct days of the week.')
    return { time, cadence, days: [...days].sort((a, b) => a - b) }
  }
  if (days !== undefined) throw new Error('Choose Specific days to set individual days.')
  return { time, cadence }
}

export interface SlackCheck {
  channelId: string
  match: string
}

export function validSlackCheck(value: unknown): value is SlackCheck {
  return isRecord(value) && typeof value.channelId === 'string' && /^C[A-Z0-9]{8,15}$/.test(value.channelId) &&
    typeof value.match === 'string' && !!value.match.trim() && value.match.length <= 500
}

export function managedSchedule(raw: Record<string, unknown>, value = raw.slackCheck): ManagedTiming & { slackCheck?: SlackCheck } {
  const timing = managedTiming(raw)
  if (value == null) return timing
  if (!hasManagedSchedule(timing)) throw new Error('Set a schedule before adding a Slack check.')
  if (!validSlackCheck(value)) throw new Error('Choose a Slack channel ID and a short matching rule.')
  return { ...timing, slackCheck: { channelId: value.channelId, match: value.match.trim() } }
}

export interface ManagedConfig extends ManagedTiming {
  slackCheck?: SlackCheck
  folder: string
  provider: CliProvider
  model: string
  /** Null or absent leaves effort to the provider. */
  effort?: string | null
}

export interface ManagedModel {
  provider: CliProvider
  id: string
  label: string
  efforts: readonly string[]
}

export function managedEffort(value: unknown): ManagedConfig['effort'] {
  if (value === undefined || value === null || (typeof value === 'string' && value)) return value
  throw new Error('Choose a valid reasoning effort or use the provider default.')
}

export function managedModelError(model: ManagedModel | undefined, effort: ManagedConfig['effort']): string | null {
  if (!model) return 'The selected provider or model is unavailable. Review run settings.'
  if (effort != null && !model.efforts.includes(effort))
    return 'The selected reasoning effort is unavailable for this model. Review run settings.'
  return null
}

export type ManagedOutcome = 'quiet' | 'filtered' | 'starting' | 'handed_off' | 'completed' | 'failed' | 'interrupted'
export interface ManagedAttempt {
  id: string
  at: number
  trigger: 'manual' | 'scheduled'
  outcome: ManagedOutcome
  runId: string | null
  sessionLink: string | null
}

export interface ManagedProject {
  folder: string
  folderId: string
}

export interface ManagedBinding extends ManagedConfig {
  /** Local board preference. Never part of a portable plan or proposed run configuration. */
  autoDone?: boolean
  token: string
  revision: number
  approved: boolean
  enabled: boolean
}

export interface ManagedState {
  binding: ManagedBinding | null
  models: ManagedModel[]
  nextAt: number | null
  timeZone: string
  runId: string | null
  busy: boolean
  canRun: boolean
  status: string | null
  needsYou?: boolean
  lastAt: number | null
  lastAttempt: 'quiet' | 'filtered' | 'preparing' | 'sent' | 'failed' | 'interrupted' | null
  error: string | null
  history: ManagedAttempt[]
}

export const MANAGED_ACTIONS = ['configure', 'approve', 'enable', 'pause', 'run_now', 'revise', 'rename', 'archive', 'detach'] as const
export type ManagedAction = (typeof MANAGED_ACTIONS)[number]
export type ManagedDraft = Revision & { definition: AgentPlan }
export type ManagedRequest = {
  id: string
  action: ManagedAction
  draft: ManagedDraft
  config: ManagedConfig | null
  moveFrom?: string
  folderRepair?: boolean
  proposed?: ManagedDraft
  enable?: boolean
  replace?: { draft: ManagedDraft; config: ManagedConfig }
  timeZone: string
}
export type ManagedConversation = { drafts: ManagedDraft[]; request: ManagedRequest | null }

export type { ManagedBridge } from './agentBridge'
