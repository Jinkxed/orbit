/** Bridge rows contain only primitives, arrays and plain records. Compare all fields, including optional ones. */
export function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) ? !Array.isArray(b) || a.length !== b.length : Array.isArray(b)) return false
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>
  const keys = Object.keys(left), other = Object.keys(right)
  if (keys.length !== other.length) return false
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!
    if (key !== other[i] && !Object.hasOwn(right, key)) return false
    if (!sameData(left[key], right[key])) return false
  }
  return true
}

/** Reuse unchanged rows even when their positions shift. In the common aligned case no index is needed. */
export function shareRows<T extends { id: string }>(old: T[], next: T[]): T[] {
  if (old === next) return old
  if (!old.length) return next.length ? next : old
  let byId: Map<string, T> | undefined
  let unchanged = old.length === next.length
  const rows = next.map((row, i) => {
    let previous: T | undefined = old[i]
    if (previous?.id !== row.id) {
      if (!byId) {
        byId = new Map()
        for (const item of old) byId.set(item.id, item)
      }
      previous = byId.get(row.id)
      unchanged = false
    }
    if (previous && sameData(previous, row)) return previous
    unchanged = false
    return row
  })
  return unchanged ? old : rows
}
