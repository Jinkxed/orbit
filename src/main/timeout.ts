/**
 * Rejects with `message` when `promise` has not settled after `ms`, calling `onTimeout` first; the timer is cleared
 * however the race ends.
 */
export function withDeadline<T>(promise: Promise<T>, ms: number, message: string, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.()
      reject(new Error(message))
    }, ms)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

/**
 * Waits until `promise` settles or `ms` passed, whichever comes first: true when it settled (either way) in time. Never
 * rejects; the timer is cleared either way, and never keeps the process alive.
 */
export function waitAtMost(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms)
    timer.unref?.()
    const settled = () => {
      clearTimeout(timer)
      resolve(true)
    }
    promise.then(settled, settled)
  })
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export interface RetryOptions {
  /** Epoch ms after which a failure is final. */
  until: number
  /** Whether a failure may pass if tried again. */
  retryable: (err: unknown) => boolean | Promise<boolean>
  everyMs: number
}

/**
 * Calls `fn` until it resolves, again every `everyMs` while its failure is retryable and `until` has not passed; else
 * rejects with its last failure.
 */
export async function retryUntil<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
  for (;;) {
    try {
      return await fn()
    } catch (err) {
      if (Date.now() >= opts.until || !(await opts.retryable(err))) throw err
      await sleep(opts.everyMs)
    }
  }
}
