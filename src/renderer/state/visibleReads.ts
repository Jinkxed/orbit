/** One dirty bit per read, even when several different broadcasts invalidate the same list. */
export function visibleReads(onResume?: () => void) {
  const dirty = new Set<() => void>()
  const flush = () => {
    if (document.hidden || !dirty.size) return
    onResume?.()
    for (const read of dirty) read()
    dirty.clear()
  }
  document.addEventListener('visibilitychange', flush)
  return {
    request(read: () => void) {
      if (document.hidden) dirty.add(read)
      else read()
    },
    dispose() {
      document.removeEventListener('visibilitychange', flush)
      dirty.clear()
    },
  }
}
