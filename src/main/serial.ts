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
