import { isDeepStrictEqual } from 'node:util'
import { oneRowPerCard, sessionCardKey } from '../../shared/board'
import { activityAt, PREVIOUS_MS, RECENT_MS, sessionPlacement } from '../../shared/outside'
import { backgroundSnapshot, OUTSIDE_STALE_AFTER_MS } from '../../shared/status'
import type { OutsideRow } from '../../shared/types'
import { projectCards, publicRef, type Identity } from './cards'

type Result = ReturnType<typeof projectCards>
type Family = Result['snapshot']['families'][number]
type Runs = Parameters<typeof projectCards>[4]
type Entry = { family: Family; index: number; runId?: string }
type Component = { rows: OutsideRow[]; entries: Entry[]; targets: Result['targets']; next: number }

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
  const same = (a: OutsideRow, b: OutsideRow) => a === b || (a.id === b.id && a.kind === b.kind &&
    a.provider === b.provider && a.cardKey === b.cardKey && a.parentId === b.parentId)
  if (rows.every((row, i) => same(row, before[i]!))) return groups
  const positions = new Map(rows.map((row, i) => [row.id, i]))
  if (positions.size !== rows.length) return componentIndexes(rows)
  const indexes: number[] = []
  for (const row of before) {
    const index = positions.get(row.id)
    if (index === undefined || !same(row, rows[index]!)) return componentIndexes(rows)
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
  const receipt = entry.runId === undefined ? undefined : runs.get(entry.runId)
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
      order.set(publicRef(source, row.cardKey), { index, runId: row.kind === 'run' ? row.id : undefined })
      deadline = Math.min(deadline, rowDeadline(row, now))
    }
    const entries = result.snapshot.families.map(family => {
      const previous = familiesByRoot.get(family.root)
      return { ...order.get(family.root)!, family: previous && isDeepStrictEqual(previous, family) ? previous : family }
    })
    return { rows, entries, targets: result.targets, next: deadline }
  }

  return {
    read(rows: OutsideRow[], runs: Runs, now = Date.now()): Result {
      const visible = rows.filter(row => !row.dotTask)
      groups = reindex(visible, previousRows, groups)
      const ordered: { family: Family; targets: Result['targets'] }[] = []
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
        for (const { index, family } of component.entries) ordered[indexes[index]!] = { family, targets: component.targets }
      }
      const families: Family[] = []
      familiesByRoot = new Map()
      ordered.forEach(({ family }) => {
        families.push(family)
        familiesByRoot.set(family.root, family)
      })
      components = current
      previousRows = visible
      previousNow = now
      // A display patch needs no action targets. Resolve them only for an action,
      // keeping each snapshot's offered targets independent of subsequent reads.
      let targets: Result['targets'] | undefined
      return {
        get targets() {
          if (targets) return targets
          const index: Result['targets'] = new Map()
          ordered.forEach(({ family, targets: local }) => {
            for (const member of family.members) {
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
