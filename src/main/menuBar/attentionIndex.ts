import { arrangeBoard, boardCardKey, boardFamilies, byBandThenNewest, compareBoardRows, type BoardCard } from '../../shared/board'
import { indexMember } from '../../shared/ordered'
import { nextPlacementChange } from '../../shared/outside'
import type { BoardLayout, OutsideRow } from '../../shared/types'
import type { BoardProjection } from '../boardProjection'

type Component = { rows: OutsideRow[]; cards: BoardCard[]; expires: number }
const candidate = (row: OutsideRow) => row.needsYou || row.managedReview

/** Only a waiting row can put a card in Needs you. Include all relatives,
 * aliases and group members of that row, even if their own placement is idle. */
export function attentionIndex(board: BoardProjection) {
  const relatives = new Map<string, Set<OutsideRow>>()
  const cards = new Map<string, Set<OutsideRow>>()
  const components = new Set<Component>()
  const owner = new Map<OutsideRow, Component>()
  let snapshot: OutsideRow[] | undefined
  let layout: BoardLayout
  let now = 0
  let expires = Infinity
  let ordered: BoardCard[] = []

  function index(row: OutsideRow, add: boolean) {
    indexMember(relatives, row.id, row, add)
    if (row.parentId) indexMember(relatives, row.parentId, row, add)
    indexMember(cards, boardCardKey(layout, row.cardKey), row, add)
  }
  function forget(component: Component) {
    components.delete(component)
    for (const row of component.rows) owner.delete(row)
  }
  function connected(seed: OutsideRow, visited: Set<OutsideRow>) {
    const rows = new Set([seed])
    const keys = new Set<string>()
    for (const row of rows) {
      visited.add(row)
      for (const id of [row.id, row.parentId]) {
        if (!id || keys.has(id)) continue
        keys.add(id)
        for (const item of relatives.get(id) ?? []) rows.add(item)
      }
      const key = boardCardKey(layout, row.cardKey)
      if (keys.has('card:' + key)) continue
      keys.add('card:' + key)
      for (const item of cards.get(key) ?? []) rows.add(item)
    }
    return [...rows]
  }

  return (tick: boolean, at: number) => {
    const seeds = new Set<OutsideRow>()
    let changed = false
    if (!tick) {
      const next = board.readChanges(snapshot)
      const nextLayout = board.layout()
      snapshot = next.snapshot
      if (!next.delta || layout !== nextLayout) {
        layout = nextLayout
        relatives.clear()
        cards.clear()
        owner.clear()
        components.clear()
        for (const row of snapshot) {
          index(row, true)
          if (candidate(row)) seeds.add(row)
        }
        changed = true
      } else {
        // A removed parent can split one cached family into several.
        const { removed, added } = next.delta
        for (const row of removed) {
          const before = owner.get(row)
          if (before) {
            forget(before)
            changed = true
            for (const other of before.rows) if (!removed.has(other) && candidate(other)) seeds.add(other)
          }
          index(row, false)
        }
        for (const row of added) {
          index(row, true)
          seeds.add(row)
        }
      }
    }
    if (!snapshot) throw new Error('No menu snapshot yet')
    if (at < now || at >= expires) {
      for (const component of components) {
        if (at < now || at >= component.expires) seeds.add(component.rows[0]!)
      }
    }
    now = at
    const visited = new Set<OutsideRow>()
    for (const seed of seeds) {
      if (visited.has(seed)) continue
      const rows = connected(seed, visited)
      if (!rows.some(candidate)) continue
      let deadline = Infinity
      for (const row of rows) {
        const previous = owner.get(row)
        if (previous) forget(previous)
        deadline = Math.min(deadline, nextPlacementChange(row, at))
      }
      const families = boardFamilies(rows.sort(compareBoardRows), layout, at)
      const waiting = arrangeBoard(families, layout).filter(card => card.column === 'needs_you')
      const component = { rows, cards: waiting, expires: deadline }
      components.add(component)
      for (const row of rows) owner.set(row, component)
      changed = true
    }
    if (changed) {
      expires = Infinity
      ordered = []
      for (const component of components) {
        expires = Math.min(expires, component.expires)
        ordered.push(...component.cards)
      }
      // Match arrangeBoard's stable ties across independent components.
      ordered.sort((a, b) => byBandThenNewest(a, b) || (a.kind === 'session'
        ? b.kind === 'session' ? compareBoardRows(a.family.row, b.family.row) : -1
        : b.kind === 'session' ? 1 : layout.groups.indexOf(a.group) - layout.groups.indexOf(b.group)))
    }
    return ordered
  }
}
