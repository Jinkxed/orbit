import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { errorMessage } from '../../shared/errors'
import { isRecord } from '../../shared/guards'
import { parseCron, STANDING_RUNS_MAX, type AgentRun, type StandingAgent, type StandingState } from '../../shared/standing'
import { isMissing } from '../fsErrors'
import { claudeDesktopLink, claudeDesktopSessionsDir, readDesktopMetadata } from '../outside/sources/claude'
import type { AppState } from '../outside/sources/types'
import { nonEmpty } from '../outside/sources/util'
import { scheduledState } from './state'
import type { StandingReader } from './types'

const SOURCE = 'claude-desktop'
const TASKS_FILE = 'scheduled-tasks.json'

/** One task as the desktop app's scheduled-tasks.json records it: the fields this reader takes. */
interface ScheduledTask {
  id: string
  name: string
  /** A 5-field cron expression in the system's time zone; null for a task that fires once (fireAt). */
  cron: string | null
  /** When a one-time task fires (epoch ms); null for a cron task. */
  fireAt: number | null
  enabled: boolean
}

/** What one scheduled-tasks.json holds: its tasks, and by task id the times the app skipped a run (epoch ms). */
interface TasksFile {
  tasks: ScheduledTask[]
  skips: Map<string, number[]>
}

export interface ClaudeDesktopDeps {
  env?: NodeJS.ProcessEnv
  now?: () => number
  /**
   * The Claude app state the session scan read last (SessionSource.appState: the desktop metadata with the approval
   * waits folded in), or null before the first scan. Before it, the desktop metadata is read here.
   */
  appState?: () => Map<string, AppState> | null
}

/**
 * The Claude desktop app's scheduled tasks (the Agents tab's `claude-desktop` source), read only. Each
 * `<account>/<org>/scheduled-tasks.json` under the desktop sessions folder lists tasks; a task's runs are the desktop
 * sessions whose metadata names it (`scheduledTaskId`), taken from the app state the session scan read, never their
 * transcripts, so a run waits on Chad here exactly when it does on the Board; plus the runs the app recorded as skipped.
 * No sessions folder, or no tasks file in it, is no agents; a tasks file that is not JSON or not the expected shape
 * throws.
 */
export function claudeDesktopStanding({ env = process.env, now = Date.now, appState }: ClaudeDesktopDeps = {}): StandingReader {
  const sessions = async (): Promise<Map<string, AppState>> => appState?.() ?? (await readDesktopMetadata(env))
  return {
    id: SOURCE,
    read: async () => {
      const files = await Promise.all((await taskFiles(claudeDesktopSessionsDir(env))).map(readTasksFile))
      const runs = runsByTask(await sessions())
      const agents = new Map<string, StandingAgent>()
      for (const { tasks, skips } of files) {
        for (const task of tasks) {
          const agent = standingAgent(task, runs.get(task.id) ?? [], skips.get(task.id) ?? [], now())
          if (!agents.has(agent.key)) agents.set(agent.key, agent)
        }
      }
      return [...agents.values()]
    },
    link: async (taskId, runId) => {
      const runs = runsByTask(await sessions()).get(taskId) ?? []
      const run = runId === undefined ? runs[0] : runs.find((r) => r.desktopSessionId === runId)
      return run ? claudeDesktopLink(run.desktopSessionId) : null
    },
  }
}

/** A run session as this reader takes it: one the app can open, at a known time. */
type RunSession = AppState & { desktopSessionId: string; startedAt: number }

/** The desktop sessions that are scheduled tasks' runs, by task id, newest first; ones without a desktop id or a time are left out. */
function runsByTask(meta: Map<string, AppState>): Map<string, RunSession[]> {
  const byTask = new Map<string, RunSession[]>()
  for (const s of meta.values()) {
    if (!s.scheduledTaskId || !s.desktopSessionId || s.startedAt === null) continue
    const runs = byTask.get(s.scheduledTaskId) ?? []
    runs.push(s as RunSession)
    byTask.set(s.scheduledTaskId, runs)
  }
  for (const runs of byTask.values()) runs.sort((a, b) => b.startedAt - a.startedAt)
  return byTask
}

/**
 * How a run stands by its desktop metadata: waiting on Chad, its turn still open while its host may still run, failed by
 * the app's summary, else ok. A turn left open by a quit that did not wait on Chad is no run: once the app state says no
 * process holds the session (hostRunning false), it reads as the turn's other fields do; unknown (null) keeps the turn.
 */
function runResult(s: AppState): AgentRun['result'] {
  if (s.awaitingPerson) return 'needs-you'
  if (s.turnOpen && s.hostRunning !== false) return 'running'
  return s.summary?.category === 'failed' ? 'failed' : 'ok'
}

function standingAgent(task: ScheduledTask, sessions: RunSession[], skips: number[], now: number): StandingAgent {
  const ran: AgentRun[] = sessions.map((s) => ({ id: s.desktopSessionId, at: new Date(s.startedAt).toISOString(), result: runResult(s), opens: true }))
  const skipped: AgentRun[] = skips.map((at) => ({ id: `skipped-${at}`, at: new Date(at).toISOString(), result: 'skipped', opens: false }))
  const runs = [...ran, ...skipped].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, STANDING_RUNS_MAX)
  return {
    key: `${SOURCE}:${task.id}`,
    provider: 'claude',
    source: SOURCE,
    name: task.name,
    schedule: task.cron,
    enabled: task.enabled,
    state: stateOf(task, ran[0], now),
    lastRun: runs[0] ?? null,
    nextRunAt: task.enabled ? nextRun(task, now) : null,
    runs,
    opens: ran.length > 0,
    freshness: { kind: 'live' },
  }
}

/**
 * Where a task stands (scheduledState), except that a one-time task that has run, and is off or has its fire time
 * behind it, is done, as a Claude routine that runs once is (claudeCloud).
 */
function stateOf(task: ScheduledTask, latestRun: AgentRun | undefined, now: number): StandingState {
  const state = scheduledState(task.enabled, latestRun)
  const done = task.cron === null && latestRun !== undefined && (!task.enabled || nextRun(task, now) === null)
  return done && (state === 'scheduled' || state === 'paused') ? 'done' : state
}

/** ISO time of the task's next run after `now`: its cron's next fire, or its one-time fire still ahead; else null. */
function nextRun(task: ScheduledTask, now: number): string | null {
  if (task.cron !== null) return nextCronFire(task.cron, new Date(now))?.toISOString() ?? null
  return task.fireAt !== null && task.fireAt > now ? new Date(task.fireAt).toISOString() : null
}

/** Every `<account>/<org>/scheduled-tasks.json` under the desktop sessions folder that exists; none when the folder does not. */
async function taskFiles(dir: string): Promise<string[]> {
  const subdirs = async (path: string): Promise<string[]> => {
    try {
      return (await readdir(path, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => join(path, e.name))
    } catch (err) {
      if (isMissing(err)) return []
      throw new Error(`the desktop app's sessions folder could not be read (${errorMessage(err)})`)
    }
  }
  const orgs = (await Promise.all((await subdirs(dir)).map(subdirs))).flat()
  return orgs.map((org) => join(org, TASKS_FILE))
}

/** One tasks file read and checked; a missing one holds nothing. Throws, in a sentence the tab can show, when its shape is not the expected one. */
async function readTasksFile(path: string): Promise<TasksFile> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (err) {
    if (isMissing(err)) return { tasks: [], skips: new Map() }
    throw new Error(`${TASKS_FILE} could not be read (${errorMessage(err)})`)
  }
  return parseTasksFile(text)
}

/**
 * A scheduled-tasks.json's tasks and skips. As the app's own schema has it, a task needs an id, an on/off switch, and a
 * cron expression or a one-time fire time; its name falls back to its id. Skips (recordedSkips and recordedPlaceSkips:
 * by task id, a list of `{ at, reason }`) are optional, and an entry without a time is left out, as the app does.
 */
export function parseTasksFile(text: string): TasksFile {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error(`${TASKS_FILE} is not valid JSON`)
  }
  if (!isRecord(raw) || !Array.isArray(raw['scheduledTasks'])) throw new Error(`${TASKS_FILE} has no list of scheduled tasks`)
  const tasks = raw['scheduledTasks'].map((t: unknown): ScheduledTask => {
    const id = isRecord(t) ? nonEmpty(t['id']) : null
    if (!isRecord(t) || !id) throw new Error(`a task in ${TASKS_FILE} has no id`)
    const cron = nonEmpty(t['cronExpression'])
    const fireAt = typeof t['fireAt'] === 'number' ? t['fireAt'] : null
    if (cron === null && fireAt === null) throw new Error(`a task in ${TASKS_FILE} has no schedule`)
    if (typeof t['enabled'] !== 'boolean') throw new Error(`a task in ${TASKS_FILE} does not say whether it is on`)
    return { id, name: nonEmpty(t['displayName']) ?? id, cron, fireAt, enabled: t['enabled'] }
  })
  const skips = new Map<string, number[]>()
  for (const field of ['recordedSkips', 'recordedPlaceSkips']) {
    const byTask = raw[field]
    if (!isRecord(byTask)) continue
    for (const [taskId, list] of Object.entries(byTask)) {
      if (!Array.isArray(list)) continue
      const times = list.flatMap((s: unknown) => (isRecord(s) && typeof s['at'] === 'number' ? [s['at']] : []))
      skips.set(taskId, [...(skips.get(taskId) ?? []), ...times])
    }
  }
  return { tasks, skips }
}

/** How many days ahead the next fire is looked for: past a leap day, so `0 0 29 2 *` is found. */
const CRON_HORIZON_DAYS = 5 * 366

/**
 * The first time after `after` that a standard 5-field cron expression fires (parseCron), read in the system's time
 * zone (as the desktop app runs it); when both the day of month and the day of week are restricted, a day matching
 * either fires, as cron has it. Null for an expression it cannot read (macros, six fields), or one that never fires
 * within the horizon.
 */
export function nextCronFire(expression: string, after: Date): Date | null {
  const cron = parseCron(expression)
  if (!cron) return null
  const dayFires = (d: Date): boolean => {
    const byDate = cron.days.has(d.getDate())
    const byWeekday = cron.weekdays.has(d.getDay())
    return cron.months.has(d.getMonth() + 1) && (cron.dayOrWeekday ? byDate || byWeekday : byDate && byWeekday)
  }
  const sortedHours = [...cron.hours].sort((a, b) => a - b)
  const sortedMinutes = [...cron.minutes].sort((a, b) => a - b)
  const start = new Date(after.getFullYear(), after.getMonth(), after.getDate())
  for (let i = 0; i <= CRON_HORIZON_DAYS; i++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)
    if (!dayFires(day)) continue
    for (const h of sortedHours) {
      for (const m of sortedMinutes) {
        const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m)
        if (at.getTime() > after.getTime()) return at
      }
    }
  }
  return null
}
