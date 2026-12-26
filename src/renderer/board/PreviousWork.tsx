import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type HTMLAttributes } from 'react'
import type { BoardCard } from '../../shared/board'
import { useDocumentVisible } from '../state/attended'
import { useCovered } from '../state/covered'
import { cardSelector } from './boardCards'
import { PAGE, PreviousPages } from './previousPages'
import { Disclosures, PreviousDisclosures } from './sideVisits'

const BUFFER = 320

/** Held by Home across thread visits, including a return via the Home tab. */
export class PreviousPosition {
  disclosures = new PreviousDisclosures()
  otherScroll = 0
  previous?: { filter: string; anchor?: { key: string; offset: number }; scroll: number; heights: PreviousPages }
}

interface Props {
  cards: BoardCard[]
  listProps: HTMLAttributes<HTMLUListElement>
  visit: PreviousPosition
  filter: string
  releaseCompletion(): void
  completion?: BoardCard
  target?: BoardCard
  children(card: BoardCard): ReactNode
}

/** Home scrolls as a single surface. Keep cards directly in the list for grouping and
 * Done animations. Only page boundaries change React state while scrolling. */
export function PreviousWork({ cards, listProps, visit, filter, target, completion, releaseCompletion, children }: Props) {
  const listRef = useRef<HTMLUListElement>(null)
  const visible = useDocumentVisible()
  const covered = useCovered()
  const active = visible && !covered
  const count = cards.length
  const pages = Math.ceil(count / PAGE)
  const [saved] = useState(() => visit.previous?.filter === filter ? visit.previous : undefined)
  const [range, setRange] = useState(() => {
    const index = saved?.anchor ? cards.findIndex(c => c.key === saved.anchor!.key) : -1
    const page = index >= 0 ? Math.floor(index / PAGE) : 0
    return { first: page, last: page }
  })
  const [heights] = useState(() => saved?.heights ?? new PreviousPages())
  const first = Math.max(0, Math.min(range.first, pages - 1))
  const last = Math.min(range.last, pages - 1)
  // A distant jump must already be mounted when the board's focus effect runs.
  const reveal = target ?? completion
  const jump = useMemo(() => reveal ? Math.floor(cards.indexOf(reveal) / PAGE) : -1, [cards, reveal])
  const [held, setHeld] = useState<{ index: number; key: string }[]>([])
  const retained = held.map(({ index, key }) =>
    cards[index]?.key === key ? index : cards.findIndex(c => c.key === key))
  const mounted = useMemo(() => {
    const set = new Set<number>()
    for (const index of retained) {
      if (index < 0) continue
      // Tab and Shift-Tab must be able to reach the adjacent control, even
      // when focus stayed behind after a scrollbar jump.
      set.add(Math.floor(index / PAGE))
      if (index > 0) set.add(Math.floor((index - 1) / PAGE))
      if (index + 1 < count) set.add(Math.floor((index + 1) / PAGE))
    }
    if (jump >= 0) set.add(jump)
    for (let p = first; p <= last; p++) set.add(p)
    return [...set].sort((a, b) => a - b)
  }, [first, last, jump, retained[0], retained[1], count])

  useLayoutEffect(() => {
    const list = listRef.current
    const root = list?.closest('[data-home-board]')?.parentElement
    if (!list || !root) return
    if (saved) {
      const anchor = saved.anchor
      const rect = anchor && list.querySelector(cardSelector({ cardKey: anchor.key }))?.getBoundingClientRect()
      if (anchor && rect) {
        const offset = anchor.offset <= -rect.height ? 0 : anchor.offset
        root.scrollTop += rect.top - root.getBoundingClientRect().top - offset
      } else root.scrollTop = saved.scroll
    }
    return () => {
      visit.previous = undefined
      if (!root.scrollTop) return
      visit.previous = { filter, scroll: root.scrollTop, heights }
      const top = root.getBoundingClientRect().top
      for (const row of list.querySelectorAll<HTMLElement>(':scope > [data-card-key]')) {
        const rect = row.getBoundingClientRect()
        if (rect.bottom <= top) continue
        if (rect.top < top + root.clientHeight) visit.previous.anchor = { key: row.dataset.cardKey!, offset: rect.top - top }
        break
      }
    }
  }, [visit, filter, saved, heights])

  const targetKey = target?.key
  useLayoutEffect(() => {
    const list = listRef.current
    if (list && targetKey && pages > 1) {
      list.querySelector(cardSelector({ cardKey: targetKey }))?.scrollIntoView?.({ block: 'center', behavior: 'instant' })
    }
  }, [targetKey, listRef, pages > 1])

  // Reconnect only when the actual DOM rows change. A new board snapshot
  // alone need not observe or measure the same cards again.
  const rowKeys = useMemo(() => JSON.stringify(mounted.flatMap(p =>
    cards.slice(p * PAGE, (p + 1) * PAGE).map(c => c.key))), [cards, mounted])
  const completionKey = completion?.key
  const dragging = useRef<Element | null>(null)
  useLayoutEffect(() => {
    const list = listRef.current
    const root = list?.closest('[data-home-board]')?.parentElement
    if (!list || !root || !active || !count) return
    const rows = Array.from(list.querySelectorAll<HTMLElement>(':scope > [data-card-key]'))
    const gap = pages > 1 ? parseFloat(getComputedStyle(list).rowGap) || 0 : 0
    // Retain the native drag source and keyboard focus even across a scrollbar jump.
    const update = (event?: Event) => {
      if (event && completionKey) releaseCompletion()
      if (!root.clientHeight || pages <= 1) return
      const y = root.getBoundingClientRect().top - list.getBoundingClientRect().top
      const start = heights.pageAt(y - BUFFER, count)
      const end = heights.pageAt(y + root.clientHeight + BUFFER, count)
      if (first !== start || last !== end) setRange({ first: start, last: end })
    }
    const retain = () => {
      const keep = [document.activeElement, dragging.current].flatMap(el => {
        if (!el || !list.contains(el)) return []
        const i = rows.findIndex(row => row.contains(el))
        if (i < 0) return []
        const index = mounted[Math.floor(i / PAGE)]! * PAGE + i % PAGE
        return [{ index, key: rows[i]!.dataset.cardKey! }]
      })
      if (keep.length !== held.length || keep.some((p, i) => held[i]?.key !== p.key || held[i]?.index !== p.index)) setHeld(keep)
    }
    const measure = () => {
      for (const [i, page] of mounted.entries()) {
        const head = rows[i * PAGE], tail = rows[Math.min(rows.length, (i + 1) * PAGE) - 1]
        if (!head || !tail) continue
        const size = tail.getBoundingClientRect().bottom - head.getBoundingClientRect().top + gap
        if (size > gap) heights.measure(page, count, size)
      }
      update()
    }
    const startDrag = (event: DragEvent) => { dragging.current = event.target as Element; retain() }
    const endDrag = () => { dragging.current = null; retain() }
    const observer = pages > 1 ? new ResizeObserver(measure) : undefined
    if (observer) {
      observer.observe(root)
      for (const row of rows) observer.observe(row)
      root.addEventListener('scroll', update)
      measure()
    }
    list.addEventListener('focusin', retain)
    list.addEventListener('focusout', retain)
    list.addEventListener('dragstart', startDrag, true)
    window.addEventListener('dragend', endDrag)
    retain()
    return () => {
      observer?.disconnect()
      root.removeEventListener('scroll', update)
      list.removeEventListener('focusin', retain)
      list.removeEventListener('focusout', retain)
      list.removeEventListener('dragstart', startDrag, true)
      window.removeEventListener('dragend', endDrag)
    }
  }, [rowKeys, active, count, mounted, held, heights, first, last, pages, completionKey, releaseCompletion])

  const result: ReactNode[] = []
  let from = 0
  function space(to: number) {
    if (to <= from) return
    // The flex list supplies the final gap itself.
    result.push(<li key={'space-' + from} role="presentation" aria-hidden="true"
      style={{ height: 'calc(' + (heights.offset(to, count) - heights.offset(from, count)) + 'px - var(--padding-sm))' }} />)
  }
  for (const page of mounted) {
    space(page)
    result.push(...cards.slice(page * PAGE, (page + 1) * PAGE).map(children))
    from = page + 1
  }
  space(pages)
  return (
    <Disclosures.Provider value={visit.disclosures}>
      <ul {...listProps} ref={listRef} data-board-column="previous">{result}</ul>
    </Disclosures.Provider>
  )
}
