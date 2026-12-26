import { describe, expect, it } from 'vitest'
import { arrangeBoard, boardCardKey, byBandThenNewest, checkGroupLabel, EMPTY_LAYOUT, fitGroupLabel, GROUP_LABEL_MAX, groupCardKey, pinnedOnBoard, oneRowPerCard, parseCardKey, patchSteadyCards, sessionToOpen, steadyOrder } from '../../src/shared/board'
import type { BoardCard } from '../../src/shared/board'
import { PREVIOUS_MS, RECENT_MS, sessionFamilies, sessionPlacement } from '../../src/shared/outside'
import type { BoardLayout, OutsideRow } from '../../src/shared/types'
import { fakeJobs } from '../fakeJobs'
import { outsideRow } from '../renderer/helpers'

const NOW = Date.parse('2026-12-01T12:00:00Z')
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString()
const row = (id: string, over: Partial<OutsideRow> = {}): OutsideRow =>
  outsideRow({ id, title: id, lastActivityAt: at(60_000), recordActivityAt: at(60_000), seenAt: at(0), cardKey: `claude:${id}`, ...over })
const layout = (over: Partial<BoardLayout> = {}): BoardLayout => ({ ...EMPTY_LAYOUT, ...over })
/** One group `g` of the given session ids, labelled "Ops". */
const grouped = (ids: string[], over: Partial<BoardLayout> = {}) =>
  layout({ groups: [{ id: 'g', label: 'Ops' }], groupOf: Object.fromEntries(ids.map((id) => [`claude:${id}`, 'g'])), ...over })
/** The board's cards as App builds them: one row per card, folded into families, arranged. */
const arrange = (rows: OutsideRow[], l: BoardLayout) => arrangeBoard(sessionFamilies(oneRowPerCard(rows), NOW, pinnedOnBoard(l)), l)
const groupCard = (cards: BoardCard[]) => {
  const card = cards.find((c) => c.kind === 'group')
  if (card?.kind !== 'group') throw new Error('no group card')
  return card
}

describe("the dot's card", () => {
  const dot = (over: Partial<OutsideRow> = {}) => row('mira', { provider: 'dot', cardKey: 'dot:room', ...over })
  const stale = { lastActivityAt: at(5 * RECENT_MS), recordActivityAt: at(5 * RECENT_MS) }
  const keys = (cards: BoardCard[], column: string) => cards.filter((c) => c.column === column).map((c) => c.key)

  it('leads its column, before pinned cards and newer ones; leads Working instead while it works', () => {
    const others = [row('newer', { lastActivityAt: at(1_000), recordActivityAt: at(1_000) }), row('pinned')]
    const l = layout({ pinned: ['claude:pinned'] })
    const idle = arrange([...others, dot(stale)], l)
    expect(keys(idle, 'recent')).toEqual(['dot:room', 'claude:pinned', 'claude:newer'])
    expect(idle.filter((c) => c.lead).map((c) => c.key)).toEqual(['dot:room'])
    const working = arrange([...others, row('busy', { lastTurn: 'in_progress', processRunning: true }), dot({ lastTurn: 'in_progress', processRunning: true })], l)
    expect(keys(working, 'working')).toEqual(['dot:room', 'claude:busy'])
    expect(keys(working, 'recent')).toEqual(['claude:pinned', 'claude:newer'])
  })

  it('leads on its own card even when a group named it before: the group keeps its other members', () => {
    const l = layout({ groups: [{ id: 'g', label: 'Ops' }], groupOf: { 'dot:room': 'g', 'claude:a': 'g', 'claude:b': 'g' } })
    const cards = arrange([row('a'), row('b'), dot()], l)
    expect(keys(cards, 'recent')).toEqual(['dot:room', 'group:g'])
    expect(groupCard(cards).members.map((m) => m.row.cardKey)).toEqual(['claude:a', 'claude:b'])
    // Its pin is its own card's, not the group's: the thread, the board and the top strip agree.
    expect(boardCardKey(l, 'dot:room')).toBe('dot:room')
    expect(pinnedOnBoard(layout({ ...l, pinned: ['group:g'] }))(dot())).toBe(false)
  })

  it('stays first when steadyOrder holds a column shown before it arrived', () => {
    const l = layout({ pinned: ['claude:pinned'] })
    const before = arrange([row('pinned'), row('other')], l)
    const after = steadyOrder(before, arrange([row('pinned'), row('other'), dot(stale)], l))
    expect(keys(after, 'recent')).toEqual(['dot:room', 'claude:pinned', 'claude:other'])
  })

  it('byBandThenNewest ranks by band: the leading card, then pinned, then newest', () => {
    const cards = [{ pinned: false, at: 3 }, { pinned: true, at: 1 }, { pinned: false, at: 0, lead: true as const }, { pinned: false, at: 2 }]
    expect([...cards].sort(byBandThenNewest).map((c) => c.at)).toEqual([0, 1, 3, 2])
  })
})

describe('parseCardKey', () => {
  it('reads each kind of card key', () => {
    // A key whose prefix is no card kind names no card.
    expect(parseCardKey('nope:g1')).toBeNull()
    expect(parseCardKey('group:x')).toEqual({ kind: 'group', groupId: 'x' })
    expect(parseCardKey('run:r1')).toEqual({ kind: 'run', runId: 'r1' })
    expect(parseCardKey('codex:019a')).toEqual({ kind: 'session', provider: 'codex', nativeRef: '019a' })
    expect(parseCardKey('folder:x')).toBeNull()
  })

  it('refuses a key with any JS line terminator in it', () => {
    for (const end of ['\n', '\r', '\u2028', '\u2029']) {
      expect(parseCardKey(`group:${end}`)).toBeNull()
      expect(parseCardKey(`group:a${end}b`)).toBeNull()
      expect(parseCardKey(`claude:ref${end}`)).toBeNull()
      expect(parseCardKey(`${end}group:x`)).toBeNull()
    }
  })
})

describe('sessionPlacement and sessionFamilies place a pinned row', () => {
  const ancient = { lastActivityAt: at(PREVIOUS_MS + 1), recordActivityAt: at(PREVIOUS_MS + 1), seenAt: null }

  it('a pinned row never sits in Previous work: quiet past 30 days, past a day, or marked done, it is in Recent', () => {
    // Past 30 days: unpinned it leaves the board; pinned it is in Recent, unseen as it was.
    expect(sessionPlacement(row('a', ancient), NOW)).toBeNull()
    expect(sessionPlacement(row('a', ancient), NOW, true)).toEqual({ column: 'recent', unseen: true, done: false, background: 0 })
    // Quiet past a day: Previous work unpinned, Recent pinned.
    const stale = { lastActivityAt: at(2 * RECENT_MS), recordActivityAt: at(2 * RECENT_MS) }
    expect(sessionPlacement(row('a', stale), NOW)).toMatchObject({ column: 'previous', done: false })
    expect(sessionPlacement(row('a', stale), NOW, true)).toMatchObject({ column: 'recent', done: false })
    // Marked done: Previous work unpinned; pinned it stays in Recent, still reading done, at any age.
    const done = { markedDoneAt: at(0) }
    expect(sessionPlacement(row('a', done), NOW)).toEqual({ column: 'previous', unseen: false, done: true, background: 0 })
    expect(sessionPlacement(row('a', done), NOW, true)).toEqual({ column: 'recent', unseen: false, done: true, background: 0 })
    expect(sessionPlacement(row('a', { ...ancient, markedDoneAt: at(PREVIOUS_MS) }), NOW, true)).toMatchObject({ column: 'recent', done: true })
    // Pinned changes nothing for a row working or waiting on Chad.
    for (const over of [{ needsYou: true }, { lastTurn: 'in_progress' as const, processRunning: true }]) {
      expect(sessionPlacement(row('a', over), NOW, true)).toEqual(sessionPlacement(row('a', over), NOW))
    }
    expect(sessionPlacement(row('a'), NOW, true)).toEqual(sessionPlacement(row('a'), NOW))
  })

  it('a card in a pinned group, or pinned itself, sits in Recent on the board, and in Previous work once unpinned', () => {
    const stale = { lastActivityAt: at(2 * RECENT_MS), recordActivityAt: at(2 * RECENT_MS) }
    const rows = [row('m1', stale), row('m2', { ...stale, markedDoneAt: at(0) }), row('solo', { markedDoneAt: at(0) })]
    const columns = (l: BoardLayout) => Object.fromEntries(arrange(rows, l).map((c) => [c.key, c.column]))
    expect(columns(grouped(['m1', 'm2'], { pinned: [groupCardKey('g'), 'claude:solo'] }))).toEqual({ 'group:g': 'recent', 'claude:solo': 'recent' })
    expect(columns(grouped(['m1', 'm2']))).toEqual({ 'group:g': 'previous', 'claude:solo': 'previous' })
  })

  it('sessionFamilies keeps past 30 days only the rows pinned holds', () => {
    const rows = [row('old', ancient), row('older', ancient), row('new')]
    expect(sessionFamilies(rows, NOW).map((f) => f.row.id)).toEqual(['new'])
    expect(sessionFamilies(rows, NOW, (r) => r.id === 'old').map((f) => f.row.id).sort()).toEqual(['new', 'old'])
  })

  it('boardCardKey is the group card for a grouped session, else the session card', () => {
    const l = grouped(['m1'], { groupOf: { 'claude:m1': 'g', 'claude:m2': 'gone' } })
    expect(boardCardKey(l, 'claude:m1')).toBe(groupCardKey('g'))
    expect(boardCardKey(l, 'claude:m2')).toBe('claude:m2')
    expect(boardCardKey(l, 'claude:solo')).toBe('claude:solo')
  })

  it('pinnedOnBoard holds a pinned session and every session in a pinned group', () => {
    const pinned = pinnedOnBoard(grouped(['m1', 'm2'], { pinned: ['claude:solo', groupCardKey('g')] }))
    expect(['solo', 'm1', 'm2', 'other'].map((id) => pinned(row(id)))).toEqual([true, true, true, false])
    // A group that no longer exists keeps nothing.
    expect(pinnedOnBoard(layout({ groupOf: { 'claude:m1': 'gone' }, pinned: [groupCardKey('gone')] }))(row('m1'))).toBe(false)
  })
})

describe('arrangeBoard', () => {
  it('puts grouped sessions on one group card and the rest on their own cards', () => {
    const cards = arrange([row('a'), row('b'), row('c')], grouped(['a', 'b']))
    expect(cards.map((c) => c.key).sort()).toEqual(['claude:c', groupCardKey('g')].sort())
    const g = groupCard(cards)
    expect(g.group).toEqual({ id: 'g', label: 'Ops' })
    expect(g.members.map((m) => m.row.id).sort()).toEqual(['a', 'b'])
  })

  it('lifts a group to its most pressing member: Needs you, then Working, then Recent, then Previous', () => {
    const old = { lastActivityAt: at(RECENT_MS + 1), recordActivityAt: at(RECENT_MS + 1) }
    const column = (rows: OutsideRow[]) => groupCard(arrange(rows, grouped(['a', 'b', 'c']))).column
    expect(column([row('a', old), row('b', { needsYou: true }), row('c', { lastTurn: 'in_progress' })])).toBe('needs_you')
    expect(column([row('a', old), row('b'), row('c', { lastTurn: 'in_progress' })])).toBe('working')
    expect(column([row('a', old), row('b'), row('c', old)])).toBe('recent')
    expect(column([row('a', old), row('b', old), row('c', old)])).toBe('previous')
  })

  it('a group is Working only while a member works live, and in background only when every working member is, jobs summed and named', () => {
    const stopped = { lastTurn: 'in_progress' as const, recordActivityAt: at(45 * 60_000) }
    const named = (n: number, name: string) => ({ jobs: fakeJobs(n).map((j) => ({ ...j, name })) })
    // Members whose turns went silent stopped: the group is not Working.
    expect(groupCard(arrange([row('a', stopped), row('b', stopped)], grouped(['a', 'b'])))).toMatchObject({ column: 'recent' })
    expect(groupCard(arrange([row('a', stopped), row('b', { lastTurn: 'in_progress' })], grouped(['a', 'b'])))).toMatchObject({ column: 'working', background: 0 })
    const bg = groupCard(arrange([row('a', named(1, 'suite')), row('b', named(2, 'review'))], grouped(['a', 'b'])))
    expect(bg).toMatchObject({ column: 'working', background: 3 })
    expect([...bg.jobs!].sort()).toEqual(['review', 'review', 'suite'])
    expect(groupCard(arrange([row('a', named(1, 'suite')), row('b', { lastTurn: 'in_progress' })], grouped(['a', 'b'])))).toMatchObject({ background: 0 })
  })

  it('a group is unseen when a member in its column is, and sits at its newest member activity', () => {
    const g = groupCard(arrange([row('a', { seenAt: null, recordActivityAt: at(5_000), lastActivityAt: at(5_000) }), row('b')], grouped(['a', 'b'])))
    expect(g).toMatchObject({ column: 'recent', unseen: true, at: NOW - 5_000 })
    expect(g.members.map((m) => m.row.id)).toEqual(['a', 'b'])
  })

  it("names the session waiting on Chad: the member itself, or that member's side session", () => {
    const own = groupCard(arrange([row('a', { needsYou: true }), row('b')], grouped(['a', 'b'])))
    expect(own.waitingOn?.id).toBe('a')
    const side = groupCard(arrange([row('a'), row('a1', { parentId: 'a', needsYou: true }), row('b')], grouped(['a', 'b'])))
    expect(side).toMatchObject({ column: 'needs_you' })
    expect(side.waitingOn?.id).toBe('a1')
    expect(groupCard(arrange([row('a'), row('b')], grouped(['a', 'b']))).waitingOn).toBeNull()
  })

  it('a group in Needs you takes the reason of the member it opens, and a session card keeps its own', () => {
    // `a` is newer and asked in text; the older `b` holds an approval: the more explicit reason wins the chip and the click.
    const rows = [
      row('a', { needsYou: true, waitingReason: 'text', lastActivityAt: at(1_000), recordActivityAt: at(1_000) }),
      row('b', { needsYou: true, waitingReason: 'approval' }),
    ]
    const g = groupCard(arrange(rows, grouped(['a', 'b'])))
    expect(g.members.map((m) => m.row.id)).toEqual(['a', 'b'])
    expect(g).toMatchObject({ column: 'needs_you', reason: 'approval' })
    expect(g.waitingOn?.id).toBe('b')
    expect(sessionToOpen(g)?.id).toBe('b')
    // Equally explicit: the newest member. A member with no known reason (Claude desktop's flag) comes after one with a reason.
    const tie = groupCard(arrange([row('a', { needsYou: true, waitingReason: 'question', lastActivityAt: at(1_000), recordActivityAt: at(1_000) }), row('b', { needsYou: true, waitingReason: 'question' })], grouped(['a', 'b'])))
    expect(tie.waitingOn?.id).toBe('a')
    const flagOnly = groupCard(arrange([row('a', { needsYou: true, lastActivityAt: at(1_000), recordActivityAt: at(1_000) }), row('b', { needsYou: true, waitingReason: 'text' })], grouped(['a', 'b'])))
    expect(flagOnly).toMatchObject({ reason: 'text', waitingOn: { id: 'b' } })
    // Through a side session: an older member's side session holding an approval beats a newer member's question.
    const deep = groupCard(
      arrange(
        [row('a', { needsYou: true, waitingReason: 'question', lastActivityAt: at(1_000), recordActivityAt: at(1_000) }), row('b'), row('b1', { parentId: 'b', needsYou: true, waitingReason: 'approval' })],
        grouped(['a', 'b']),
      ),
    )
    expect(deep).toMatchObject({ reason: 'approval', waitingOn: { id: 'b1' } })
    // Through a member's side session.
    const side = groupCard(arrange([row('a'), row('a1', { parentId: 'a', needsYou: true, waitingReason: 'question' }), row('b')], grouped(['a', 'b'])))
    expect(side).toMatchObject({ column: 'needs_you', reason: 'question' })
    // Not in Needs you: no reason.
    expect(groupCard(arrange([row('a', { lastTurn: 'in_progress' }), row('b')], grouped(['a', 'b'])))).not.toHaveProperty('reason')
    const cards = arrange([row('s', { needsYou: true, waitingReason: 'approval' })], layout())
    expect(cards.find((c) => c.kind === 'session')).toMatchObject({ column: 'needs_you', reason: 'approval' })
  })

  it('flags pinned session and group cards by their keys; a pinned key that names no card makes no card', () => {
    const cards = arrange([row('a'), row('b'), row('c'), row('d')], grouped(['a', 'b'], { pinned: ['nope:x', 'claude:c', groupCardKey('g')] }))
    expect(Object.fromEntries(cards.map((c) => [c.key, c.pinned]))).toEqual({
      'claude:c': true,
      'claude:d': false,
      [groupCardKey('g')]: true,
    })
  })

  it('leaves out a group with no member on the board, and one that is not in the layout', () => {
    expect(arrange([row('c')], grouped(['a', 'b'])).map((c) => c.kind)).toEqual(['session'])
    // A membership naming a dissolved group: the session is on its own card.
    expect(arrange([row('a')], layout({ groupOf: { 'claude:a': 'gone' } })).map((c) => c.key)).toEqual(['claude:a'])
  })

  it('never makes a side session a member, even when its key is stored in a group', () => {
    const cards = arrange([row('p'), row('c', { parentId: 'p' }), row('b')], grouped(['c', 'b']))
    const g = groupCard(cards)
    expect(g.members.map((m) => m.row.id)).toEqual(['b'])
    const parent = cards.find((c) => c.key === 'claude:p')
    expect(parent?.kind === 'session' && parent.family.children.map((ch) => ch.row.id)).toEqual(['c'])
  })

  it('places a group by the families it is given, so a host filter lists and lifts only matching members', () => {
    const rows = [row('a'), row('b', { provider: 'codex', cardKey: 'claude:b', needsYou: true })]
    const families = sessionFamilies(rows, NOW)
    const all = groupCard(arrangeBoard(families, grouped(['a', 'b'])))
    expect(all).toMatchObject({ column: 'needs_you' })
    const claudeOnly = groupCard(arrangeBoard(families.filter((f) => f.row.provider === 'claude'), grouped(['a', 'b'])))
    expect(claudeOnly.members.map((m) => m.row.id)).toEqual(['a'])
    expect(claudeOnly).toMatchObject({ column: 'recent', waitingOn: null })
  })

  it('makes one card of an outside row and the run it became while both list under one key, the run\'s', () => {
    for (const order of ['outside first', 'run first']) {
      const outsideRow = row('o', { cardKey: 'claude:native-o' })
      const runRow = row('r', { kind: 'run', cardKey: 'claude:native-o' })
      const cards = arrange(order === 'outside first' ? [outsideRow, runRow, row('c')] : [runRow, outsideRow, row('c')], layout())
      expect(cards.map((c) => c.key).sort()).toEqual(['claude:c', 'claude:native-o'])
      const card = cards.find((c) => c.key === 'claude:native-o')
      expect(card?.kind === 'session' && card.family.row.id).toBe('r')
    }
    // In a group, it is one member: the run.
    const g = groupCard(arrange([row('o', { cardKey: 'claude:a' }), row('r', { kind: 'run', cardKey: 'claude:a' }), row('b')], grouped(['a', 'b'])))
    expect(g.members.map((m) => m.row.id).sort()).toEqual(['b', 'r'])
  })

  it('a side session whose parent is the outside row a run replaced stays on the run\'s card, still waiting on Chad', () => {
    for (const order of ['outside first', 'run first']) {
      const outsideRow = row('o', { cardKey: 'claude:native-o' })
      const runRow = row('r', { kind: 'run', cardKey: 'claude:native-o' })
      const child = row('kid', { parentId: 'o', needsYou: true })
      const rows = order === 'outside first' ? [outsideRow, child, runRow] : [runRow, child, outsideRow]
      const cards = arrange(rows, layout())
      expect(cards.map((c) => c.key)).toEqual(['claude:native-o'])
      const card = cards[0]!
      if (card.kind !== 'session') throw new Error('no session card')
      expect(card.family.row.id).toBe('r')
      expect(card.family.children.map((c) => c.row.id)).toEqual(['kid'])
      expect(card.family.waitingOn?.id).toBe('kid')
      expect(card.column).toBe('needs_you')
    }
    // Rows with a key each pass through as they are.
    const rows = [row('a'), row('b', { parentId: 'a' })]
    expect(oneRowPerCard(rows)).toBe(rows)
  })

  it('sorts pinned cards first, then newest activity, pinned among themselves too', () => {
    const cards = arrange(
      [row('old', { recordActivityAt: at(600_000) }), row('new', { recordActivityAt: at(1_000) }), row('pinOld', { recordActivityAt: at(900_000) }), row('pinNew', { recordActivityAt: at(300_000) })],
      layout({ pinned: ['claude:pinOld', 'claude:pinNew'] }),
    )
    expect(cards.map((c) => c.key)).toEqual(['claude:pinNew', 'claude:pinOld', 'claude:new', 'claude:old'])
    expect(byBandThenNewest({ pinned: false, at: 2 }, { pinned: true, at: 1 })).toBeGreaterThan(0)
  })
})

describe('steadyOrder', () => {
  const working = (id: string, msAgo: number, over: Partial<OutsideRow> = {}) => row(id, { lastTurn: 'in_progress', recordActivityAt: at(msAgo), lastActivityAt: at(msAgo), ...over })
  const keys = (cards: BoardCard[]) => cards.map((c) => c.key)
  const working3 = [working('a', 1_000), working('b', 2_000), working('c', 3_000)]

  it('reorders Previous work when only the tie breaker changes', () => {
    const previous = (id: string, ago: number) =>
      row(id, { lastActivityAt: at(RECENT_MS + ago), recordActivityAt: at(RECENT_MS + 60_000) })
    const a = previous('a', 2000)
    const shown = steadyOrder([], arrange([a, previous('b', 3000)], EMPTY_LAYOUT))
    const updated = sessionFamilies([previous('b', 1000), a], NOW)
    expect(keys(shown)).toEqual(['claude:a', 'claude:b'])
    expect(keys(steadyOrder(shown, arrangeBoard(updated, EMPTY_LAYOUT)))).toEqual(['claude:b', 'claude:a'])
    expect(patchSteadyCards(shown, updated)).toBeUndefined()
  })

  it('patches one working family in place and defers membership and rank changes to the full order', () => {
    const families = sessionFamilies(working3, NOW)
    const shown = steadyOrder([], arrangeBoard(families, EMPTY_LAYOUT))
    const [changed] = sessionFamilies([working('c', 10)], NOW)
    const updated = [changed!, ...families.slice(0, 2)]
    const result = patchSteadyCards(shown, updated)!
    expect(result).toEqual(steadyOrder(shown, arrangeBoard(updated, EMPTY_LAYOUT)))
    expect(result.filter((card, index) => card !== shown[index])).toHaveLength(1)
    expect(patchSteadyCards(shown, updated.slice(1))).toBeUndefined()
    expect(patchSteadyCards(shown, [...updated, ...sessionFamilies([working('d', 5)], NOW)])).toBeUndefined()
    expect(patchSteadyCards(shown, sessionFamilies([row('c'), ...working3.slice(0, 2)], NOW))).toBeUndefined()
    const unread = (age: number) => sessionFamilies([row('x', { seenAt: null, recordActivityAt: at(age), lastActivityAt: at(age) })], NOW)
    const first = steadyOrder([], arrangeBoard(unread(3000), EMPTY_LAYOUT))
    expect(patchSteadyCards(first, unread(1000))).toBeUndefined()
  })

  it('with nothing shown yet is arrangeBoard order', () => {
    const cards = arrange(working3, EMPTY_LAYOUT)
    expect(keys(steadyOrder([], cards))).toEqual(keys(cards))
    expect(keys(cards)).toEqual(['claude:a', 'claude:b', 'claude:c'])
  })

  it('keeps cards in place while new activity lands in the same column', () => {
    const shown = steadyOrder([], arrange(working3, EMPTY_LAYOUT))
    // c makes a tool call, then b: by newest activity alone the column would read c, a, b and then b, c, a.
    const afterC = steadyOrder(shown, arrange([working('a', 1_000), working('b', 2_000), working('c', 10)], EMPTY_LAYOUT))
    expect(keys(afterC)).toEqual(['claude:a', 'claude:b', 'claude:c'])
    const afterB = steadyOrder(afterC, arrange([working('a', 1_000), working('b', 5), working('c', 10)], EMPTY_LAYOUT))
    expect(keys(afterB)).toEqual(['claude:a', 'claude:b', 'claude:c'])
    expect(afterB.every((c) => c.column === 'working')).toBe(true)
  })

  it('puts a card that moved column at the top of its new column, and keeps the rest in place', () => {
    const idle = { recordActivityAt: at(60_000), lastActivityAt: at(60_000) }
    const shown = steadyOrder([], arrange([...working3, row('d', idle), row('e', { recordActivityAt: at(90_000), lastActivityAt: at(90_000) })], EMPTY_LAYOUT))
    expect(keys(shown.filter((c) => c.column === 'recent'))).toEqual(['claude:d', 'claude:e'])
    // e starts working (its activity older than a's, yet it arrives on top), and b finishes and goes idle.
    const next = steadyOrder(shown, arrange([working('a', 1_000), row('b', { recordActivityAt: at(500), lastActivityAt: at(500) }), working('c', 3_000), row('d', idle), working('e', 4_000)], EMPTY_LAYOUT))
    expect(keys(next.filter((c) => c.column === 'working'))).toEqual(['claude:e', 'claude:a', 'claude:c'])
    expect(keys(next.filter((c) => c.column === 'recent'))).toEqual(['claude:b', 'claude:d'])
  })

  it('a brand new card arrives at the top of its column, newest first among arrivals', () => {
    const shown = steadyOrder([], arrange(working3, EMPTY_LAYOUT))
    const next = steadyOrder(shown, arrange([...working3, working('old', 9_000), working('new', 8_000)], EMPTY_LAYOUT))
    expect(keys(next)).toEqual(['claude:new', 'claude:old', 'claude:a', 'claude:b', 'claude:c'])
  })

  it('pinning or unpinning moves a card: pinned cards stay first, an arrival tops its band', () => {
    const shown = steadyOrder([], arrange(working3, EMPTY_LAYOUT))
    const pinnedC = steadyOrder(shown, arrange(working3, layout({ pinned: ['claude:c'] })))
    expect(keys(pinnedC)).toEqual(['claude:c', 'claude:a', 'claude:b'])
    // Unpinned again, c arrives at the top of the unpinned cards; then it stays there through new activity elsewhere.
    const unpinned = steadyOrder(pinnedC, arrange(working3, EMPTY_LAYOUT))
    expect(keys(unpinned)).toEqual(['claude:c', 'claude:a', 'claude:b'])
    expect(keys(steadyOrder(unpinned, arrange([working('a', 1), working('b', 2), working('c', 3_000)], EMPTY_LAYOUT)))).toEqual(['claude:c', 'claude:a', 'claude:b'])
  })

  it("holds a group card's members in their rows until a member changes column", () => {
    const members = (cards: BoardCard[]) => groupCard(cards).members.map((m) => m.row.id)
    const ops = grouped(['a', 'b', 'c'])
    const shown = steadyOrder([], arrange(working3, ops))
    expect(members(shown)).toEqual(['a', 'b', 'c'])
    // c makes a tool call: by newest activity alone it would lead the group.
    const afterC = steadyOrder(shown, arrange([working('a', 1_000), working('b', 2_000), working('c', 10)], ops))
    expect(members(afterC)).toEqual(['a', 'b', 'c'])
    // b finishes and goes idle: it changed column, so it moves to the top; a and c keep their order.
    const afterB = steadyOrder(afterC, arrange([working('a', 1_000), row('b', { recordActivityAt: at(500), lastActivityAt: at(500) }), working('c', 10)], ops))
    expect(members(afterB)).toEqual(['b', 'a', 'c'])
    // A member that joins the group arrives at the top too.
    const joined = steadyOrder(afterB, arrange([working('a', 1_000), row('b', { recordActivityAt: at(500), lastActivityAt: at(500) }), working('c', 10), working('d', 9_000)], grouped(['a', 'b', 'c', 'd'])))
    expect(members(joined)).toEqual(['d', 'b', 'a', 'c'])
  })

  it("keeps side sessions newest first on session cards and inside groups", () => {
    const sides = (cards: BoardCard[], key: string) => {
      const card = cards.find((c) => c.key === key)
      if (card?.kind !== 'session') throw new Error(`no session card ${key}`)
      return card.family.children.map((c) => c.row.id)
    }
    const kids = (c2Ago: number, c3: Partial<OutsideRow> = {}) => [working('p', 5_000), working('c1', 1_000, { parentId: 'p' }), working('c2', c2Ago, { parentId: 'p' }), working('c3', 3_000, { parentId: 'p', ...c3 })]
    const shown = steadyOrder([], arrange(kids(2_000), EMPTY_LAYOUT))
    expect(sides(shown, 'claude:p')).toEqual(['c1', 'c2', 'c3'])
    // c2 makes a tool call and leads without changing column.
    const afterC2 = steadyOrder(shown, arrange(kids(10), EMPTY_LAYOUT))
    expect(sides(afterC2, 'claude:p')).toEqual(['c2', 'c1', 'c3'])
    // A change of column alone cannot put an older c3 ahead of it.
    const afterC3 = steadyOrder(afterC2, arrange(kids(10, { lastTurn: undefined, recordActivityAt: at(3_000), lastActivityAt: at(3_000) }), EMPTY_LAYOUT))
    expect(sides(afterC3, 'claude:p')).toEqual(['c2', 'c1', 'c3'])
    // A group member follows the same rule.
    const inGroup = grouped(['p', 'q'])
    const groupShown = steadyOrder([], arrange([...kids(2_000), working('q', 4_000)], inGroup))
    const memberSides = (cards: BoardCard[]) => groupCard(cards).members.find((m) => m.row.id === 'p')!.children.map((c) => c.row.id)
    expect(memberSides(steadyOrder(groupShown, arrange([...kids(10), working('q', 4_000)], inGroup)))).toEqual(['c2', 'c1', 'c3'])
  })

  it('always lists Previous work newest activity first: a card marked done or aged in takes its place by date, not the top', () => {
    const quiet = (id: string, msAgo: number, over: Partial<OutsideRow> = {}) => row(id, { recordActivityAt: at(msAgo), lastActivityAt: at(msAgo), ...over })
    const previous = (cards: BoardCard[]) => keys(cards.filter((c) => c.column === 'previous'))
    const days = (n: number) => n * RECENT_MS
    const base = [quiet('a', days(2)), quiet('b', days(4)), quiet('c', days(6))]
    const shown = steadyOrder([], arrange([...base, quiet('done', 2 * 3_600_000), quiet('aging', RECENT_MS - 1_000)], EMPTY_LAYOUT))
    expect(previous(shown)).toEqual(['claude:a', 'claude:b', 'claude:c'])
    // Chad marks done a card last active 2 hours ago; then one last active a day ago ages in after it. Each sits by its
    // activity, so the newer one stays above the card that arrived later.
    const marked = steadyOrder(shown, arrange([...base, quiet('done', 2 * 3_600_000, { markedDoneAt: at(0) }), quiet('aging', RECENT_MS - 1_000)], EMPTY_LAYOUT))
    const aged = steadyOrder(marked, arrange([...base, quiet('done', 2 * 3_600_000, { markedDoneAt: at(0) }), quiet('aging', RECENT_MS + 1_000)], EMPTY_LAYOUT))
    expect(previous(aged)).toEqual(['claude:done', 'claude:aging', 'claude:a', 'claude:b', 'claude:c'])
    // A group card in Previous work lists its members newest first too.
    const ops = grouped(['a', 'c', 'b'])
    const groupShown = steadyOrder([], arrange([quiet('a', days(2)), quiet('c', days(6))], ops))
    const withB = steadyOrder(groupShown, arrange([quiet('a', days(2)), quiet('b', days(4)), quiet('c', days(6))], ops))
    expect(groupCard(withB).column).toBe('previous')
    expect(groupCard(withB).members.map((m) => m.row.id)).toEqual(['a', 'b', 'c'])
    // A side session marked done sits in Previous work on its own, but its card still works: it keeps its row there.
    const family = (c1Ago: number) => [working('p', 5_000), working('c1', c1Ago, { parentId: 'p' }), quiet('c2', days(3), { parentId: 'p', markedDoneAt: at(0) })]
    const sides = (cards: BoardCard[]) => cards.flatMap((c) => (c.kind === 'session' && c.key === 'claude:p' ? c.family.children.map((k) => k.row.id) : []))
    const familyShown = steadyOrder([], arrange(family(1_000), EMPTY_LAYOUT))
    expect(sides(familyShown)).toEqual(['c1', 'c2'])
    expect(sides(steadyOrder(familyShown, arrange(family(10), EMPTY_LAYOUT)))).toEqual(['c1', 'c2'])
  })

  it('drops a card that left the board, and is stable when shown its own output', () => {
    const shown = steadyOrder([], arrange(working3, EMPTY_LAYOUT))
    const next = steadyOrder(shown, arrange([working('a', 1_000), working('c', 1)], EMPTY_LAYOUT))
    expect(keys(next)).toEqual(['claude:a', 'claude:c'])
    expect(keys(steadyOrder(next, next))).toEqual(keys(next))
  })
})

describe('sessionToOpen', () => {
  it('opens the session that needs Chad: a waiting side session, else the card itself; a group its waiting member', () => {
    const open = (rows: OutsideRow[], l: BoardLayout = EMPTY_LAYOUT) => arrange(rows, l).map((c) => [c.key, sessionToOpen(c)?.id ?? null])
    expect(open([row('p'), row('c', { parentId: 'p', needsYou: true })])).toEqual([['claude:p', 'c']])
    expect(open([row('p'), row('c', { parentId: 'p' })])).toEqual([['claude:p', 'p']])
    expect(open([row('a'), row('b', { needsYou: true })], grouped(['a', 'b']))).toEqual([[groupCardKey('g'), 'b']])
    expect(open([row('a'), row('b')], grouped(['a', 'b']))).toEqual([[groupCardKey('g'), null]])
  })
})

describe('fitGroupLabel', () => {
  it('keeps a label that fits and cuts a longer one to GROUP_LABEL_MAX, which checkGroupLabel then takes', () => {
    expect(fitGroupLabel('Retry logic')).toBe('Retry logic')
    const long = 'x'.repeat(GROUP_LABEL_MAX + 5)
    expect(fitGroupLabel(long)).toBe('x'.repeat(GROUP_LABEL_MAX))
    expect(checkGroupLabel(fitGroupLabel(long))).toHaveLength(GROUP_LABEL_MAX)
  })

  it('never ends in half a surrogate pair: an emoji the limit would split is left out whole', () => {
    const title = `${'x'.repeat(GROUP_LABEL_MAX - 1)}\u{1F680}`
    expect(fitGroupLabel(title)).toBe('x'.repeat(GROUP_LABEL_MAX - 1))
    // One that fits whole is kept.
    expect(fitGroupLabel(`${'x'.repeat(GROUP_LABEL_MAX - 2)}\u{1F680}`)).toBe(`${'x'.repeat(GROUP_LABEL_MAX - 2)}\u{1F680}`)
  })
})
