import { plural } from './text'
import type { BackgroundJob } from './types'

/** What a card calls a loop: it says it is looping, with its prompt when known. */
const loopName = (name: string | null): string => (name ? `Looping: ${name}` : 'Looping')

/** The names of these jobs that have one, as a card says them (a loop always: loopName; an unnamed job only counts). */
export const knownNames = (jobs: readonly Pick<BackgroundJob, 'kind' | 'name'>[]): string[] =>
  jobs.flatMap((j) => (j.kind === 'loop' ? [loopName(j.name)] : j.name ? [j.name] : []))

/** What each kind of job is called while nothing names it (yet). */
const UNNAMED: Record<BackgroundJob['kind'], string> = {
  agent: 'Background agent',
  shell: 'Background command',
  loop: 'Scheduled loop',
  workflow: 'Workflow',
}

/**
 * Whether a job of this kind writes records of its own that keep it live: an agent its transcript, a workflow its agents'
 * transcripts. A shell or loop has none, only its session's record.
 */
export const writesOwnRecords = (kind: BackgroundJob['kind']): boolean => kind === 'agent' || kind === 'workflow'

/** A job as shown: its name, else what it is, for a job nothing names (yet). */
export const jobLabel = (job: Pick<BackgroundJob, 'kind' | 'name'>): string => job.name ?? UNNAMED[job.kind]

/**
 * Background jobs named for a card's hover: the one job's name ("Build approval box"), or the count and every name known
 * ("2 jobs: Build approval box, codex review"); null when no name is known.
 */
export function jobNames(count: number, names: readonly string[] = []): string | null {
  if (names.length === 0) return null
  if (count <= 1 && names.length === 1) return names[0]!
  return `${plural(Math.max(count, names.length), 'job', 'jobs')}: ${names.join(', ')}`
}

/**
 * How long something has run, briefly: "40s", "12m", "1h 5m"; with `seconds`, to the second under an hour ("3m 12s"),
 * as a running turn's time ticks. Null when its start is unknown.
 */
export function formatElapsed(startedAt: string | null | undefined, now: number, { seconds = false } = {}): string | null {
  if (!startedAt) return null
  const secs = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000))
  if (Number.isNaN(secs)) return null
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  if (mins < 60) return seconds ? `${mins}m ${secs % 60}s` : `${mins}m`
  return `${Math.floor(mins / 60)}h ${mins % 60}m`
}
