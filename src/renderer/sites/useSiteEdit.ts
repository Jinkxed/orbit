import { useCallback, useSyncExternalStore } from 'react'
import { errorMessage } from '../../shared/errors'

/** A title save belongs to the site, even if its pinned row disappears during the request.
 * Only rows showing that site subscribe to its pending state and any failure. */
export function createSiteEdits(onHiddenError?: (message: string) => void) {
  const states = new Map<string, 'saving' | { error: string }>()
  const listeners = new Map<string, Set<() => void>>()
  const notify = (key: string) => listeners.get(key)?.forEach(listener => listener())
  return {
    read: (key: string) => states.get(key),
    subscribe(key: string, listener: () => void) {
      const set = listeners.get(key) ?? new Set()
      set.add(listener)
      listeners.set(key, set)
      return () => {
        set.delete(listener)
        if (!set.size) listeners.delete(key)
      }
    },
    async run(key: string, title: string, work: () => Promise<unknown>) {
      if (states.get(key) === 'saving') return
      states.set(key, 'saving')
      notify(key)
      try {
        await work()
        states.delete(key)
      } catch (error) {
        const message = errorMessage(error)
        if (listeners.has(key) || !onHiddenError) states.set(key, { error: message })
        else {
          states.delete(key)
          onHiddenError(`${title} — ${message}`)
        }
      }
      notify(key)
    },
  }
}

export type SiteEdits = ReturnType<typeof createSiteEdits>

export function useSiteEdit(edits: SiteEdits, key: string, title: string) {
  const subscribe = useCallback((listener: () => void) => edits.subscribe(key, listener), [edits, key])
  const state = useSyncExternalStore(subscribe, () => edits.read(key))
  return {
    busy: state === 'saving',
    error: typeof state === 'object' ? state.error : null,
    run: (work: () => Promise<unknown>) => edits.run(key, title, work),
  }
}
