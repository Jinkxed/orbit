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
