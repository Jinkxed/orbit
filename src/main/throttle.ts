/**
 * Collapses calls per key into one trailing call `ms` after the first: a burst of CLI events for one goal sends
 * the renderer one change broadcast instead of one per event.
 */
export function throttleByKey<K extends string>(fn: (key: K) => void, ms: number): (key: K) => void {
  const pending = new Map<K, ReturnType<typeof setTimeout>>()
  return (key) => {
    if (pending.has(key)) return
    pending.set(
      key,
      setTimeout(() => {
        pending.delete(key)
        fn(key)
      }, ms),
    )
  }
}

/** Collapses calls into one trailing call `ms` after the first, like throttleByKey for a single key. */
export function throttle(fn: () => void, ms: number): () => void {
  let pending: ReturnType<typeof setTimeout> | null = null
  return () => {
    if (pending) return
    pending = setTimeout(() => {
      pending = null
      fn()
    }, ms)
  }
}
