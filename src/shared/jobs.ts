import { plural } from './text'
import type { BackgroundJob } from './types'

/** The names of these jobs that have one (a card names only those; an unnamed job only counts). */
export const knownNames = (jobs: readonly Pick<BackgroundJob, 'name'>[]): string[] => jobs.flatMap((j) => (j.name ? [j.name] : []))

/** A job as shown: its name, else what it is, for a job nothing names (yet). */
export const jobLabel = (job: Pick<BackgroundJob, 'kind' | 'name'>): string => job.name ?? (job.kind === 'agent' ? 'Background agent' : 'Background command')

/**
 * Background jobs named for a card: the one job's name ("Build approval box"), or the count and every name known
 * ("2 jobs: Build approval box, codex review"); null when no name is known.
 */
export function jobNames(count: number, names: readonly string[] = []): string | null {
  if (names.length === 0) return null
  if (count <= 1 && names.length === 1) return names[0]!
  return `${plural(Math.max(count, names.length), 'job', 'jobs')}: ${names.join(', ')}`
}

/** How long a job has run, briefly: "40s", "12m", "1h 5m"; null when its start is unknown. */
export function formatElapsed(startedAt: string | null, now: number): string | null {
  if (!startedAt) return null
  const secs = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000))
  if (Number.isNaN(secs)) return null
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  if (mins < 60) return `${mins}m`
  return `${Math.floor(mins / 60)}h ${mins % 60}m`
}
