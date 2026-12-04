import { isRecord } from '../../../shared/guards'
import type { BackgroundJob } from '../../../shared/types'

/** A self-paced loop's one job: the session holds at most one pending wakeup, which each ScheduleWakeup replaces. */
export const WAKEUP_JOB_ID = 'loop-wakeup'

/**
 * How the message Orbit sends to end a session's loops begins: a tag, so it reads as machine-written (machineWritten)
 * and no thread or turn takes it for a prompt of Chad's (isPromptEntry).
 */
export const STOP_LOOP_TAG = '<orbit-stop-loop>'

/** The only answer the message asks Claude for. */
export const STOP_LOOP_ANSWER = 'Loop stopped.'

/** Whether a prompt's text is a stop-loop message Orbit sent. */
export const isStopLoopText = (text: string): boolean => text.trimStart().startsWith(STOP_LOOP_TAG)

/** The CronCreate job ids among these loops: every loop but a self-paced loop's wakeup. */
export const cronIds = (loops: readonly Pick<BackgroundJob, 'id'>[]): string[] => loops.map((j) => j.id).filter((id) => id !== WAKEUP_JOB_ID)

/**
 * The message Stop sends into a Claude session with loops scheduled: CronDelete each job its record shows, and stop a
 * pending wakeup (ScheduleWakeup with `stop: true`), then answer STOP_LOOP_ANSWER. An interrupt or a stopped process
 * does not end them: a resumed session restores its jobs.
 */
export function stopLoopText(loops: readonly Pick<BackgroundJob, 'id'>[]): string {
  const ids = cronIds(loops)
  const steps = [
    ...(ids.length ? [`call CronDelete for each of these job ids: ${ids.join(', ')}`] : []),
    ...(ids.length < loops.length ? ['call ScheduleWakeup with stop: true'] : []),
  ]
  return `${STOP_LOOP_TAG}The user pressed Stop in Orbit. Cancel this session's loops: ${steps.join('; then ')}. Do nothing else, and reply with only: ${STOP_LOOP_ANSWER}</orbit-stop-loop>`
}

/** Whether an input is exactly these fields, no more. */
const exactly = (input: unknown, keys: string[]): input is Record<string, unknown> =>
  isRecord(input) && Object.keys(input).sort().join() === [...keys].sort().join()

/**
 * The input the turn that cancels the loops may run a tool call with, without a card, rebuilt exactly as allowed:
 * ScheduleWakeup with exactly `{stop: true}`, CronDelete with exactly `{id}` for a job id Orbit recorded for the run
 * (`ids`). Null for anything else, which is declined.
 */
export function stopLoopAllows(tool: string, input: unknown, ids: ReadonlySet<string>): Record<string, unknown> | null {
  if (tool === 'ScheduleWakeup') return exactly(input, ['stop']) && input['stop'] === true ? { stop: true } : null
  if (tool === 'CronDelete') return exactly(input, ['id']) && typeof input['id'] === 'string' && ids.has(input['id']) ? { id: input['id'] } : null
  return null
}
