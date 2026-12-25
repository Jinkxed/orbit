import { isDeepStrictEqual } from 'node:util'
import { boardReader } from '../rowChanges'
import { MAX_CARD_ORDER_EDITS, type CardOrderEdit } from '../../shared/plugins/cardOrder'
import type { ChangeEvent, OutsideRow } from '../../shared/types'

export type CardEvent = Extract<ChangeEvent, { kind: 'outside' | 'sessions' }>
export type CardRowIds = { runs: Set<string>; outside: Set<string> }
export const cardRowIds = (): CardRowIds => ({ runs: new Set(), outside: new Set() })
const MAX_DIRTY_ROWS = 64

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

/** Compact simple membership changes from a reconciliation with an otherwise stable order. */
export function reconciledOrder(previous: string[], next: string[], baseRevision: number): CardOrderEdit | undefined {
  const before = new Set(previous)
  const after = new Set(next)
  const remove = previous.filter(root => !after.has(root))
  const place: CardOrderEdit['place'] = []
  for (let i = next.length - 1; i >= 0; i--) {
    const root = next[i]!
    if (!before.has(root)) place.push({ root, before: next[i + 1] ?? null })
    if (remove.length + place.length > MAX_CARD_ORDER_EDITS) return
  }
  const survivors = previous.filter(root => after.has(root))
  let index = 0
  for (const root of next) if (before.has(root) && survivors[index++] !== root) return
  return { baseRevision, remove, place }
}

// Heartbeats do not broadcast to renderers. Feed them through the same lazy
// reader and subscriber list as ordinary activity, without touching other views.
export function pluginCardEvents(markRows: (event: ChangeEvent) => void) {
  const listeners = new Set<(event: CardEvent) => void>()
  return {
    subscribe(listener: (event: CardEvent) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    changed(event: ChangeEvent) {
      // A dot room transition also emits board events. Ignore warnings alone.
      if (event.kind !== 'outside' && event.kind !== 'sessions') return
      // Heartbeats already reached this reader directly. Their later replay is
      // for renderer consumers that only hear the ordinary broadcast.
      const rows: CardEvent = event.kind === 'sessions' && event.heartbeatIds?.length
        ? { kind: 'sessions', runIds: event.runIds } : event
      markRows(rows)
      for (const listener of listeners) listener(rows)
    },
  }
}

/** One outstanding, data-free wake per activation. Never read rows in a broadcast. */
export function cardUpdates(subscribe: (listener: (event?: CardEvent) => void) => () => void, signal: AbortSignal) {
  let wake: (() => void) | undefined
  let dirty: CardRowIds | null | undefined
  let scheduled = false
  function invalidate(event?: CardEvent) {
    const ids = event?.kind === 'sessions' ? event.runIds : event?.outsideIds
    if (!ids || (event?.kind === 'outside' && event.sourcesChanged)) dirty = null
    else if (ids.length && dirty !== null) {
      dirty ??= cardRowIds()
      const set = event?.kind === 'sessions' ? dirty.runs : dirty.outside
      for (const id of ids) {
        set.add(id)
        if (dirty.runs.size + dirty.outside.size > MAX_DIRTY_ROWS) {
          dirty = null
          break
        }
      }
    }
    if (dirty !== undefined && !scheduled) wake?.()
  }
  const unsubscribe = subscribe(invalidate)
  signal.addEventListener('abort', () => {
    unsubscribe()
    wake?.()
  }, { once: true })
  return {
    pending: () => dirty,
    consumed() { dirty = undefined },
    async wait(until: number, fixed = false) {
      if (wake) throw new Error('conflict')
      if ((!fixed && dirty !== undefined) || until <= Date.now() || signal.aborted) return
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

/** Share row reads across activations. An event only invalidates cached rows. */
export function pluginCardRows(list: (only?: 'runs' | 'outside', ids?: string[]) => OutsideRow[]) {
  const reader = boardReader(list)
  return {
    read: reader.read,
    patch(ids: CardRowIds) {
      return reader.named('runs', ids.runs).concat(reader.named('outside', ids.outside))
    },
    changed(event: ChangeEvent) {
      if (event.kind !== 'sessions' && event.kind !== 'outside') return
      if (event.kind === 'outside' && event.sourcesChanged) reader.invalidate()
      else reader.changed(event)
    },
  }
}

/** A covered guest may already have made a request. Sleep until layout shows it or its grant ends. */
export function cardViewVisibility() {
  let shown = false
  const waiters = new Set<() => void>()
  return {
    set(visible: boolean) {
      shown = visible
      if (shown) for (const wake of waiters) wake()
    },
    wait(signal: AbortSignal) {
      if (signal.aborted) throw new Error('denied')
      if (shown) return
      return new Promise<void>((resolve, reject) => {
        const finish = () => {
          waiters.delete(wake)
          signal.removeEventListener('abort', abort)
        }
        const wake = () => { finish(); resolve() }
        const abort = () => { finish(); reject(new Error('denied')) }
        waiters.add(wake)
        signal.addEventListener('abort', abort, { once: true })
      })
    },
  }
}
