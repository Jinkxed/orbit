// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { cardProjection } from '../../../src/main/plugins/cardProjection'
import { projectCards, publicRef } from '../../../src/main/plugins/cards'
import { PREVIOUS_MS, RECENT_MS } from '../../../src/shared/outside'
import { BACKGROUND_STALE_AFTER_MS, OUTSIDE_STALE_AFTER_MS } from '../../../src/shared/status'
import type { BackgroundJob, OutsideRow } from '../../../src/shared/types'
import { outsideRow } from '../../renderer/helpers'

vi.mock(import('../../../src/main/plugins/cards'), async load => {
  const cards = await load()
  return { ...cards, projectCards: vi.fn(cards.projectCards) }
})

const source = '1:2:sample'
const identity = { workspaceId: 'workspace', userId: 'user', workspaceSlug: 'sample' }
const now = Date.UTC(2026, 0, 1)
const iso = (at: number) => new Date(at).toISOString()
const row = (id: string, fields: Partial<OutsideRow> = {}) => outsideRow({ id, lastActivityAt: iso(now), ...fields })
const ref = (key: string) => publicRef(source, key)
type Runs = Parameters<typeof projectCards>[4]
type Projection = ReturnType<typeof cardProjection>

function equivalent(projection: Projection, rows: OutsideRow[], at = now, runs: Runs = new Map()) {
  const actual = projection.read(rows, runs, at)
  const expected = projectCards(source, identity, rows, 0, runs, at)
  expect(actual.snapshot).toEqual(expected.snapshot)
  expect([...actual.targets]).toEqual([...expected.targets])
  return actual
}

it('projects only the changed family and gives every read its own snapshot and array', () => {
  const projection = cardProjection(source, identity)
  const root = row('root')
  const child = row('child', { parentId: root.id })
  const others = Array.from({ length: 120 }, (_, i) => row(`other-${i}`))
  const rows = [root, ...others, child]
  const first = projection.read(rows, new Map(), now)
  const originals = first.snapshot.families

  vi.mocked(projectCards).mockClear()
  first.snapshot.families = []
  first.snapshot.revision = 12
  const unchanged = projection.read([...rows], new Map(), now + 1)
  expect(projectCards).not.toHaveBeenCalled()
  expect(unchanged.snapshot).not.toBe(first.snapshot)
  expect(unchanged.snapshot.families).not.toBe(originals)
  expect(unchanged.snapshot.revision).toBe(0)
  expect(unchanged.snapshot.families[0]).toBe(originals[0])

  const renamed = { ...child, title: 'New title' }
  const changed = projection.read([root, ...others, renamed], new Map(), now + 2)
  expect(vi.mocked(projectCards).mock.calls.map(([, , input]) => input)).toEqual([[root, renamed]])
  expect(changed.snapshot.families[0]?.members[1]?.title).toBe('New title')
  originals.slice(1).forEach((family, i) => expect(changed.snapshot.families[i + 1]).toBe(family))

  vi.mocked(projectCards).mockClear()
  const moved = projection.read([...others, root, renamed], new Map(), now + 3)
  expect(projectCards).not.toHaveBeenCalled()
  expect(moved.snapshot.families.at(-1)).toBe(changed.snapshot.families[0])
})

it('matches full projection across duplicates, aliases, reassignment, filtering and interleaved cycles', () => {
  const projection = cardProjection(source, identity)
  const outside = row('outside')
  const run = row('run', { kind: 'run', cardKey: 'run:run' })
  const root = row('root')
  const child = row('child', { parentId: outside.id, needsYou: true, waitingReason: 'question' })
  const tie = row('tie', { parentId: outside.id, needsYou: true, waitingReason: 'question' })
  const cycleA = row('cycle-a', { parentId: 'cycle-b' })
  const cycleB = row('cycle-b', { parentId: cycleA.id })
  const dotTask = row('dot-task', { dotTask: true, cardKey: root.cardKey, kind: 'run' })
  const initial = equivalent(projection, [outside, cycleA, root, cycleB, child, tie, run, dotTask])

  const attached = { ...run, cardKey: outside.cardKey }
  const loser = row('loser', { kind: 'run', cardKey: outside.cardKey })
  const merged = equivalent(projection, [outside, cycleA, root, cycleB, tie, child, attached, loser, dotTask])
  const winning = merged.snapshot.families.at(-1)!
  expect(winning.openTarget).toBe(ref(tie.cardKey))
  expect(winning.members[0]?.aliases).toEqual([ref(run.cardKey), ref('run:loser')])
  expect(merged.targets.get(ref(run.cardKey))?.session.id).toBe(run.id)
  expect(merged.targets.get(ref(child.cardKey))?.root).toBe(winning.root)
  expect(merged.snapshot.families[0]).toBe(initial.snapshot.families[1])

  const moved = { ...child, parentId: root.id }
  equivalent(projection, [cycleB, moved, root, cycleA, tie, attached])
  equivalent(projection, [tie, cycleB, moved])
  expect(equivalent(projection, []).snapshot.families).toHaveLength(0)
  expect(projection.deadline()).toBe(Infinity)
})

it('keeps target insertion order when an alias collides and row IDs repeat', () => {
  const projection = cardProjection(source, identity)
  const run = row('launch', { kind: 'run' })
  const collision = row('collision', { cardKey: 'run:launch' })
  const other = row('other')
  const repeated = { ...run, kind: 'outside' as const, cardKey: 'codex:launch' }
  equivalent(projection, [run, other, collision])
  equivalent(projection, [collision, other, run])
  equivalent(projection, [run, other, collision, repeated])
  equivalent(projection, [repeated, other, collision, run])
  equivalent(projection, [run, other, collision, repeated, run])
})

it('checks root launch receipts by value on each read', () => {
  const projection = cardProjection(source, identity)
  const root = row('root', { kind: 'run' })
  const child = row('child', { kind: 'run', parentId: root.id })
  const other = row('other')
  const rows = [root, child, other]
  const receipt = { primary: 'item', directProjectId: null, order: 1 }
  const first = equivalent(projection, rows, now, new Map([[root.id, receipt]]))

  vi.mocked(projectCards).mockClear()
  const unchanged = projection.read(rows, new Map([[root.id, { ...receipt }], [child.id, receipt]]), now)
  expect(projectCards).not.toHaveBeenCalled()
  expect(unchanged.snapshot.families[0]).toBe(first.snapshot.families[0])

  const changed = projection.read(rows, new Map([[root.id, { ...receipt, order: 2 }]]), now)
  expect(vi.mocked(projectCards).mock.calls.map(([, , input]) => input)).toEqual([[root, child]])
  expect(changed.snapshot.families[0]?.origin?.order).toBe(2)
  expect(changed.snapshot.families[1]).toBe(first.snapshot.families[1])
  expect(equivalent(projection, rows).snapshot.families[0]?.origin).toBeUndefined()
})

it('advances only due components at stale-turn, loop, background and age boundaries', () => {
  const projection = cardProjection(source, identity)
  const staleAt = now + OUTSIDE_STALE_AFTER_MS
  const loopAt = staleAt + 1
  const backgroundAt = now + BACKGROUND_STALE_AFTER_MS + 2
  const loop: BackgroundJob = { id: 'loop', kind: 'loop', name: 'Loop', startedAt: null, activity: null, until: iso(loopAt) }
  const agent: BackgroundJob = { id: 'agent', kind: 'agent', name: 'Agent', startedAt: null,
    activity: { at: iso(now + 2), text: null, tool: null } }
  const turning = row('turning', { provider: 'codex', lastTurn: 'in_progress' })
  const jobs = row('jobs', { jobs: [loop, agent] })
  const ignored = row('ignored', { dotTask: true, jobs: [{ ...loop, until: iso(now + 1) }] })
  const rows = [turning, jobs, ignored]
  expect(projection.deadline()).toBe(Infinity)
  const before = equivalent(projection, rows, staleAt - 1)
  expect(projection.deadline()).toBe(staleAt)

  vi.mocked(projectCards).mockClear()
  const expired = projection.read(rows, new Map(), staleAt)
  expect(vi.mocked(projectCards).mock.calls.map(([, , input]) => input)).toEqual([[turning]])
  expect(expired.snapshot.families[0]?.activity).toBe('idle')
  expect(expired.snapshot.families[1]).toBe(before.snapshot.families[1])
  expect(projection.deadline()).toBe(loopAt)
  expect(equivalent(projection, rows, loopAt).snapshot.families[1]?.jobNames).toBe('Agent')
  expect(projection.deadline()).toBe(backgroundAt)
  expect(equivalent(projection, rows, backgroundAt).snapshot.families[1]?.background).toBe(0)
  expect(projection.deadline()).toBe(now + RECENT_MS)
  expect(equivalent(projection, rows, now + RECENT_MS).snapshot.families[0]?.activity).toBe('earlier')
  expect(projection.deadline()).toBe(now + PREVIOUS_MS)
  equivalent(projection, rows, now + PREVIOUS_MS)
  expect(projection.deadline()).toBe(Infinity)
  expect(equivalent(projection, rows, staleAt - 1).snapshot.families[0]?.activity).toBe('working')
  expect(projection.deadline()).toBe(staleAt)
})

it('retains an old parent and updates its lifted unread state at the previous-work cutoff', () => {
  const projection = cardProjection(source, identity)
  const root = row('parent', { lastActivityAt: iso(now - PREVIOUS_MS + 1), seenAt: iso(now) })
  const child = row('child', { parentId: root.id })
  const rows = [root, child]
  expect(equivalent(projection, rows).snapshot.families[0]?.unread).toBe(true)
  expect(projection.deadline()).toBe(now + 1)
  const retained = equivalent(projection, rows, now + 1).snapshot.families[0]
  expect(retained?.unread).toBe(false)
  expect(retained?.members).toHaveLength(2)
})

it.each([100, 10_000])('visits only the named component and checks its receipt among %i families', count => {
  const projection = cardProjection(source, identity)
  const visits = vi.fn()
  const rows = Array.from({ length: count }, (_, i) => {
    const id = 'fixture-' + String(i).padStart(5, '0')
    const original = row(id, { kind: 'run' })
    return Object.defineProperty(original, 'id', { get: () => { visits(id); return id }, enumerable: true })
  })
  const initial = projection.read(rows, new Map(), now)
  const renamed = { ...rows[0]!, title: 'Edited' }
  const receipts: Runs = new Map([[renamed.id, { primary: 'item', directProjectId: null, order: 1 }]])
  const lookup = vi.spyOn(receipts, 'get')
  const batch = vi.fn(() => receipts)
  visits.mockClear()
  vi.mocked(projectCards).mockClear()
  const delta = projection.patch({ runs: new Set([renamed.id]), outside: new Set() }, [renamed], batch, now + 1)
  expect(batch).toHaveBeenCalledExactlyOnceWith([renamed])
  expect(lookup).toHaveBeenCalledExactlyOnceWith(renamed.id)
  expect(projectCards).toHaveBeenCalledOnce()
  expect(visits.mock.calls).toEqual(Array.from({ length: 3 }, () => [renamed.id]))
  expect(delta?.upsert.map(({ after }) => after.family.root)).toEqual([initial.snapshot.families[0]!.root])
  expect(delta?.placed).toEqual([])
  expect(delta?.removed).toEqual([])
})

it('recomputes both components of a reparent and keeps an independent family in place', () => {
  const projection = cardProjection(source, identity)
  const child = row('a-child', { parentId: 'b-first' })
  const first = row('b-first')
  const other = row('c-other')
  const second = row('d-second')
  const initial = projection.read([child, first, other, second], new Map(), now)
  const changed = { ...child, parentId: second.id }
  vi.mocked(projectCards).mockClear()
  const delta = projection.patch({ runs: new Set(), outside: new Set([child.id]) }, [changed], () => new Map(), now)
  expect(vi.mocked(projectCards).mock.calls.map(([, , rows]) => rows)).toEqual([[changed, second], [first]])
  const actual = new Map(initial.snapshot.families.map(family => [family.root, family]))
  for (const { family } of delta!.removed) actual.delete(family.root)
  for (const { after } of delta!.upsert) actual.set(after.family.root, after.family)
  const expected = projectCards(source, identity, [changed, first, other, second], 0, new Map(), now)
  expect(projection.roots().map(root => actual.get(root))).toEqual(expected.snapshot.families)
})
