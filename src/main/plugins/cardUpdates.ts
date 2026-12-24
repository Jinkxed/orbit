import { isDeepStrictEqual } from 'node:util'
import type { ChangeEvent } from '../../shared/types'

/** Compare only reprojected families. The display base is independent of checks for Open or Save. */
export function cardPatch<T extends { families: { root: string }[] }>(previous: T, next: T) {
  if (previous === next) return { changed: [] }
  const byRoot = new Map(previous.families.map(family => [family.root, family]))
  const changed = next.families.filter(family => {
    const before = byRoot.get(family.root)
    return family !== before && !isDeepStrictEqual(before, family)
  })
  const reordered = previous.families.length !== next.families.length ||
    next.families.some((family, index) => previous.families[index]?.root !== family.root)
  return { changed, ...(reordered && { order: next.families.map(family => family.root) }) }
}

// Heartbeats do not broadcast to renderers. Feed them through the same lazy
// reader and subscriber list as ordinary activity, without touching other views.
export function pluginCardEvents(markRows: (event: ChangeEvent) => void) {
  const listeners = new Set<() => void>()
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    changed(event: ChangeEvent) {
      // A dot room transition also emits board events. Ignore warnings alone.
      if (event.kind !== 'outside' && event.kind !== 'sessions') return
      // Heartbeats already reached this reader directly. Their later replay is
      // for renderer consumers that only hear the ordinary broadcast.
      markRows(event.kind === 'sessions' && event.heartbeatIds?.length
        ? { kind: 'sessions', runIds: event.runIds } : event)
      for (const listener of listeners) listener()
    },
  }
}

/** One outstanding, data-free wake per activation. Never read rows in a broadcast. */
export function cardUpdates(subscribe: (listener: () => void) => () => void, signal: AbortSignal) {
  let wake: (() => void) | undefined
  let dirty = false
  let scheduled = false
  function invalidate() {
    dirty = true
    if (!scheduled) wake?.()
  }
  const unsubscribe = subscribe(invalidate)
  signal.addEventListener('abort', () => {
    unsubscribe()
    wake?.()
  }, { once: true })
  return {
    invalidate,
    dirty: () => dirty,
    consumed() { dirty = false },
    async wait(until: number, fixed = false) {
      if (wake) throw new Error('conflict')
      if ((!fixed && dirty) || until <= Date.now() || signal.aborted) return
      scheduled = fixed
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => wake?.(), Math.max(1, until - Date.now()))
        wake = () => {
          clearTimeout(timer)
          scheduled = false
          wake = undefined
          resolve()
        }
      })
    },
  }
}
