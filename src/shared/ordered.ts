/** Keep the untouched part of a sorted list. Only replacements are sorted. */
export function patchOrder<T>(
  current: T[], removed: ReadonlySet<T>, added: T[], compare: (a: T, b: T) => number,
): T[] {
  if (!removed.size && !added.length) return current
  // Look up small patches by sort key. Move references with native array operations.
  if (removed.size <= 8 && added.length <= 8) {
    const next = current.slice()
    for (const before of removed) {
      const last = insertionPoint(next, before, compare) - 1
      // If sort keys tie, remove the matching object.
      const at = next[last] === before ? last : next.lastIndexOf(before, last)
      if (at < 0) continue
      if (removed.size === 1 && added.length === 1 && compare(before, added[0]!) === 0) {
        next[at] = added[0]!
        return next
      }
      next.splice(at, 1)
    }
    for (const value of added) next.splice(insertionPoint(next, value, compare), 0, value)
    return next
  }
  const kept = removed.size ? current.filter(value => !removed.has(value)) : current
  if (!added.length) return kept
  added.sort(compare)
  if (!kept.length) return added
  const next: T[] = []
  let index = 0
  for (const value of kept) {
    while (index < added.length && compare(added[index]!, value) < 0) next.push(added[index++]!)
    next.push(value)
  }
  return next.concat(added.slice(index))
}

function insertionPoint<T>(items: readonly T[], value: T, compare: (a: T, b: T) => number) {
  let left = 0
  let right = items.length
  while (left < right) {
    const middle = (left + right) >>> 1
    if (compare(items[middle]!, value) <= 0) left = middle + 1
    else right = middle
  }
  return left
}

export function indexMember<K, V>(index: Map<K, Set<V>>, key: K, value: V, add: boolean) {
  const bucket = index.get(key)
  if (add) {
    if (bucket) bucket.add(value)
    else index.set(key, new Set([value]))
  } else if (bucket) {
    bucket.delete(value)
    if (!bucket.size) index.delete(key)
  }
}
