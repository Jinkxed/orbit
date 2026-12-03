import type { BackgroundJob } from '../src/shared/types'

/** `n` unnamed background shells, as a record that showed `n` jobs running stores them (the count is the list's length). */
export const fakeJobs = (n: number): BackgroundJob[] =>
  Array.from({ length: n }, (_, i) => ({ id: `job-${i}`, kind: 'shell' as const, name: null, startedAt: null, activity: null }))
