/**
 * The clock and timer, injectable so tests drive time by hand. A callback may answer the work it started (a promise
 * that never rejects), so a hand clock can wait on it; the system clock ignores it.
 */
export interface DotUpdatesClock {
  now(): number
  setTimeout(cb: () => unknown, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const SYSTEM_CLOCK: DotUpdatesClock = {
  now: () => Date.now(),
  setTimeout: (cb, ms) => setTimeout(() => void cb(), ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}
