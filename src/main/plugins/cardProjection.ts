import { isDeepStrictEqual } from 'node:util'
import { compareBoardRows, oneRowPerCard, sessionCardKey, type BoardRowOrder } from '../../shared/board'
import { activityAt, PREVIOUS_MS, RECENT_MS, sessionPlacement } from '../../shared/outside'
import { backgroundSnapshot, OUTSIDE_STALE_AFTER_MS } from '../../shared/status'
import type { OutsideRow } from '../../shared/types'
import type { CardRowIds } from './cardUpdates'
import { projectCards, publicRef, type Identity } from './cards'

type Result = ReturnType<typeof projectCards>
type Family = Result['snapshot']['families'][number]
type Runs = Parameters<typeof projectCards>[4]
type Entry = { family: Family; row: OutsideRow; index: number }
const orderOf = ({ family: { root }, row: { id, kind, lastActivityAt } }: Entry) => ({ root, id, kind, lastActivityAt })
const compareEntries = (a: Entry, b: Entry) => compareBoardRows(a.row, b.row)
const sameStructure = (a: OutsideRow, b: OutsideRow) => a.id === b.id && a.kind === b.kind &&
  a.provider === b.provider && a.cardKey === b.cardKey && a.parentId === b.parentId
type Component = { rows: OutsideRow[]; entries: Entry[]; targets: Result['targets']; next: number; ambiguous: boolean }

// Parent links, duplicate card keys, and provisional aliases must resolve inside the same input slice.
function componentIndexes(rows: OutsideRow[]): number[][] {
  const ids = new Map<string, number>()
  const keys = new Map<string, number>()
  const roots = rows.map((_, index) => index)
  function root(index: number) {
    while (roots[index] !== index) {
      roots[index] = roots[roots[index]!]!
      index = roots[index]!
    }
    return index
  }
  function link(index: number, other: number | undefined) {
    if (other !== undefined) roots[root(index)] = root(other)
  }
  function add(index: number, key: string, map: Map<string, number>) {
    link(index, map.get(key))
    map.set(key, index)
  }
  rows.forEach((row, index) => {
    add(index, row.id, ids)
    add(index, row.cardKey, keys)
    if (row.kind === 'run') add(index, sessionCardKey(row.provider, null, row.id), keys)
  })
  rows.forEach((row, index) => {
    if (row.parentId) link(index, ids.get(row.parentId))
  })
  const groups = new Map<number, number[]>()
  rows.forEach((_, index) => {
    const id = root(index)
    const group = groups.get(id)
    if (group) group.push(index)
    else groups.set(id, [index])
  })
  return [...groups.values()]
}

// A new activity time can move a row without changing its family. Reuse the
// existing components in the new order when IDs still identify rows uniquely.
function reindex(rows: OutsideRow[], before: OutsideRow[], groups: number[][]) {
  if (rows.length !== before.length) return componentIndexes(rows)
  if (rows.every((row, i) => sameStructure(row, before[i]!))) return groups
  const positions = new Map(rows.map((row, i) => [row.id, i]))
  if (positions.size !== rows.length) return componentIndexes(rows)
  const indexes: number[] = []
  for (const row of before) {
    const index = positions.get(row.id)
    if (index === undefined || !sameStructure(row, rows[index]!)) return componentIndexes(rows)
    positions.delete(row.id)
    indexes.push(index)
  }
  return groups.map(group => group.map(i => indexes[i]!).sort((a, b) => a - b))
}

function rowDeadline(row: OutsideRow, now: number): number {
  if (row.managedReview) return Infinity
  const at = Date.parse(activityAt(row))
  const previous = at + PREVIOUS_MS
  const work = backgroundSnapshot(row.jobs, row.recordActivityAt, now)
  const placement = sessionPlacement(row, now, now >= previous, work.jobs)
  let next = placement?.background ? work.expiresAt : Infinity
  const times = [at + RECENT_MS, previous]
  if (row.lastTurn === 'in_progress' && row.processRunning === null) times.push(at + OUTSIDE_STALE_AFTER_MS)
  for (const time of times) {
    if (!(time > now && time < next)) continue
    const later = sessionPlacement(row, time, time >= previous)
    // Retention also turns a recent idle member (including the dot) into earlier work.
    if (!isDeepStrictEqual(placement, later) || (time === previous && later?.column === 'recent' && !later.done)) next = time
  }
  return next
}

function sameReceipt(entry: Entry, runs: Runs) {
  const receipt = entry.row.kind === 'run' ? runs.get(entry.row.id) : undefined
  const { origin } = entry.family
  return receipt?.primary === origin?.primary && receipt?.directProjectId === origin?.directProjectId
    && Object.is(receipt?.order, origin?.order)
}

/** The card view for one activation. Reads return fresh snapshots with shared, immutable families. */
export function cardProjection(source: string, identity: Identity) {
  let previousRows: OutsideRow[] = []
  let groups: number[][] = []
  let components = new Map<OutsideRow, Component>()
  let familiesByRoot = new Map<string, Family>()
  let byId = new Map<string, { row: OutsideRow; component: Component }>()
  let ordered: ReturnType<typeof orderOf>[] = []
  let keyed = false
  let include = (_root: string) => true
  let previousNow = -Infinity
  let next = Infinity

  function project(rows: OutsideRow[], runs: Runs, now: number): Component {
    const result = projectCards(source, identity, rows, 0, runs, now)
    // Use the same winning rows as projectCards. For a repeated ID, sessionFamilies keeps the first
    // position and the last row's data. Local positions let interleaved components regain board order.
    const indexed = new Map<OutsideRow, Pick<OutsideRow, 'id' | 'kind' | 'cardKey' | 'parentId'> & { row: OutsideRow; index: number }>()
    const input = rows.map((row, index) => {
      const entry = indexed.get(row)
      if (entry) return entry
      const { id, kind, cardKey, parentId } = row
      const position = { row, index, id, kind, cardKey, parentId }
      indexed.set(row, position)
      return position
    })
    const selected = new Map<string, { row: OutsideRow; index: number }>()
    for (const { row, index } of oneRowPerCard(input)) {
      selected.set(row.id, { row, index: selected.get(row.id)?.index ?? index })
    }
    const order = new Map<string, Omit<Entry, 'family'>>()
    let deadline = Infinity
    for (const { row, index } of selected.values()) {
      order.set(publicRef(source, row.cardKey), { index, row })
      deadline = Math.min(deadline, rowDeadline(row, now))
    }
    const entries = result.snapshot.families.map(family => {
      const previous = familiesByRoot.get(family.root)
      return { ...order.get(family.root)!, family: previous && isDeepStrictEqual(previous, family) ? previous : family }
    })
    const keys = new Set(rows.map(row => row.cardKey))
    const ambiguous = keys.size !== rows.length || rows.some(row => {
      if (row.kind !== 'run') return false
      const alias = sessionCardKey(row.provider, null, row.id)
      return alias !== row.cardKey && keys.has(alias)
    })
    return { rows, entries, targets: result.targets, next: deadline, ambiguous }
  }

  function position(row: BoardRowOrder) {
    let lo = 0
    let hi = ordered.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (compareBoardRows(ordered[mid]!, row) < 0) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  return {
    // Reparent within known components. Newly resolved card keys, missing rows and
    // duplicates can also change parent resolution for rows the source did not name.
    patch(ids: CardRowIds, rows: OutsideRow[], receipts: (rows: OutsideRow[]) => Runs, now = Date.now()) {
      if (!keyed || now < previousNow || now >= next) return
      const visible = rows.filter(row => !row.dotTask)
      const fresh = new Map(visible.map(row => [row.id, row]))
      if (fresh.size !== visible.length) return
      const touched = new Set<Component>()
      let reparented = false
      for (const [kind, keys] of [['run', ids.runs], ['outside', ids.outside]] as const) {
        for (const id of keys) {
          const prior = byId.get(id)
          const replacement = fresh.get(id)
          if (prior?.row === replacement) continue
          if (!prior || !replacement || prior.component.ambiguous) return
          const { row, component } = prior
          if (row.kind !== kind || replacement.kind !== kind || row.provider !== replacement.provider ||
              row.cardKey !== replacement.cardKey) return
          touched.add(component)
          if (row.parentId === replacement.parentId) continue
          reparented = true
          if (!replacement.parentId) continue
          const parent = byId.get(replacement.parentId)
          if (!parent || parent.component.ambiguous) return
          touched.add(parent.component)
        }
      }
      const input = (component: Component) => component.rows.map(row => fresh.get(row.id) ?? row)
      let slices = [...touched].map(input)
      if (reparented) {
        const together = slices.flat().sort(compareBoardRows)
        slices = componentIndexes(together).map(indexes => indexes.map(i => together[i]!))
      } else for (const slice of slices) slice.sort(compareBoardRows)

      const runs = receipts(slices.flat())
      const projected = slices.map(slice => project(slice, runs, now))
      const before = new Map<string, Entry>()
      for (const component of touched) {
        components.delete(component.rows[0]!)
        for (const entry of component.entries) before.set(entry.family.root, entry)
      }
      const upsert = projected.flatMap(component => {
        components.set(component.rows[0]!, component)
        for (const row of component.rows) byId.set(row.id, { row, component })
        // A replaced minimum can leave an early wake. Reconcile deadlines then.
        next = Math.min(next, component.next)
        return component.entries.map(after => {
          const prior = before.get(after.family.root)
          before.delete(after.family.root)
          return { prior, after, targets: component.targets }
        })
      })
      const removed = [...before.values()]
      for (const entry of removed) {
        familiesByRoot.delete(entry.family.root)
        if (include(entry.family.root)) ordered.splice(position(entry.row), 1)
      }
      const placed: Entry[] = []
      for (const { prior, after } of upsert) {
        const root = after.family.root
        familiesByRoot.set(root, after.family)
        if (!include(root)) continue
        if (!prior) {
          ordered.splice(position(after.row), 0, orderOf(after))
          placed.push(after)
        } else if (compareEntries(prior, after) !== 0) {
          const from = position(prior.row)
          ordered.splice(from, 1)
          const to = position(after.row)
          ordered.splice(to, 0, orderOf(after))
          if (to !== from) placed.push(after)
        }
      }
      previousNow = now
      return { upsert, removed, placed }
    },
    roots: () => ordered.map(entry => entry.root),
    /** Place moved roots right to left, so any moved anchor is already in place. */
    moves(entries: Entry[]) {
      return entries.sort((a, b) => compareEntries(b, a)).map(entry => ({
        root: entry.family.root, before: ordered[position(entry.row) + 1]?.root ?? null,
      }))
    },
    read(rows: OutsideRow[], runs: Runs, now = Date.now(), show = (_root: string) => true): Result {
      include = show
      const visible = rows.filter(row => !row.dotTask)
      groups = reindex(visible, previousRows, groups)
      const slots: { entry: Entry; targets: Result['targets'] }[] = []
      const current = new Map<OutsideRow, Component>()
      next = Infinity
      for (const indexes of groups) {
        const first = visible[indexes[0]!]!
        const prior = components.get(first)
        const component = prior && now >= previousNow && now < prior.next && indexes.length === prior.rows.length
          && indexes.every((index, i) => visible[index] === prior.rows[i]) && prior.entries.every(entry => sameReceipt(entry, runs))
          ? prior : project(indexes.map(index => visible[index]!), runs, now)
        current.set(first, component)
        next = Math.min(next, component.next)
        for (const entry of component.entries) slots[indexes[entry.index]!] = { entry, targets: component.targets }
      }
      const families: Family[] = []
      familiesByRoot = new Map()
      ordered = []
      slots.forEach(({ entry }) => {
        if (include(entry.family.root)) ordered.push(orderOf(entry))
        families.push(entry.family)
        familiesByRoot.set(entry.family.root, entry.family)
      })
      components = current
      keyed = visible.every((row, i) => i === 0 || compareBoardRows(visible[i - 1]!, row) < 0) &&
        new Set(visible.map(row => row.id)).size === visible.length
      byId = new Map()
      if (keyed) for (const component of current.values()) {
        for (const row of component.rows) byId.set(row.id, { row, component })
      }
      previousRows = visible
      previousNow = now
      // A display patch needs no action targets. Resolve them only for an action,
      // keeping each snapshot's offered targets independent of subsequent reads.
      let targets: Result['targets'] | undefined
      return {
        get targets() {
          if (targets) return targets
          const index: Result['targets'] = new Map()
          slots.forEach(({ entry, targets: local }) => {
            for (const member of entry.family.members) {
              index.set(member.ref, local.get(member.ref)!)
              for (const alias of member.aliases) index.set(alias, local.get(alias)!)
            }
          })
          return targets = index
        },
        snapshot: { families, identity, revision: 0 },
      }
    },
    // The earliest future status boundary from the last read, or Infinity when none is pending.
    deadline: () => next,
    rewound: () => Date.now() < previousNow,
  }
}
