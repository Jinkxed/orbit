import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import { arrangeBoard, boardCardKey, cardTitle, groupCardKey, type BoardCard } from '../../shared/board'
import { familyMembers, familyOf, type BoardColumn, type SessionFamily } from '../../shared/outside'
import type { BoardLayout, OutsideRow } from '../../shared/types'
import { useCovered } from '../state/covered'
import { cardSelector, type partitionCards } from './boardCards'
import styles from './Board.module.css'

// A completed, detached row can also mean the user removed a group member.
// Give the matching key change a brief chance to arrive without polling.
const REKEY_GRACE_MS = 2000
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)'

const canCelebrate = (covered: boolean) =>
  !covered && document.visibilityState !== 'hidden' && !window.matchMedia?.(REDUCED_MOTION).matches

export interface VictoryLap {
  key: string
  id: string
  target: string
  marked: ReadonlyMap<string, string | null>
  origin?: ReturnType<typeof captureCard>
  column?: BoardColumn
}

const slotKey = (element: Element | null) => element?.getAttribute('data-card-key') ?? element?.getAttribute('data-lap-key')

// The real card can move or unmount before Done is acknowledged. Keep only its
// appearance, without React handlers, a second live card key or focus targets.
export function captureCard(card: HTMLElement) {
  const copy = document.createElement('div')
  copy.className = card.className
  copy.style.cssText = card.style.cssText
  for (const child of card.childNodes) copy.append(child.cloneNode(true))
  copy.setAttribute('inert', '')
  copy.querySelectorAll('[id]').forEach((element) => element.removeAttribute('id'))
  copy.querySelectorAll('[data-victory-lap], iframe, webview').forEach((element) => element.remove())
  const fragment = document.createDocumentFragment()
  fragment.append(copy)
  return {
    bounds: card.getBoundingClientRect(),
    fragment,
    column: card.parentElement?.dataset.boardColumn,
    previousKey: slotKey(card.previousElementSibling),
    nextKey: slotKey(card.nextElementSibling),
  }
}

type Completion = VictoryLap & { detachedAt?: number }

export function savedLap(top: OutsideRow, layout: BoardLayout, rows: readonly OutsideRow[]): VictoryLap {
  const marked = new Map<string, string | null>()
  for (const row of rows) {
    marked.set(row.cardKey, row.markedDoneAt)
    marked.set(row.id, row.markedDoneAt)
  }
  return { key: top.cardKey, id: top.id, target: boardCardKey(layout, top.cardKey), marked }
}

function completedFamily(card: BoardCard | undefined, { id, key }: VictoryLap) {
  const matches = (f: SessionFamily) => f.row.cardKey === key || f.row.id === id
  if (card?.kind === 'session') return matches(card.family) ? card.family : undefined
  return card?.members.find(matches)
}

const cardElement = (page: HTMLElement, key: string) =>
  page.querySelector<HTMLElement>(cardSelector({ cardKey: key }))

// A restored session can have no source card. A resize can also put the old card
// outside Home. In either case use the first slot in the session's former column.
function columnBounds(page: HTMLElement, viewport: DOMRect | undefined, column?: BoardColumn, height = 64) {
  const slot = page.querySelector(`[data-board-column="${column}"]`)?.getBoundingClientRect()
  const width = Math.min(slot?.width ?? 320, viewport?.width ?? 320)
  const left = slot?.left ?? 0
  const top = slot?.top ?? 0
  return new DOMRect(
    viewport ? Math.max(viewport.left, Math.min(left, viewport.right - width)) : left,
    viewport ? Math.max(viewport.top, Math.min(top, viewport.bottom - height)) : top,
    width, height,
  )
}

function createLap(tag: 'span' | 'li') {
  const lap = document.createElement(tag)
  lap.className = styles.victoryLap
  lap.dataset.victoryLap = ''
  lap.setAttribute('aria-hidden', 'true')
  for (let i = 0; i < 13; i++) {
    const particle = document.createElement('i')
    particle.style.setProperty('--particle', String(i))
    lap.append(particle)
  }
  return lap
}

// Home can reflow while a thread is open. Use neighbors in the original
// column instead of comparing screen coordinates.
function sourceSlot(
  page: HTMLElement,
  { previousKey, nextKey, column }: ReturnType<typeof captureCard>,
  origins: ReadonlyMap<string, VictoryLap['origin']>,
) {
  if (!column) return
  const list = page.querySelector(`[data-board-column="${column}"]`)
  if (!list?.firstElementChild) return
  const find = (key: string) => list.querySelector(`${cardSelector({ cardKey: key })}, [data-lap-key="${CSS.escape(key)}"]`)
  // A shared refresh can remove adjacent cards before their slots exist.
  // Follow just those pending saves to the next surviving card or slot.
  for (let left = origins.size; nextKey && left >= 0; left--) {
    const next = find(nextKey)
    if (next) return { list, before: next }
    const neighbor: VictoryLap['origin'] = origins.get(nextKey)
    if (neighbor?.column !== column) break
    nextKey = neighbor.nextKey
  }
  const previous = previousKey && find(previousKey)
  if (previous) return { list, before: previous.nextElementSibling }
  if (!previousKey) return { list, before: list.firstElementChild }
}

function playLap(
  page: HTMLElement,
  target: string,
  title: string,
  { origin, column, target: sourceKey }: VictoryLap,
  origins: ReadonlyMap<string, VictoryLap['origin']>,
) {
  const destination = cardElement(page, target)
  const viewport = page.parentElement?.getBoundingClientRect()
  // Home scrolls vertically, but the grid inside its padding scrolls horizontally.
  const board = page.querySelector(`.${styles.board}`)?.getBoundingClientRect()
  const source = origin?.bounds
  const visible = source && (!viewport?.width || !board || (source.bottom > viewport.top && source.top < viewport.bottom &&
    source.right > board.left && source.left < board.right))
  // Without a visible source (e.g. opened via search), reveal the finished card.
  if (!visible) destination?.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
  // Pinned cards can stay in place. Only reserve a slot for a card that left.
  const slot = visible && origin && destination?.parentElement?.dataset.boardColumn !== origin.column
    ? sourceSlot(page, origin, origins) : null
  // When nothing followed the card, a visible destination can still host the effect.
  const bounds = slot && origin?.nextKey ? null : destination?.getBoundingClientRect()
  if (destination && bounds && viewport && board &&
      bounds.bottom >= viewport.top && bounds.top <= viewport.bottom &&
      bounds.right >= board.left && bounds.left <= board.right) {
    const lap = createLap('span')
    destination.append(lap)
    return lap
  }

  const lap = createLap(slot ? 'li' : 'span')
  lap.classList.add(styles.departed)
  lap.dataset.title = title
  if (origin) {
    origin.fragment.querySelectorAll('[data-done-check]').forEach((check) => {
      check.setAttribute('aria-pressed', 'true')
      check.classList.add(styles.marked)
    })
    lap.append(origin.fragment)
  } else {
    // Restored threads and filtered-out cards have no Home snapshot.
    const label = document.createElement('span')
    label.className = styles.card
    label.textContent = title
    lap.append(label)
  }
  const { left, top, width, height, right, bottom } = visible ? source : columnBounds(page, viewport, column, source?.height)
  lap.style.height = `${height}px`
  if (slot) {
    lap.dataset.lapKey = sourceKey
    slot.list.insertBefore(lap, slot.before)
  } else {
    if (viewport) {
      const edges = [viewport.top - top, right - viewport.right, bottom - viewport.bottom, viewport.left - left]
      lap.style.clipPath = `inset(${edges.map((n) => n + 'px').join(' ')})`
    }
    Object.assign(lap.style, { left: `${left}px`, top: `${top}px`, width: `${width}px` })
    page.append(lap)
  }
  return lap
}

// Keep a finished slot empty while another lap in the same list is still
// moving. Collapsing the first slot early would pull the second lap upward.
function removeLap(active: Map<string, HTMLElement>, key: string, finished = false) {
  const lap = active.get(key)
  if (!lap) return
  const list = lap.tagName === 'LI' ? lap.parentElement : null
  if (finished && list && lap.hasAttribute('data-victory-lap')) {
    lap.replaceChildren()
    lap.removeAttribute('data-victory-lap')
  } else {
    lap.remove()
    active.delete(key)
  }
  if (!list) return
  const slots = [...active.values()].filter((element) => element.parentElement === list)
  if (slots.some((slot) => slot.hasAttribute('data-victory-lap'))) return
  for (const slot of slots) slot.classList.add(styles.closing)
}

/** Play on the rendered destination card, after both the write and its board refresh. */
export function useVictoryLap(
  page: RefObject<HTMLDivElement>,
  families: SessionFamily[],
  cards: ReturnType<typeof partitionCards>,
  layout: BoardLayout,
  arrival?: VictoryLap,
  arriving?: SessionFamily[],
) {
  const covered = useCovered()
  const generation = useRef(0)
  const pending = useRef(new Map<string, Completion>())
  const active = useRef(new Map<string, HTMLElement>())
  const flush = useRef<() => void>(() => {})

  useLayoutEffect(() => {
    const motion = window.matchMedia?.(REDUCED_MOTION)
    const clear = () => {
      generation.current++
      pending.current.clear()
      for (const lap of active.current.values()) lap.remove()
      active.current.clear()
    }
    const onVisibility = () => { if (document.visibilityState === 'hidden') clear() }
    const onMotion = () => { if (motion?.matches) clear() }
    document.addEventListener('visibilitychange', onVisibility)
    motion?.addEventListener('change', onMotion)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      motion?.removeEventListener('change', onMotion)
      clear()
    }
  }, [covered])

  // Navigation replaces this intent on every visit. Enqueue it once without a
  // shell update. Uncovering Home must not replay a previously received lap.
  useLayoutEffect(() => {
    if (arrival && canCelebrate(covered)) pending.current.set(arrival.key, { ...arrival })
  }, [arrival]) // eslint-disable-line react-hooks/exhaustive-deps

  // The write acknowledgement and the refreshed board can arrive in either order.
  // Try both without forcing a board render just to start a CSS animation.
  const playReady = useCallback(() => {
    if (!page.current || !pending.current.size) return
    // A group's displayed key differs from the member whose save is pending.
    const origins = new Map<string, VictoryLap['origin']>()
    if (pending.current.size > 1) {
      for (const { target, origin } of pending.current.values()) origins.set(target, origin)
    }
    for (const [key, completion] of pending.current) {
      const { id, target: original, marked, detachedAt } = completion
      if (detachedAt !== undefined && performance.now() - detachedAt > REKEY_GRACE_MS) {
        pending.current.delete(key)
        continue
      }
      let card = cards.byId.get(id) ?? cards.byKey.get(boardCardKey(layout, key))
      // Prefer the group as Home displays it when the completed member is visible.
      if (arriving?.length && !completedFamily(card, completion)) {
        card = arrangeBoard(arriving, layout).find((c) => completedFamily(c, completion))
      }
      const family = completedFamily(card, completion)
      const group = card?.kind === 'group' ? card.members : undefined
      const split = original !== key && card?.key !== original
      if (!card || !family || (split && !layout.groups.some((g) => groupCardKey(g.id) === original))) {
        pending.current.delete(key)
        continue
      }
      const members = familyMembers(family)
      // Wait for the saved stamps, however late the board read arrives. A new stamp
      // that was already overtaken by fresh activity settles without celebrating.
      if (members.some(({ row, placement }) => !placement.done &&
        (marked.get(row.cardKey) === row.markedDoneAt || marked.get(row.id) === row.markedDoneAt))) continue
      const complete = members.every((m) => m.placement.done)
      if (split && complete) {
        // The row and layout refresh independently. If the layout arrived
        // first, only a replacement key can reunite this family with its group.
        if (family.row.cardKey === key) {
          completion.detachedAt ??= performance.now()
          continue
        }
        if (boardCardKey(layout, key) === original) continue
      }
      pending.current.delete(key)
      if (detachedAt !== undefined && family.row.cardKey === key) continue
      if (split || !complete || !card.done) continue
      const target = card.key
      if (group?.some((f) => f.children.some((child) => !child.placement.done))) continue
      removeLap(active.current, target)
      const lap = playLap(page.current, target, cardTitle(card), completion, origins)
      lap.addEventListener('animationend', (event) => {
        if (event.target === lap && active.current.get(target) === lap) removeLap(active.current, target, true)
      })
      active.current.set(target, lap)
    }
  }, [page, cards, layout, arriving])

  useLayoutEffect(() => {
    for (const [key, lap] of active.current) {
      if (!lap.isConnected) active.current.delete(key)
      // On undo, release the space in the same paint that brings the live card back.
      else if (lap.tagName === 'LI' && cards.byKey.get(key)?.done === false) removeLap(active.current, key)
    }
  })

  // Drag and other UI-only commits cannot settle a pending save.
  useLayoutEffect(() => {
    flush.current = playReady
    playReady()
  }, [playReady, arrival])

  return (row: OutsideRow, done: boolean) => {
    const family = familyOf(families, row.id)
    if (!family || !page.current || !canCelebrate(covered)) return
    const key = family.row.cardKey
    const target = boardCardKey(layout, key)
    if (!done) {
      pending.current.delete(key)
      if (active.current.get(target)?.tagName !== 'LI') removeLap(active.current, target)
    }
    // Even a checked parent can still offer Mark all done for its children.
    const source = cardElement(page.current, target)
    if (!source || !cards.byKey.has(target)) return
    const origin = captureCard(source)
    const visit = generation.current
    return (rows: readonly OutsideRow[]) => {
      if (visit !== generation.current || !canCelebrate(covered)) return
      pending.current.set(key, { ...savedLap(family.row, layout, rows), origin })
      flush.current()
    }
  }
}
