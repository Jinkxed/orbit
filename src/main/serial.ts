/**
 * Runs calls one at a time per key, in call order: each starts once the previous call for its key settled, resolved or
 * rejected (a failure never blocks the next), and a key is forgotten once its last call settled.
 */
export function serialByKey<K>(): <T>(key: K, fn: () => Promise<T>) => Promise<T> {
  const tails = new Map<K, Promise<unknown>>()
  return (key, fn) => {
    const next = (tails.get(key) ?? Promise.resolve()).then(fn)
    const tail = next.catch(() => {})
    tails.set(key, tail)
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key)
    })
    return next
  }
}

/**
 * Calls joined per key: a call while one for its key runs answers that run's promise instead of starting another, and a
 * key is forgotten once its run settles, so the next call starts afresh.
 */
export function joinByKey<K>(): <T>(key: K, fn: () => Promise<T>) => Promise<T> {
  const running = new Map<K, Promise<unknown>>()
  return <T>(key: K, fn: () => Promise<T>): Promise<T> => {
    const current = running.get(key) as Promise<T> | undefined
    if (current) return current
    const next = fn().finally(() => {
      if (running.get(key) === next) running.delete(key)
    })
    running.set(key, next)
    return next
  }
}

/** Runs joined per key, as joinByKey, that each have a Stop: the run is handed an AbortSignal that Stop aborts. */
export interface StoppableByKey<K> {
  /** Joins the run for `key` while one runs, else starts `fn` with a new signal. */
  run<T>(key: K, fn: (stop: AbortSignal) => Promise<T>): Promise<T>
  /**
   * Stops the run for `key`, if one runs: its signal aborts, and the key is forgotten at once, so a call made while the
   * stopped run winds down starts afresh rather than joining it (stopAll still waits for it). True when there was one.
   */
  stop(key: K): boolean
  /**
   * Stops every run (quit), answering once each run settled, resolved or rejected, those stopped earlier by `stop` and
   * still winding down included, so the quit can wait for what a run cleans up after its Stop (an install's staging
   * copy, its disk image's mount).
   */
  stopAll(): Promise<void>
}

/** joinByKey whose runs can be stopped (StoppableByKey). */
export function stoppableByKey<K>(): StoppableByKey<K> {
  const running = new Map<K, { promise: Promise<unknown>; controller: AbortController }>()
  /** Runs stopped by key that have not settled yet: no longer joinable, but still awaited by stopAll. */
  const windingDown = new Set<Promise<unknown>>()
  /** Stops the run for `key`, holding it in windingDown until it settles; false when none ran. */
  const end = (key: K): boolean => {
    const entry = running.get(key)
    if (!entry) return false
    running.delete(key)
    entry.controller.abort()
    const forget = () => windingDown.delete(settled)
    const settled: Promise<unknown> = entry.promise.then(forget, forget)
    windingDown.add(settled)
    return true
  }
  return {
    run<T>(key: K, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
      const current = running.get(key)
      if (current) return current.promise as Promise<T>
      const controller = new AbortController()
      const promise = (async () => fn(controller.signal))().finally(() => {
        if (running.get(key)?.controller === controller) running.delete(key)
      })
      running.set(key, { promise, controller })
      return promise
    },
    stop: end,
    stopAll: async () => {
      ;[...running.keys()].forEach(end)
      await Promise.all([...windingDown])
    },
  }
}

/** One call at a time: a call while one runs answers that run's promise (joinByKey with a single key). */
export function joinInFlight<T>(fn: () => Promise<T>): () => Promise<T> {
  const join = joinByKey<null>()
  return () => join(null, fn)
}

export interface CoalescedOptions {
  /** True once no further run should start: a run asked for meanwhile is dropped (the owner stopped or was disposed). */
  stopped?: () => boolean
  /** Called once each run ends, after it is cleared, so a call made here starts a new run. */
  settled?: () => void
}

/**
 * `fn` run one at a time: a call while it runs asks for one more run after it (however many calls asked) and answers
 * the current run's promise, which settles once that further run is done too. The run in flight is cleared in the same
 * step its loop last checks for a further call, never a tick later: a call in between would ask a loop that has ended,
 * and be lost. `fn` handles its own failures; one that rejects ends the run and rejects its callers.
 */
export function coalesced(fn: () => Promise<void>, { stopped = () => false, settled }: CoalescedOptions = {}): () => Promise<void> {
  let running: Promise<void> | null = null
  let again = false
  return () => {
    if (running) {
      again = true
      return running
    }
    running = (async () => {
      try {
        do {
          again = false
          await fn()
        } while (again && !stopped())
      } finally {
        running = null
        again = false
        settled?.()
      }
    })()
    return running
  }
}
