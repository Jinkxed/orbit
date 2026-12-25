import { expect, it } from 'vitest'
import { createBoardProjection } from '../../src/renderer/board/boardProjection'
import { boardFamilies, childPinKey, compareBoardRows, EMPTY_LAYOUT, groupCardKey, oneRowPerCard } from '../../src/shared/board'
import { familyOf, PREVIOUS_MS, RECENT_MS } from '../../src/shared/outside'
import { BACKGROUND_STALE_AFTER_MS, OUTSIDE_STALE_AFTER_MS } from '../../src/shared/status'
import type { BackgroundJob, BoardLayout, OutsideRow } from '../../src/shared/types'
import { managedActivity, runningNow } from '../../src/renderer/agents/running'
import { pinnedTabs } from '../../src/renderer/tabs/pinnedTabs'
import { outsideRow } from './helpers'

const NOW = Date.parse('2026-11-21T13:00:00Z')
const iso = (at: number) => new Date(at).toISOString()
const row = (id: string, extra: Partial<OutsideRow> = {}) => outsideRow({ id, lastActivityAt: iso(NOW), ...extra })
const job = (id: string, extra: Partial<BackgroundJob> = {}): BackgroundJob =>
  ({ id, kind: 'shell', name: id, startedAt: iso(NOW), activity: null, ...extra })

function model() {
  const projection = createBoardProjection(NOW, true)
  const rows = { outside: new Map<string, OutsideRow>(), run: new Map<string, OutsideRow>() }
  let layout = EMPTY_LAYOUT

  function check() {
    const at = projection.now
    const raw = [...rows.outside.values(), ...rows.run.values()].sort(compareBoardRows)
    const fresh = oneRowPerCard(raw)
    const families = boardFamilies(raw, layout, at)
    const background = runningNow(fresh, at)
    const managed = managedActivity(families)
    expect(projection.rows).toEqual(fresh)
    expect(projection.families).toEqual(families)
    expect(pinnedTabs(projection.familiesForPins(), layout)).toEqual(pinnedTabs(families, layout))
    expect(projection.background.details(compareBoardRows)).toEqual(background)
    const active = [...projection.managed.values()].sort((a, b) => compareBoardRows(a.row, b.row))
    expect(managedActivity(active).running).toEqual(managed.running)
    expect(projection.managed).toEqual(managed.active)
    for (const row of fresh) {
      expect(projection.row(row.id)).toEqual(row)
      if (row.kind === 'run') expect(projection.byRun.get(row.id)).toEqual(row)
      expect(projection.familyOf(row.id)).toEqual(familyOf(families, row.id))
    }
  }

  return {
    projection, check,
    snapshot(kind: OutsideRow['kind'], next: OutsideRow[]) {
      rows[kind] = new Map(next.map(row => [row.id, row]))
      projection.updateRows(kind, next.sort(compareBoardRows), undefined, projection.now)
      check()
    },
    patch(kind: OutsideRow['kind'], ids: string[], next: OutsideRow[]) {
      for (const id of ids) rows[kind].delete(id)
      for (const row of next) rows[kind].set(row.id, row)
      projection.updateRows(kind, next, new Set(ids), projection.now)
      check()
    },
    layout(next: BoardLayout) {
      layout = next
      projection.updateLayout(next, projection.now)
      check()
    },
    clock(at: number, visible = true) {
      projection.clock(at, visible)
      check()
    },
  }
}

it('matches fresh derivation through filing, reparenting, deletion, pins, groups and aged ancestors', () => {
  const { projection, snapshot, patch, layout, clock } = model()
  const external = row('original', { cardKey: 'claude:shared', jobs: [job('before')] })
  const live = row('filed', { kind: 'run', cardKey: external.cardKey, title: 'Filed title', startedByManagedAgent: true,
    lastTurn: 'in_progress', processRunning: true, jobs: [job('after')] })
  const other = row('other', { lastActivityAt: iso(NOW - PREVIOUS_MS), jobs: [job('persistent', { kind: 'loop' })] })
  const child = row('child', { parentId: external.id, needsYou: true, waitingReason: 'approval', managedReview: true })
  const grandchild = row('grandchild', { parentId: child.id, needsYou: true, waitingReason: 'question' })
  const unrelated = row('unrelated')
  snapshot('outside', [external, other, child, grandchild, unrelated])
  const untouched = projection.familyOf(unrelated.id)
  const group = { id: 'stack', label: 'Stack' }
  const grouped = { groups: [group], groupOf: { [other.cardKey]: group.id, [external.cardKey]: group.id },
    pinned: [groupCardKey(group.id), childPinKey(child.cardKey)] }
  layout(grouped)
  patch('run', [live.id], [live])
  expect(projection.row(child.id)?.parentId).toBe(live.id)
  expect(projection.sessionName({ provider: 'claude', ref: 'shared' })).toBe('Filed title')
  const refs = projection.background.details(compareBoardRows).map(job => job.ref)
  expect(refs).not.toContainEqual({ type: 'outside', id: external.id })
  expect(refs).toContainEqual({ type: 'run', id: live.id })
  expect(managedActivity(projection.managed.values()).running).toHaveLength(1)
  expect(projection.reviewsUnder(live.id).map(row => row.id)).toEqual([child.id])
  expect(projection.familyOf(unrelated.id)).toBe(untouched)

  patch('outside', [external.id, child.id], [{ ...child, parentId: live.id }])
  patch('outside', [child.id], [{ ...child, parentId: other.id }])
  expect(projection.familyOf(grandchild.id)?.row.id).toBe(other.id)
  layout({ ...grouped, groupOf: { [live.cardKey]: group.id } })
  expect(projection.familyOf(grandchild.id)?.row.id).toBe(child.id)
  const retained = projection.retainedFamily(grandchild.id, [other.cardKey])
  expect(retained?.row.id).toBe(other.id)
  patch('outside', [unrelated.id], [{ ...unrelated, title: 'Unrelated name' }])
  expect(projection.retainedFamily(grandchild.id, [other.cardKey])).toBe(retained)
  const arrival = row('arrival', { parentId: other.id })
  patch('outside', [arrival.id], [arrival])
  expect(projection.retainedFamily(grandchild.id, [other.cardKey])?.children.some(({ row }) => row.id === arrival.id)).toBe(true)
  patch('outside', [child.id], [])
  expect(projection.familyOf(grandchild.id)?.row.id).toBe(grandchild.id)
  patch('run', [live.id], [])
  expect(projection.byRun.has(live.id)).toBe(false)
  expect(projection.sessionName({ provider: 'claude', ref: 'shared' })).toBeNull()
  clock(NOW + PREVIOUS_MS)
  expect(projection.familyOf(unrelated.id)).toBeNull()
})

it('matches fresh derivation at job and placement boundaries and on return from hiding', () => {
  const { projection, snapshot, clock } = model()
  const observer = row('observer', { processRunning: null, lastTurn: 'in_progress' })
  const jobs = row('jobs', {
    recordActivityAt: iso(NOW - BACKGROUND_STALE_AFTER_MS),
    jobs: [
      job('shell'),
      job('agent', { kind: 'agent', activity: { tool: null, text: 'A step', at: iso(NOW) } }),
      job('short', { kind: 'loop', until: iso(NOW + 60_000) }),
      job('persistent', { kind: 'loop' }),
    ],
  })
  const waiting = row('waiting', { needsYou: true })
  snapshot('outside', [observer, jobs, waiting])
  expect(projection.background.details(compareBoardRows)).toHaveLength(4)
  clock(NOW + 60_000)
  expect(projection.background.details(compareBoardRows)).toHaveLength(3)
  clock(NOW + OUTSIDE_STALE_AFTER_MS)
  expect(projection.familyOf(observer.id)?.placement.column).toBe('recent')
  clock(NOW + OUTSIDE_STALE_AFTER_MS, false)
  clock(NOW + PREVIOUS_MS - 1, false)
  expect(projection.now).toBe(NOW + OUTSIDE_STALE_AFTER_MS)
  clock(NOW + BACKGROUND_STALE_AFTER_MS)
  expect(projection.background.details(compareBoardRows)).toHaveLength(1)
  clock(NOW + RECENT_MS)
  expect(projection.familyOf(waiting.id)?.placement.column).toBe('previous')
  clock(NOW + PREVIOUS_MS)
  expect(projection.families).toHaveLength(0)
  expect(projection.background.details(compareBoardRows)).toHaveLength(1)
  clock(NOW)
  expect(projection.background.details(compareBoardRows)).toHaveLength(4)
  expect(projection.familyOf(observer.id)?.placement.column).toBe('working')
})

it('updates both sides of a cycle and matches a fresh snapshot through repeated topology changes', () => {
  const { snapshot, patch, layout } = model()
  const rows = Array.from({ length: 24 }, (_, i) => row('row-' + i, { needsYou: i % 4 === 0 }))
  snapshot('outside', rows.slice())
  for (let i = 0; i < 72; i++) {
    const index = i * 17 % rows.length
    const parent = (i * 11 + 1) % rows.length
    const at = iso(i % 5 === 0 ? NOW - PREVIOUS_MS : NOW + i)
    const after = { ...rows[index]!, parentId: rows[parent]!.id, title: 'Edit ' + i, lastActivityAt: at, recordActivityAt: at }
    rows[index] = after
    patch('outside', [after.id], i % 7 === 0 ? [] : [after])
    if (i % 3 === 0) layout({ ...EMPTY_LAYOUT, pinned: [rows[parent]!.cardKey] })
  }
})

it('keeps pinned families stable when a deadline leaves their placement unchanged', () => {
  const { projection, snapshot, layout, clock } = model()
  const pinned = row('pin')
  snapshot('outside', [pinned])
  layout({ ...EMPTY_LAYOUT, pinned: [pinned.cardKey] })
  const before = projection.families
  clock(NOW + RECENT_MS)
  expect(projection.families).toBe(before)
  clock(NOW + PREVIOUS_MS)
  expect(projection.families).toBe(before)
})

it('changes one family and checks one row’s jobs for a title patch on 20,000 rows', () => {
  const projection = createBoardProjection(NOW, true)
  const changed = new Set<string>()
  const keys = new Set<string>()
  const watch = (value: OutsideRow) => {
    const { id, cardKey } = value
    return Object.defineProperties(value, {
      jobs: { enumerable: true, get() { changed.add(id) } },
      cardKey: { enumerable: true, get() { keys.add(id); return cardKey } },
    })
  }
  const rows = Array.from({ length: 20_000 }, (_, i) => watch(row('row-' + i.toString().padStart(5, '0'))))
  projection.updateRows('outside', rows, undefined, NOW)
  const families = projection.families
  const replacement = watch({ ...rows[500]!, title: 'Renamed' })
  changed.clear()
  keys.clear()
  projection.updateRows('outside', [replacement], new Set([replacement.id]), NOW)
  expect([...changed]).toEqual([replacement.id])
  expect([...keys]).toEqual([replacement.id])
  const rebuilt = projection.families.filter((family, i) => family !== families[i])
  expect(rebuilt.map(family => family.row.id)).toEqual([replacement.id])
  expect(projection.familyOf(replacement.id)?.row.title).toBe('Renamed')

  const moved = watch({ ...replacement, lastActivityAt: iso(NOW + 1) })
  changed.clear()
  keys.clear()
  projection.updateRows('outside', [moved], new Set([moved.id]), NOW + 1)
  expect(projection.rows[0]).toBe(moved)
  expect(projection.families[0]?.row).toBe(moved)
  expect([...changed]).toEqual([moved.id])
  expect([...keys]).toEqual([moved.id])

  const batch = [moved, rows[719]!].map(value => watch({ ...value, lastActivityAt: iso(NOW + 2) }))
  const ids = new Set(batch.map(value => value.id))
  changed.clear()
  keys.clear()
  projection.updateRows('outside', batch, ids, NOW + 2)
  expect(changed).toEqual(ids)
  expect(keys).toEqual(ids)
  expect(projection.rows.slice(0, 2)).toEqual(batch)
  expect(projection.families.slice(0, 2).map(family => family.row)).toEqual(batch)
})
