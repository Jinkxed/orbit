import { describe, expect, it } from 'vitest'
import { withNotices, type ThreadItem } from '../../src/shared/thread'

const notice = (id: string, at: string): Extract<ThreadItem, { kind: 'notice' }> => ({ kind: 'notice', id, text: id, at })

describe('withNotices', () => {
  it('puts each notice before the first timed item later than it, keeping untimed items in place', () => {
    const items: ThreadItem[] = [
      { kind: 'user', id: 'u1', text: 'first', at: '2026-12-03T10:00:00.000Z' },
      { kind: 'tools', id: 't1', calls: [] },
      { kind: 'assistant', id: 'a1', text: 'answer', at: '2026-12-03T10:05:00.000Z' },
      { kind: 'user', id: 'u2', text: 'second', at: '2026-12-03T10:10:00.000Z' },
    ]
    const out = withNotices(items, [notice('late', '2026-12-03T11:00:00.000Z'), notice('mid', '2026-12-03T10:07:00.000Z')])
    expect(out.map((i) => i.id)).toEqual(['u1', 't1', 'a1', 'mid', 'u2', 'late'])
  })

  it('a truncated thread leaves out notices from before its first shown item; a whole one keeps them first', () => {
    const items: ThreadItem[] = [
      { kind: 'tools', id: 't0', calls: [] },
      { kind: 'user', id: 'u40', text: 'turn 40', at: '2026-12-03T10:00:00.000Z' },
    ]
    const old = notice('old', '2026-12-01T09:00:00.000Z')
    const recent = notice('recent', '2026-12-03T10:01:00.000Z')
    expect(withNotices(items, [old, recent], true).map((i) => i.id)).toEqual(['t0', 'u40', 'recent'])
    expect(withNotices(items, [old, recent]).map((i) => i.id)).toEqual(['t0', 'old', 'u40', 'recent'])
  })

  it('compares times as instants, whatever offset they are written in', () => {
    const items: ThreadItem[] = [{ kind: 'user', id: 'u1', text: 'ask', at: '2026-12-03T10:00:00.000+02:00' }]
    // 09:00Z is after 08:00Z (the user line), though "09" sorts after "10" as text only in the other direction.
    expect(withNotices(items, [notice('n', '2026-12-03T09:00:00.000Z')]).map((i) => i.id)).toEqual(['u1', 'n'])
  })

  it('leaves the thread as it is with no notices, and appends them to one with no times', () => {
    const items: ThreadItem[] = [{ kind: 'user', id: 'u1', text: 'ask', at: null }]
    expect(withNotices(items, [])).toBe(items)
    expect(withNotices(items, [notice('n', '2026-12-03T10:00:00.000Z')]).map((i) => i.id)).toEqual(['u1', 'n'])
  })
})
