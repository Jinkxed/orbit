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

/** Resolves after `ms`, or as soon as `signal` aborts (its listener removed either way). */
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })

/**
 * `promise`, or, once `signal` aborts first, a rejection with its reason, `onAbort` called then. With no signal, the
 * promise itself.
 */
export function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined, onAbort?: () => void): Promise<T> {
  if (!signal) return promise
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      onAbort?.()
      reject(signal.reason)
    }
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    const settle = () => signal.removeEventListener('abort', abort)
    promise.then(
      (v) => (settle(), resolve(v)),
      (err: unknown) => (settle(), reject(err)),
    )
  })
}

export interface RetryOptions {
  /** Whether a failure may pass if tried again. */
  retryable: (err: unknown) => boolean | Promise<boolean>
  everyMs: number
}

/** Calls `fn` until it resolves, again every `everyMs` while its failure is retryable; else rejects with that failure. */
export async function retryWhile<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
  for (;;) {
    try {
      return await fn()
    } catch (err) {
      if (!(await opts.retryable(err))) throw err
      await sleep(opts.everyMs)
    }
  }
}
