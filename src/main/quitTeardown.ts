import { errorMessage } from '../shared/errors'
import { withDeadline } from './timeout'

export interface QuitTeardownDeps {
  /** Closes every window at once, so nothing is sent to a page during the wait. */
  closeWindows(): void
  /** Quits for real; `before-quit` then lets it through. */
  quit(): void
  /** How long cleanup may take before the quit goes through anyway. */
  deadlineMs: number
}

/**
 * The quit's cleanup from several parts (an absent one is skipped): it waits for every part whatever the others do, so
 * one failing never cuts another short, then rejects with every failure's message joined, which QuitTeardown logs.
 */
export async function allCleanup(parts: (Promise<unknown> | undefined)[]): Promise<void> {
  const failed = (await Promise.allSettled(parts)).filter((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (failed.length > 0) throw new Error(failed.map((r) => errorMessage(r.reason)).join('; '))
}

/**
 * The quit's last stage, after Orbit's own teardown: the windows close at once, then the quit waits for cleanup
 * (housekeeping's saved conversations, the usage reads' CLIs and scratch folders) up to the deadline, and goes through
 * once. Every quit meanwhile (a second Cmd+Q, a closed last window) is held, so none exits early. What cleanup leaves is
 * removed by the next launch's sweep.
 */
export class QuitTeardown {
  /** `released`: a system shutdown came before teardown, so teardown runs without holding the quit. */
  private state: 'idle' | 'released' | 'waiting' | 'done' = 'idle'

  constructor(private readonly deps: QuitTeardownDeps) {}

  /**
   * Called first in `before-quit`: once teardown has started, holds the quit while cleanup runs (prevents it) and lets
   * it through after. Returns true when it handled the quit, so the caller does nothing else.
   */
  intercept(event: { preventDefault(): void }): boolean {
    if (this.state === 'idle' || this.state === 'released') return false
    if (this.state === 'waiting') event.preventDefault()
    return true
  }

  /** Starts the wait on `cleanup` and holds this quit; after release() the quit goes through, and a second call does nothing. */
  start(event: { preventDefault(): void }, cleanup: Promise<unknown>): void {
    if (this.state === 'released') {
      this.state = 'done'
      cleanup.catch((err: unknown) => console.warn(`[orbit] quit: ${errorMessage(err)}`))
      return
    }
    event.preventDefault()
    if (this.state !== 'idle') return
    this.state = 'waiting'
    this.deps.closeWindows()
    void withDeadline(cleanup, this.deps.deadlineMs, 'cleanup ran out of time')
      .then(
        () => {},
        (err: unknown) => console.warn(`[orbit] quit: ${errorMessage(err)}`),
      )
      .then(() => this.finish())
  }

  /** A system shutdown or logout is never held: before teardown, its quit will go straight through; during the wait, it quits now. */
  release(): void {
    if (this.state === 'idle') this.state = 'released'
    else if (this.state === 'waiting') this.finish()
  }

  private finish(): void {
    if (this.state === 'done') return
    this.state = 'done'
    this.deps.quit()
  }
}
