import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CLOSED_VISIBLE_DAYS, checkDate, checkText, closedThisWeek, kindForState, sectionTodos, stateForClose, undoKind } from '../../src/shared/todos'
import { todo } from '../renderer/helpers'

const originalTz = process.env.TZ
beforeEach(() => {
  process.env.TZ = 'America/Los_Angeles'
})
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ
  else process.env.TZ = originalTz
})

describe('shared todo rules', () => {
  it('checkText trims and refuses empty text; checkDate takes YYYY-MM-DD or nothing', () => {
    expect(checkText('  Call the vendor ')).toBe('Call the vendor')
    expect(() => checkText('   ')).toThrow('A todo needs text')
    expect(checkDate('2026-12-04')).toBe('2026-12-04')
    expect(checkDate(null)).toBeNull()
    expect(checkDate(undefined)).toBeNull()
    expect(() => checkDate('tomorrow')).toThrow(/Invalid date/)
    expect(() => checkDate('2026-13-45')).toThrow(/Invalid date/)
  })

  it('closedThisWeek counts the last seven local days, today included', () => {
    expect(CLOSED_VISIBLE_DAYS).toBe(7)
    // 00:30 Nov 24 in Los Angeles is 08:30 UTC.
    expect(closedThisWeek('2026-11-24T08:30:00.000Z', '2026-11-30')).toBe(true)
    expect(closedThisWeek('2026-11-24T08:30:00.000Z', '2026-12-01')).toBe(false)
    // 23:30 Nov 23 local is Nov 24 in UTC, but the local day decides.
    expect(closedThisWeek('2026-11-24T07:30:00.000Z', '2026-11-30')).toBe(false)
  })

  it('sectionTodos: due oldest first, open newest first, done newest closed first', () => {
    const today = '2026-11-30'
    const todos = [
      todo({ id: 'later', text: 'Later', dueOn: '2026-12-05', createdAt: '2026-11-20T10:00:00.000Z' }),
      todo({ id: 'today-new', text: 'Today, added later', dueOn: today, createdAt: '2026-11-29T10:00:00.000Z' }),
      todo({ id: 'today-old', text: 'Today, added first', dueOn: today, createdAt: '2026-11-28T10:00:00.000Z' }),
      todo({ id: 'overdue', text: 'Overdue', dueOn: '2026-11-27' }),
      todo({ id: 'none', text: 'No date', createdAt: '2026-11-29T12:00:00.000Z' }),
      todo({ id: 'done-old', text: 'Done Tuesday', state: 'done', closedAt: '2026-11-25T18:00:00.000Z' }),
      todo({ id: 'dismissed', text: 'Dismissed today', state: 'dismissed', closedAt: '2026-11-30T18:00:00.000Z' }),
      todo({ id: 'stale', text: 'Done long ago', state: 'done', closedAt: '2026-11-10T18:00:00.000Z' }),
      todo({ id: 'overdue-done', text: 'Overdue but done', state: 'done', dueOn: '2026-11-01', closedAt: '2026-11-29T18:00:00.000Z' }),
    ]
    const ids = (list: { id: string }[]) => list.map((t) => t.id)
    const s = sectionTodos(todos, today)
    expect(ids(s.due)).toEqual(['overdue', 'today-old', 'today-new'])
    expect(ids(s.open)).toEqual(['none', 'later'])
    expect(ids(s.done)).toEqual(['dismissed', 'overdue-done', 'done-old'])
  })

  it('maps states to event kinds, and says what an undo records', () => {
    expect([kindForState('open'), kindForState('done'), kindForState('dismissed')]).toEqual(['reopened', 'closed', 'dismissed'])
    expect([stateForClose('closed'), stateForClose('dismissed')]).toEqual(['done', 'dismissed'])
    const open = { state: 'open' as const, deleted: false }
    expect(undoKind(open, { state: 'open', deleted: true })).toBe('dismissed')
    expect(undoKind({ state: 'done', deleted: false }, open)).toBe('reopened')
    expect(undoKind(open, { state: 'done', deleted: false })).toBe('closed')
    expect(undoKind(open, open)).toBe('edited')
    // Bringing a deleted todo back is an edit unless its state changes too.
    expect(undoKind({ state: 'open', deleted: true }, open)).toBe('edited')
  })
})
