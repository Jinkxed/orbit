import { indexMember, patchOrder } from '../../shared/ordered'
import { compareBoardRows } from '../../shared/board'
import type { OutsideRow } from '../../shared/types'
import { sameData } from '../state/shareRows'

export type RowChange = { before?: OutsideRow; after?: OutsideRow }

function rowSource() {
  const byId = new Map<string, OutsideRow>()
  let ordered: OutsideRow[] = []
  let sorted = true
  return {
    get rows() { return ordered },
    row: (id: string) => byId.get(id),
    update(rows: OutsideRow[], ids?: ReadonlySet<string>) {
      const incoming = new Map(rows.map(row => [row.id, row]))
      const changes: RowChange[] = []
      const removed = new Set<OutsideRow>()
      const added: OutsideRow[] = []
      for (const id of ids ? new Set([...ids, ...incoming.keys()]) : new Set([...byId.keys(), ...incoming.keys()])) {
        const before = byId.get(id)
        const after = incoming.get(id)
        if (sameData(before, after)) continue
        changes.push({ before, after })
        if (before) removed.add(before)
        if (after) {
          added.push(after)
          byId.set(id, after)
        } else byId.delete(id)
      }
      if (!ids) {
        const snapshot = rows.map(({ id }) => byId.get(id)!)
        if (snapshot.length !== ordered.length || snapshot.some((row, i) => row !== ordered[i])) {
          ordered = snapshot
          sorted = ordered.every((row, i) => i === 0 || compareBoardRows(ordered[i - 1]!, row) <= 0)
        }
      } else if (changes.length) {
        const previous = sorted ? ordered : ordered.slice().sort(compareBoardRows)
        ordered = patchOrder(previous, removed, added, compareBoardRows)
        sorted = true
      }
      return changes
    },
  }
}

/** Normalize the two bridge lists once. When a card changes hands, only children of its old and new rows need remapping. */
export function boardRowIndex() {
  const sources = { outside: rowSource(), run: rowSource() }
  const candidates = new Map<string, Set<OutsideRow>>()
  const children = new Map<string, Set<OutsideRow>>()
  const normalizedChildren = new Map<string, Set<OutsideRow>>()
  const movedTo = new Map<string, string>()
  const winners = new Map<string, OutsideRow>()
  const byCard = new Map<string, OutsideRow>()
  const byId = new Map<string, OutsideRow>()
  const byRun = new Map<string, OutsideRow>()
  let ordered: OutsideRow[] = []
  const track = (row: OutsideRow, add: boolean) => {
    indexMember(candidates, row.cardKey, row, add)
    if (row.parentId) indexMember(children, row.parentId, row, add)
  }

  return {
    byCard: byCard as ReadonlyMap<string, OutsideRow>,
    byId: byId as ReadonlyMap<string, OutsideRow>,
    byRun: byRun as ReadonlyMap<string, OutsideRow>,
    childrenOf: (id: string) => normalizedChildren.get(id),
    get rows() { return ordered },
    source: (kind: OutsideRow['kind']) => sources[kind].rows,
    sourceOutside: sources.outside.row,
    sourceRun: sources.run.row,
    update(kind: OutsideRow['kind'], rows: OutsideRow[], ids?: ReadonlySet<string>): RowChange[] {
      const raw = sources[kind].update(rows, ids)
      const changedKeys = new Set<string>()
      const aliases = new Map<string, string | undefined>()
      for (const { before, after } of raw) {
        if (before) {
          changedKeys.add(before.cardKey)
          track(before, false)
          aliases.set(before.id, undefined)
        }
        if (after) {
          changedKeys.add(after.cardKey)
          track(after, true)
        }
      }
      for (const key of changedKeys) {
        const bucket = candidates.get(key)
        if (!bucket) {
          winners.delete(key)
          continue
        }
        // Prefer a run, then the first row in that source's board order.
        const winner = [...bucket].reduce((best, row) => {
          if (row.kind !== best.kind) return row.kind === 'run' ? row : best
          return compareBoardRows(row, best) < 0 ? row : best
        })
        winners.set(key, winner)
        for (const row of bucket) {
          aliases.set(row.id, row === winner || row.id === winner.id ? undefined : winner.id)
        }
      }
      for (const [id, next] of aliases) {
        if (movedTo.get(id) === next) continue
        if (next === undefined) movedTo.delete(id)
        else movedTo.set(id, next)
        for (const child of children.get(id) ?? []) changedKeys.add(child.cardKey)
      }

      const changes: RowChange[] = []
      const removed = new Set<OutsideRow>()
      const added: OutsideRow[] = []
      for (const key of changedKeys) {
        const before = byCard.get(key)
        const raw = winners.get(key)
        const parentId = raw?.parentId && movedTo.get(raw.parentId)
        const after = parentId && raw ? { ...raw, parentId } : raw
        if (sameData(before, after)) continue
        changes.push({ before, after })
        if (before) {
          removed.add(before)
          if (before.parentId) indexMember(normalizedChildren, before.parentId, before, false)
          byId.delete(before.id)
          if (before.kind === 'run') byRun.delete(before.id)
        }
        if (after) {
          byCard.set(key, after)
          added.push(after)
        } else byCard.delete(key)
      }
      // A changed card key can remove and reinsert the same row id in this batch.
      for (const row of added) {
        if (row.parentId) indexMember(normalizedChildren, row.parentId, row, true)
        byId.set(row.id, row)
        if (row.kind === 'run') byRun.set(row.id, row)
      }
      ordered = patchOrder(ordered, removed, added, compareBoardRows)
      return changes
    },
  }
}
