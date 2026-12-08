import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../shared/errors'
import { closeChecksOfDoneSessions, closeStaleChecks } from './store/todos'

/** How often the open checks are swept for stale ones, after the sweep at launch. */
export const CHECK_SWEEP_MS = 6 * 60 * 60_000

/**
 * Closes, as a backstop, any open check whose session's done mark holds (closeChecksOfDoneSessions), then the checks
 * that became checks more than CHECK_STALE_MS ago, once now and every CHECK_SWEEP_MS (the interval never keeps Orbit
 * alive). The done mark goes first, so a check that is both closes as the mark's close, which un-marking reopens. `notify` runs after a sweep that closed any, so Tasks and the cards reload; one that throws is tried again at
 * every tick until it goes through, closes or not. A sweep that throws (a close, or `notify`) is logged and never ends
 * launch or the interval: the next tick tries again. Returns the stop.
 */
export function startCheckSweep(db: DatabaseSync, notify: () => void, now: () => number = Date.now): () => void {
  /** Closes committed that the windows have not been told about. */
  let untold = false
  const log = (err: unknown) => console.error(`[orbit] the check sweep failed: ${errorMessage(err)}`)
  const sweep = (): void => {
    try {
      // Each close commits on its own, so each is counted as it returns: a throw in the second still tells of the first.
      if (closeChecksOfDoneSessions(db) > 0) untold = true
      if (closeStaleChecks(db, now()) > 0) untold = true
    } catch (err) {
      log(err)
    }
    if (!untold) return
    try {
      notify()
      untold = false
    } catch (err) {
      log(err)
    }
  }
  sweep()
  const timer = setInterval(sweep, CHECK_SWEEP_MS)
  timer.unref()
  return () => clearInterval(timer)
}
