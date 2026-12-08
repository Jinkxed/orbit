/**
 * Collapses calls per key into one trailing call `ms` after the first: a burst of changes for one key sends one call
 * instead of one per change.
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

/**
 * Collapses calls into one trailing call `ms` after the first, like throttleByKey for a single key. With `leading`, the
 * first call in a quiet spell runs at once and opens an `ms` window; calls during it make one trailing call at its end,
 * which opens the next window, so a burst still runs at most once per `ms`.
 */
export function throttle(fn: () => void, ms: number, opts: { leading?: boolean } = {}): () => void {
  let pending: ReturnType<typeof setTimeout> | null = null
  if (!opts.leading)
    return () => {
      if (pending) return
      pending = setTimeout(() => {
        pending = null
        fn()
      }, ms)
    }
  let again = false
  const openWindow = (): void => {
    pending = setTimeout(() => {
      pending = null
      if (!again) return
      again = false
      fn()
      openWindow()
    }, ms)
  }
  return () => {
    if (pending) {
      again = true
      return
    }
    fn()
    openWindow()
  }
}
