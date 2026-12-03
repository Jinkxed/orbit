// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { dismissOutsideSession, fileOutsideSession } from '../../../src/main/outside/file'
import { boardLayout, joinGroup, leaveGroup, makeGroup, movePin, rekeyCard, renameGroup, setPinned, ungroup } from '../../../src/main/store/board'
import { openDb } from '../../../src/main/store/db'
import { GROUP_KEYS_MAX } from '../../../src/shared/board'
import { upsertExternalSession } from '../../../src/main/store/external'
import { createGoal } from '../../../src/main/store/goals'
import { createStepAndRun, fileLooseRun, setNativeRef } from '../../../src/main/store/runs'
import type { Provider } from '../../../src/shared/types'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-board-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const A = 'claude:00000000-0000-4000-8000-0000000000a1'
const B = 'claude:00000000-0000-4000-8000-0000000000b2'
const C = 'codex:019a0000-0000-7000-8000-0000000000c3'
const D = 'run:00000000-0000-4000-8000-0000000000d4'

const groupRow = (id: string) => db.prepare('SELECT label, created_at, dissolved_at FROM board_groups WHERE id = ?').get(id) as {
  label: string
  created_at: number
  dissolved_at: number | null
}
const cardRows = () => (db.prepare('SELECT card_key FROM board_cards ORDER BY card_key').all() as { card_key: string }[]).map((r) => r.card_key)
/** A goal-less run with no native ref yet. */
const looseRun = (provider: Provider = 'codex') =>
  createStepAndRun(db, {
    goalId: null, instruction: 'Placeholder ask', action: null, provider, model: 'placeholder-model', effort: null,
    permissionProfile: 'auto', folder: '/Users/placeholder/projects/app',
  })

describe('groups', () => {
  it('starts empty', () => {
    expect(boardLayout(db)).toEqual({ groups: [], groupOf: {}, pinned: [] })
  })

  it('makes a group of two cards under its label', () => {
    const g = makeGroup(db, [A, B], 'Billing', 100)
    expect(g).toEqual({ id: expect.any(String), label: 'Billing' })
    expect(boardLayout(db)).toEqual({ groups: [g], groupOf: { [A]: g.id, [B]: g.id }, pinned: [] })
    expect(groupRow(g.id)).toEqual({ label: 'Billing', created_at: 100, dissolved_at: null })
  })

  it('refuses fewer than two cards or a card named twice, storing nothing', () => {
    expect(() => makeGroup(db, [A], 'One')).toThrow(/at least two distinct/)
    expect(() => makeGroup(db, [A, A], 'Twice')).toThrow(/at least two distinct/)
    expect(db.prepare('SELECT count(*) AS n FROM board_groups').get()).toEqual({ n: 0 })
    expect(cardRows()).toEqual([])
  })

  it('joins a card to a group; it leaves, and the group dissolves once under two remain', () => {
    const g = makeGroup(db, [A, B], 'Billing', 100)
    joinGroup(db, C, g.id, 200)
    expect(boardLayout(db).groupOf).toEqual({ [A]: g.id, [B]: g.id, [C]: g.id })

    leaveGroup(db, C, 300)
    expect(boardLayout(db).groupOf).toEqual({ [A]: g.id, [B]: g.id })
    expect(groupRow(g.id).dissolved_at).toBeNull()

    leaveGroup(db, B, 400)
    expect(boardLayout(db)).toEqual({ groups: [], groupOf: {}, pinned: [] })
    expect(groupRow(g.id)).toEqual({ label: 'Billing', created_at: 100, dissolved_at: 400 })
    // Rows holding neither a group nor a pin are gone.
    expect(cardRows()).toEqual([])
  })

  it('refuses to pin a card in a group, which its group pin covers, storing nothing', () => {
    const g = makeGroup(db, [A, B], 'Billing')
    expect(() => setPinned(db, A, true)).toThrow(/pinned through its group/)
    expect(boardLayout(db).pinned).toEqual([])
    setPinned(db, `group:${g.id}`, true)
    expect(boardLayout(db).pinned).toEqual([`group:${g.id}`])
  })

  it('leaving with no group changes nothing', () => {
    const g = makeGroup(db, [A, B], 'Billing')
    leaveGroup(db, C)
    expect(boardLayout(db).groupOf).toEqual({ [A]: g.id, [B]: g.id })
  })

  it('joining a card already in another group moves it, dissolving the old group left with one', () => {
    const first = makeGroup(db, [A, B], 'First', 100)
    const second = makeGroup(db, [C, D], 'Second', 200)
    joinGroup(db, A, second.id, 300)
    expect(boardLayout(db)).toEqual({ groups: [second], groupOf: { [A]: second.id, [C]: second.id, [D]: second.id }, pinned: [] })
    expect(groupRow(first.id).dissolved_at).toBe(300)
  })

  it('joining the group a card is already in changes nothing', () => {
    const g = makeGroup(db, [A, B], 'Billing')
    joinGroup(db, A, g.id)
    expect(boardLayout(db).groupOf).toEqual({ [A]: g.id, [B]: g.id })
  })

  it('making a group of cards from other groups moves them, dissolving each old group left under two', () => {
    const first = makeGroup(db, [A, B], 'First', 100)
    const second = makeGroup(db, [C, D], 'Second', 200)
    const third = makeGroup(db, [B, C], 'Third', 300)
    expect(boardLayout(db)).toEqual({ groups: [third], groupOf: { [B]: third.id, [C]: third.id }, pinned: [] })
    expect(groupRow(first.id).dissolved_at).toBe(300)
    expect(groupRow(second.id).dissolved_at).toBe(300)
  })

  it('a group that keeps two cards after one moves out stays', () => {
    const first = makeGroup(db, [A, B, C], 'First', 100)
    const second = makeGroup(db, [C, D], 'Second', 200)
    expect(boardLayout(db)).toEqual({
      groups: [first, second],
      groupOf: { [A]: first.id, [B]: first.id, [C]: second.id, [D]: second.id },
      pinned: [],
    })
    expect(groupRow(first.id).dissolved_at).toBeNull()
  })

  it('a group holds at most GROUP_KEYS_MAX cards; a member joining again is no error', () => {
    const keys = Array.from({ length: GROUP_KEYS_MAX }, (_, i) => `claude:ref-${i}`)
    const g = makeGroup(db, keys, 'Full')
    expect(() => joinGroup(db, A, g.id)).toThrow('That group is full')
    expect(boardLayout(db).groupOf[A]).toBeUndefined()
    joinGroup(db, keys[0]!, g.id)
    expect(Object.keys(boardLayout(db).groupOf)).toHaveLength(GROUP_KEYS_MAX)
    // One under the cap, a card joins.
    leaveGroup(db, keys[0]!)
    joinGroup(db, A, g.id)
    expect(boardLayout(db).groupOf[A]).toBe(g.id)
  })

  it('joining a dissolved or unknown group throws and moves nothing', () => {
    const g = makeGroup(db, [A, B], 'Billing')
    ungroup(db, g.id)
    expect(() => joinGroup(db, C, g.id)).toThrow('That group is dissolved')
    expect(() => joinGroup(db, C, 'no-such-group')).toThrow(/Unknown group/)
    expect(boardLayout(db).groupOf).toEqual({})
    expect(cardRows()).toEqual([])
  })

  it('renames a live group; a dissolved or unknown one throws', () => {
    const g = makeGroup(db, [A, B], 'Billing')
    renameGroup(db, g.id, 'Invoices')
    expect(boardLayout(db).groups).toEqual([{ id: g.id, label: 'Invoices' }])
    ungroup(db, g.id)
    expect(() => renameGroup(db, g.id, 'Later')).toThrow('That group is dissolved')
    expect(() => renameGroup(db, 'no-such-group', 'Later')).toThrow(/Unknown group/)
    expect(groupRow(g.id).label).toBe('Invoices')
  })

  it('ungroup soft deletes: the row stays, dissolved, out of the layout, and its members are on their own', () => {
    const g = makeGroup(db, [A, B, C], 'Billing', 100)
    const other = makeGroup(db, [D, 'claude:other'], 'Other', 150)
    ungroup(db, g.id, 200)
    expect(groupRow(g.id)).toEqual({ label: 'Billing', created_at: 100, dissolved_at: 200 })
    expect(boardLayout(db)).toEqual({ groups: [other], groupOf: { [D]: other.id, 'claude:other': other.id }, pinned: [] })
    // Ungrouping again keeps the first dissolve time; an unknown group throws.
    ungroup(db, g.id, 300)
    expect(groupRow(g.id).dissolved_at).toBe(200)
    expect(() => ungroup(db, 'no-such-group')).toThrow(/Unknown group/)
  })
})

describe('pins', () => {
  it('pins and unpins goal, session and group cards, in pin order', () => {
    const g = makeGroup(db, [A, B], 'Billing')
    setPinned(db, 'goal:g1', true, 100)
    setPinned(db, C, true, 200)
    setPinned(db, `group:${g.id}`, true, 300)
    expect(boardLayout(db).pinned).toEqual(['goal:g1', C, `group:${g.id}`])

    setPinned(db, C, false)
    setPinned(db, 'goal:g1', false)
    expect(boardLayout(db).pinned).toEqual([`group:${g.id}`])
    expect(cardRows()).toEqual([A, B, `group:${g.id}`].sort())
  })

  it('pinning a pinned card keeps its place', () => {
    setPinned(db, A, true, 100)
    setPinned(db, B, true, 200)
    setPinned(db, A, true, 300)
    expect(boardLayout(db).pinned).toEqual([A, B])
    expect(db.prepare('SELECT pinned_at, pin_position FROM board_cards WHERE card_key = ?').get(A)).toEqual({ pinned_at: 100, pin_position: 1 })
  })

  it('a new pin goes last by position, not by time; unpinning clears its place, so pinning again goes last', () => {
    setPinned(db, A, true, 300)
    setPinned(db, B, true, 100)
    setPinned(db, C, true, 200)
    expect(boardLayout(db).pinned).toEqual([A, B, C])
    setPinned(db, A, false)
    expect(db.prepare('SELECT pin_position FROM board_cards WHERE card_key = ?').get(A)).toBeUndefined()
    setPinned(db, A, true, 50)
    expect(boardLayout(db).pinned).toEqual([B, C, A])
  })

  const positions = () =>
    (db.prepare('SELECT card_key, pin_position FROM board_cards WHERE pinned_at IS NOT NULL ORDER BY pin_position').all() as {
      card_key: string
      pin_position: number
    }[]).map((r) => [r.card_key, r.pin_position])

  it('moves a pin to just before another, renumbering every pin from 1; a new pin then goes after them', () => {
    setPinned(db, A, true)
    setPinned(db, B, true)
    setPinned(db, 'goal:g1', true)
    movePin(db, 'goal:g1', A)
    expect(boardLayout(db).pinned).toEqual(['goal:g1', A, B])
    expect(positions()).toEqual([['goal:g1', 1], [A, 2], [B, 3]])
    movePin(db, A, 'goal:g1')
    expect(boardLayout(db).pinned).toEqual([A, 'goal:g1', B])
    setPinned(db, C, true)
    expect(boardLayout(db).pinned).toEqual([A, 'goal:g1', B, C])
    expect(positions()).toEqual([[A, 1], ['goal:g1', 2], [B, 3], [C, 4]])
  })

  it('moves a pin to the end of the pinned tabs when beforeKey is null', () => {
    setPinned(db, A, true)
    setPinned(db, B, true)
    setPinned(db, C, true)
    movePin(db, A, null)
    expect(boardLayout(db).pinned).toEqual([B, C, A])
    expect(positions()).toEqual([[B, 1], [C, 2], [A, 3]])
    movePin(db, A, null)
    expect(boardLayout(db).pinned).toEqual([B, C, A])
  })

  it('renumbers positions left with gaps by unpinning', () => {
    setPinned(db, A, true)
    setPinned(db, B, true)
    setPinned(db, C, true)
    setPinned(db, B, false)
    movePin(db, C, A)
    expect(positions()).toEqual([[C, 1], [A, 2]])
  })

  it('moving a pin before itself changes nothing', () => {
    setPinned(db, A, true)
    setPinned(db, B, true)
    setPinned(db, C, true)
    setPinned(db, B, false)
    movePin(db, A, A)
    // Not even renumbered: C keeps the gap B left.
    expect(positions()).toEqual([[A, 1], [C, 3]])
  })

  it('refuses a key or beforeKey that is unknown or not pinned, changing nothing', () => {
    setPinned(db, A, true)
    setPinned(db, B, true)
    makeGroup(db, [C, D], 'Billing')
    expect(() => movePin(db, C, A)).toThrow(`${C} is not pinned`)
    expect(() => movePin(db, A, C)).toThrow(`${C} is not pinned`)
    expect(() => movePin(db, 'goal:nope', null)).toThrow('goal:nope is not pinned')
    expect(() => movePin(db, B, 'goal:nope')).toThrow('goal:nope is not pinned')
    expect(() => movePin(db, 'goal:nope', 'goal:nope')).toThrow('goal:nope is not pinned')
    expect(positions()).toEqual([[A, 1], [B, 2]])
    expect(cardRows()).toEqual([A, B, C, D].sort())
  })

  it('a card pinned before it is grouped hands its pin to the group, and leaving does not bring it back', () => {
    setPinned(db, A, true)
    const g = makeGroup(db, [A, B, C], 'Billing')
    expect(boardLayout(db)).toEqual({ groups: [g], groupOf: { [A]: g.id, [B]: g.id, [C]: g.id }, pinned: [`group:${g.id}`] })
    leaveGroup(db, A)
    expect(boardLayout(db)).toEqual({ groups: [g], groupOf: { [B]: g.id, [C]: g.id }, pinned: [`group:${g.id}`] })
    expect(cardRows()).toEqual([B, C, `group:${g.id}`].sort())
  })

  it("a new group takes the joining cards' first pin in tab order, at that pin's place and time", () => {
    setPinned(db, 'goal:g1', true, 100)
    setPinned(db, B, true, 200)
    setPinned(db, 'goal:g2', true, 300)
    setPinned(db, A, true, 400)
    const g = makeGroup(db, [A, B], 'Billing')
    expect(boardLayout(db).pinned).toEqual(['goal:g1', `group:${g.id}`, 'goal:g2'])
    expect(positions()).toEqual([['goal:g1', 1], [`group:${g.id}`, 2], ['goal:g2', 3]])
    expect(db.prepare('SELECT pinned_at FROM board_cards WHERE card_key = ?').get(`group:${g.id}`)).toEqual({ pinned_at: 200 })
  })

  it('a pinned card joining a group loses its pin to it; a pinned group keeps its own place', () => {
    const g = makeGroup(db, [A, B], 'Billing')
    setPinned(db, C, true)
    joinGroup(db, C, g.id)
    expect(boardLayout(db).pinned).toEqual([`group:${g.id}`])

    setPinned(db, D, true)
    movePin(db, D, `group:${g.id}`)
    joinGroup(db, D, g.id)
    expect(boardLayout(db).pinned).toEqual([`group:${g.id}`])
    expect(positions()).toEqual([[`group:${g.id}`, 2]])
  })

  it('a pinned card moving from one group to another takes nothing with it; its old pin stays with its first group', () => {
    setPinned(db, A, true)
    const first = makeGroup(db, [A, B, C], 'First')
    const second = makeGroup(db, ['claude:x', 'claude:y'], 'Second')
    joinGroup(db, A, second.id)
    expect(boardLayout(db)).toMatchObject({ groupOf: { [A]: second.id, [B]: first.id, [C]: first.id }, pinned: [`group:${first.id}`] })
  })

  it('a pinned group dissolving does not give its members their old pins back', () => {
    setPinned(db, A, true)
    const g = makeGroup(db, [A, B], 'Billing')
    leaveGroup(db, B)
    expect(boardLayout(db)).toEqual({ groups: [], groupOf: {}, pinned: [] })
    expect(cardRows()).toEqual([])
    expect(groupRow(g.id).dissolved_at).not.toBeNull()
  })

  it("a group's pin goes when it dissolves; pinning a dissolved or unknown group throws", () => {
    const g = makeGroup(db, [A, B], 'Billing')
    setPinned(db, `group:${g.id}`, true)
    leaveGroup(db, A)
    expect(boardLayout(db).pinned).toEqual([])
    expect(() => setPinned(db, `group:${g.id}`, true)).toThrow('That group is dissolved')
    expect(() => setPinned(db, 'group:no-such-group', true)).toThrow(/Unknown group/)
    expect(cardRows()).toEqual([])
  })
})

describe('rekeying a card', () => {
  it("keeps the pin's place in the tab order", () => {
    setPinned(db, A, true)
    setPinned(db, D, true)
    setPinned(db, B, true)
    rekeyCard(db, D, C)
    expect(boardLayout(db).pinned).toEqual([A, C, B])
  })

  it('moves the group from the old key to the new one', () => {
    const g = makeGroup(db, [D, A], 'Billing')
    rekeyCard(db, D, C)
    expect(boardLayout(db)).toEqual({ groups: [g], groupOf: { [A]: g.id, [C]: g.id }, pinned: [] })
    expect(cardRows()).toEqual([A, C].sort())
  })

  it('does nothing for a key with nothing stored, or the same key, and says so', () => {
    const g = makeGroup(db, [A, B], 'Billing')
    expect(rekeyCard(db, D, C)).toBe(false)
    expect(rekeyCard(db, A, A)).toBe(false)
    expect(boardLayout(db).groupOf).toEqual({ [A]: g.id, [B]: g.id })
    expect(rekeyCard(db, A, D)).toBe(true)
  })

  it("the old key's group wins; the new key's old group dissolves when left with one", () => {
    const first = makeGroup(db, [D, A], 'First', 100)
    const second = makeGroup(db, [C, B], 'Second', 200)
    rekeyCard(db, D, C, 300)
    expect(boardLayout(db)).toEqual({ groups: [first], groupOf: { [A]: first.id, [C]: first.id }, pinned: [] })
    expect(groupRow(second.id).dissolved_at).toBe(300)
  })

  it('a pinned run rekeyed onto a grouped key hands its pin to the group, keeping its place in the tab order', () => {
    setPinned(db, 'goal:g1', true)
    setPinned(db, D, true)
    setPinned(db, 'goal:g2', true)
    const g = makeGroup(db, [C, A], 'Billing')
    rekeyCard(db, D, C)
    expect(boardLayout(db)).toEqual({ groups: [g], groupOf: { [A]: g.id, [C]: g.id }, pinned: ['goal:g1', `group:${g.id}`, 'goal:g2'] })
    // A group already pinned keeps its own pin and place; the member's pin goes.
    const h = makeGroup(db, [B, 'claude:00000000-0000-4000-8000-0000000000e5'], 'Pinned')
    setPinned(db, `group:${h.id}`, true)
    setPinned(db, D, true)
    rekeyCard(db, D, B)
    expect(boardLayout(db).pinned).toEqual(['goal:g1', `group:${g.id}`, 'goal:g2', `group:${h.id}`])
    expect(boardLayout(db).groupOf[B]).toBe(h.id)
  })

  it('a grouped run rekeyed onto a pinned key hands that pin to the group', () => {
    setPinned(db, 'goal:g1', true)
    setPinned(db, C, true)
    const g = makeGroup(db, [D, A], 'Billing')
    rekeyCard(db, D, C)
    expect(boardLayout(db)).toEqual({ groups: [g], groupOf: { [A]: g.id, [C]: g.id }, pinned: ['goal:g1', `group:${g.id}`] })
  })

  it('two keys of one group becoming one key leave it one card short, so it dissolves', () => {
    const g = makeGroup(db, [D, C], 'Billing', 100)
    rekeyCard(db, D, C, 200)
    expect(boardLayout(db).groups).toEqual([])
    expect(groupRow(g.id).dissolved_at).toBe(200)
  })

  it("setting a run's native ref carries its run-keyed group and pin to its provider:ref key", () => {
    const run = looseRun()
    const pinnedRun = looseRun()
    const g = makeGroup(db, [`run:${run.id}`, A], 'Billing')
    setPinned(db, `run:${pinnedRun.id}`, true)
    expect(setNativeRef(db, run.id, '019a0000-0000-7000-8000-00000000beef')).toBe(true)
    expect(setNativeRef(db, pinnedRun.id, '019a0000-0000-7000-8000-00000000cafe')).toBe(true)
    const refKey = 'codex:019a0000-0000-7000-8000-00000000beef'
    const pinnedKey = 'codex:019a0000-0000-7000-8000-00000000cafe'
    expect(boardLayout(db)).toEqual({ groups: [g], groupOf: { [A]: g.id, [refKey]: g.id }, pinned: [pinnedKey] })

    // A fresh start replaces the ref; the card follows it again.
    expect(setNativeRef(db, pinnedRun.id, '019a0000-0000-7000-8000-00000000f00d')).toBe(true)
    expect(boardLayout(db).pinned).toEqual(['codex:019a0000-0000-7000-8000-00000000f00d'])
    expect(setNativeRef(db, run.id, '019a0000-0000-7000-8000-00000000d00d')).toBe(true)
    expect(boardLayout(db).groupOf).toEqual({ [A]: g.id, 'codex:019a0000-0000-7000-8000-00000000d00d': g.id })
  })

  it('setting the ref a run already has writes nothing and moves no card', () => {
    const run = looseRun('claude')
    const ref = '00000000-0000-4000-8000-00000000cafe'
    const refKey = `claude:${ref}`
    expect(setNativeRef(db, run.id, ref)).toBe(false)
    setPinned(db, refKey, true)
    const changes = () => (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
    const before = changes()
    expect(setNativeRef(db, run.id, ref)).toBe(false)
    expect(changes()).toBe(before)
    expect(boardLayout(db).pinned).toEqual([refKey])
  })

  it('setting a ref on an unknown run writes nothing', () => {
    expect(setNativeRef(db, 'no-such-run', 'ref')).toBe(false)
  })
})

describe('a run key the run has outgrown', () => {
  const ref = '019a0000-0000-7000-8000-0000000000e5'
  const refKey = `codex:${ref}`
  /** A goal-less run whose native ref arrived after the renderer read its `run:<id>` key. */
  const rekeyedRun = () => {
    const run = looseRun()
    expect(setNativeRef(db, run.id, ref)).toBe(false)
    return `run:${run.id}`
  }

  it('pins, moves and unpins under the ref key', () => {
    const stale = rekeyedRun()
    setPinned(db, stale, true)
    setPinned(db, A, true)
    expect(boardLayout(db).pinned).toEqual([refKey, A])
    expect(cardRows()).toEqual([A, refKey].sort())
    movePin(db, A, stale)
    expect(boardLayout(db).pinned).toEqual([A, refKey])
    movePin(db, stale, A)
    expect(boardLayout(db).pinned).toEqual([refKey, A])
    setPinned(db, stale, false)
    expect(boardLayout(db).pinned).toEqual([A])
  })

  it('groups, joins and leaves under the ref key', () => {
    const stale = rekeyedRun()
    const g = makeGroup(db, [stale, A], 'Billing')
    expect(boardLayout(db).groupOf).toEqual({ [A]: g.id, [refKey]: g.id })
    expect(cardRows()).toEqual([A, refKey].sort())
    // The stale key and the ref key name one card.
    expect(() => makeGroup(db, [stale, refKey], 'Twice')).toThrow(/at least two distinct/)

    const other = makeGroup(db, [B, C], 'Other')
    joinGroup(db, stale, other.id)
    expect(boardLayout(db).groupOf).toEqual({ [B]: other.id, [C]: other.id, [refKey]: other.id })
    leaveGroup(db, stale)
    expect(boardLayout(db).groupOf).toEqual({ [B]: other.id, [C]: other.id })
    expect(cardRows()).toEqual([B, C].sort())
  })
})

describe('a card that leaves the board for good', () => {
  const goalId = () => createGoal(db, { title: 'Placeholder goal', icon: 'target', color: 'fg-data-blue' }).id
  const outsideSession = (nativeRef: string) =>
    upsertExternalSession(db, { provider: 'claude', nativeRef, folder: null, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
  /** The native ref of a claude session card key. */
  const refOf = (key: string) => key.slice('claude:'.length)
  /** Files the outside session with no provider history, expecting the claim told exactly once. */
  const file = async (id: string, goal: string | null) => {
    let claims = 0
    const run = await fileOutsideSession(db, id, goal, { readHistory: async () => null, onClaimed: () => claims++ })
    expect(claims).toBe(1)
    return run
  }

  it('filed under a goal, an outside session leaves its group, dissolving it under two', async () => {
    const id = outsideSession(refOf(A))
    const g = makeGroup(db, [A, B], 'Billing', 100)
    await file(id, goalId())
    expect(boardLayout(db)).toEqual({ groups: [], groupOf: {}, pinned: [] })
    expect(groupRow(g.id).dissolved_at).not.toBeNull()
    expect(cardRows()).toEqual([])
  })

  it('filed under a goal, a pinned outside session loses its pin', async () => {
    const id = outsideSession(refOf(A))
    setPinned(db, A, true)
    setPinned(db, B, true)
    await file(id, goalId())
    expect(boardLayout(db).pinned).toEqual([B])
  })

  it('filed under a goal with nothing on the board, the claim is still told and no row is written', async () => {
    await file(outsideSession(refOf(A)), goalId())
    expect(cardRows()).toEqual([])
  })

  it('continued as a goal-less run, an outside session keeps its group and pin', async () => {
    const id = outsideSession(refOf(A))
    const g = makeGroup(db, [A, B], 'Billing')
    setPinned(db, C, true)
    const before = boardLayout(db)
    const run = await file(id, null)
    expect(run.goalId).toBeNull()
    expect(boardLayout(db)).toEqual(before)
    expect(before.groupOf[A]).toBe(g.id)

    // Pinned on its own, the goal-less run keeps that pin too.
    const other = 'claude:00000000-0000-4000-8000-0000000000c9'
    setPinned(db, other, true)
    await file(outsideSession(refOf(other)), null)
    expect(boardLayout(db).pinned).toContain(other)
  })

  it('dismissed, an outside session leaves its group and pin; a group of three keeps the other two', () => {
    const g = makeGroup(db, [A, B, C], 'Billing')
    dismissOutsideSession(db, outsideSession(refOf(A)))
    expect(boardLayout(db)).toEqual({ groups: [g], groupOf: { [B]: g.id, [C]: g.id }, pinned: [] })

    const pinnedKey = 'claude:00000000-0000-4000-8000-0000000000f1'
    const pinnedOnly = outsideSession(refOf(pinnedKey))
    setPinned(db, pinnedKey, true)
    dismissOutsideSession(db, pinnedOnly)
    expect(boardLayout(db).pinned).toEqual([])
    // Dismissed already, it changes nothing: a pin made since stays.
    setPinned(db, pinnedKey, true)
    dismissOutsideSession(db, pinnedOnly)
    dismissOutsideSession(db, outsideSession('00000000-0000-4000-8000-0000000000f2'))
    expect(boardLayout(db)).toEqual({ groups: [g], groupOf: { [B]: g.id, [C]: g.id }, pinned: [pinnedKey] })
  })

  it('a goal-less run filed under a goal leaves its group and pin', () => {
    const run = looseRun()
    setNativeRef(db, run.id, '019a0000-0000-7000-8000-0000000000aa')
    const key = 'codex:019a0000-0000-7000-8000-0000000000aa'
    const g = makeGroup(db, [key, A], 'Billing')
    fileLooseRun(db, run.id, goalId())
    expect(boardLayout(db)).toEqual({ groups: [], groupOf: {}, pinned: [] })
    expect(groupRow(g.id).dissolved_at).not.toBeNull()

    const pinnedRun = looseRun('claude')
    setPinned(db, `run:${pinnedRun.id}`, true)
    fileLooseRun(db, pinnedRun.id, goalId())
    expect(cardRows()).toEqual([])
    fileLooseRun(db, looseRun('claude').id, goalId())
    expect(cardRows()).toEqual([])
  })
})
