import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { ThreadItem } from '../../shared/thread'
import type { Visit } from '../state/history'
import { PAGE_SIZE } from './historyPages'

const SHORT_HISTORY = 480
const TOP_SLACK = 240

/** Mount a suffix of the history and extend it toward the beginning. Already mounted rows stay in the DOM. */
export function useThreadHistory(
  items: ThreadItem[] | undefined,
  visit: Visit | undefined,
  scrollRef: RefObject<HTMLElement>,
) {
  const [start, setStart] = useState<Visit['threadStart'] | null>()
  const committed = useRef<{ items: ThreadItem[]; from: number }>()
  const historyRef = useRef<Visit['threadStart']>()
  const controlsRef = useRef<HTMLDivElement>(null)
  const from = items ? historyStart(items, start, committed.current, visit) : 0
  if (items && (start === undefined || from !== (start?.index ?? 0) || (start && start.id !== items[from]?.id))) {
    setStart(from ? { id: items[from]!.id, index: from } : null)
  }
  useLayoutEffect(() => {
    if (!items) return
    committed.current = { items, from }
    historyRef.current = start ?? undefined
  }, [items, start, from])

  const showAll = useCallback(() => setStart(null), [])
  const reveal = useCallback((target?: number) => {
    const current = committed.current
    if (!current?.from || (target !== undefined && target >= current.from)) return
    const index = (target ?? current.from) - PAGE_SIZE
    setStart(index > 0 ? { id: current.items[index]!.id, index } : null)
  }, [])
  const loadEarlier = useCallback(() => reveal(), [reveal])

  // Resize keeps filling an underfilled viewport even if the observer never leaves the top.
  const fillViewport = useCallback(() => {
    const root = scrollRef.current
    if (committed.current?.from && root && root.clientHeight > 0 && root.scrollHeight <= root.clientHeight &&
        !controlsRef.current?.contains(document.activeElement)) loadEarlier()
  }, [scrollRef, loadEarlier])

  const partial = from > 0
  useEffect(() => {
    const root = scrollRef.current
    const controls = controlsRef.current
    if (!root || !controls || !partial || typeof IntersectionObserver === 'undefined') return
    let active = true
    // Restoring a saved position beside the controls is not a new scroll to the top.
    let nearTop = visit?.scroll !== undefined
    const observer = new IntersectionObserver(([entry]) => {
      if (!active || !entry) return
      const entered = entry.isIntersecting && !nearTop
      nearTop = entry.isIntersecting
      if (entered && root.clientHeight > 0 && root.scrollHeight > root.clientHeight &&
          !controls.contains(document.activeElement)) loadEarlier()
    }, { root, rootMargin: `${TOP_SLACK}px 0px 0px` })
    // Keep the same observer through prepends. At the very top, the controls can stay in view
    // even after a page is added. Load again when the reader returns here or explicitly asks.
    observer.observe(controls)
    return () => {
      active = false
      observer.disconnect()
    }
  }, [scrollRef, partial, loadEarlier, visit])

  return { from, historyRef, controlsRef, showAll, loadEarlier, reveal, fillViewport }
}

function historyStart(
  items: ThreadItem[],
  start: Visit['threadStart'] | null,
  previous: { items: ThreadItem[]; from: number } | undefined,
  visit: Visit | undefined,
): number {
  const saved = start === undefined && visit?.scroll !== undefined ? visit.threadStart ?? null : start
  if (saved === null) return 0
  if (saved) {
    if (items[saved.index]?.id === saved.id) return saved.index
    const index = items.findIndex((item) => item.id === saved.id)
    if (index >= 0) return index
    if (!previous) return saved.index < items.length ? saved.index : Math.max(0, items.length - PAGE_SIZE)
    // A live rewrite can remove the first visible row. Keep all surviving mounted rows.
    const visible = new Set(previous.items.slice(previous.from).map((item) => item.id))
    const survivor = items.findIndex((item) => visible.has(item.id))
    if (survivor >= 0) return survivor
  }
  return items.length <= SHORT_HISTORY ? 0 : items.length - PAGE_SIZE
}
