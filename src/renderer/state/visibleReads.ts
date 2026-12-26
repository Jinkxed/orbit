/** One dirty bit per read, even when several different broadcasts invalidate the same list. */
export function visibleReads(onResume?: () => void) {
  let active = true
  const dirty = new Set<() => void>()
  const flush = () => {
    if (!active || document.hidden || !dirty.size) return
    onResume?.()
    for (const read of dirty) read()
    dirty.clear()
  }
  document.addEventListener('visibilitychange', flush)
  return {
    setActive(next: boolean) {
      active = next
      if (active) flush()
    },
    request(read: () => void) {
      if (!active || document.hidden) dirty.add(read)
      else read()
    },
    dispose() {
      document.removeEventListener('visibilitychange', flush)
      dirty.clear()
    },
  }
}
