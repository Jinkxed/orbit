import { describe, expect, it, vi } from 'vitest'
import { withNotices, type ThreadItem } from '../../src/shared/thread'
import { applyThreadChanges, rememberThreadPrefix, threadChanges } from '../../src/shared/threadChanges'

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

  it('keeps a notice older than every timed item first, before them', () => {
    const items: ThreadItem[] = [
      { kind: 'tools', id: 't0', calls: [] },
      { kind: 'user', id: 'u40', text: 'turn 40', at: '2026-12-03T10:00:00.000Z' },
    ]
    const old = notice('old', '2026-12-01T09:00:00.000Z')
    const recent = notice('recent', '2026-12-03T10:01:00.000Z')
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

  it('carries proof through unchanged notices and stops at a notice moved by the new tail', () => {
    const count = 20_000
    const raw = Array.from({ length: count }, (_, i): ThreadItem => ({
      kind: 'assistant', id: String(i), text: 'Reply', at: '2026-12-03T10:00:00.000Z',
    }))
    const early = notice('early', '2026-12-03T09:00:00.000Z')
    const late = notice('late', '2026-12-03T11:00:00.000Z')
    const before = withNotices(raw, [early, late])
    const tail = { kind: 'user', id: 'next', text: 'Next', at: '2026-12-03T10:30:00.000Z' } satisfies ThreadItem
    const extended = [...raw, tail]
    rememberThreadPrefix(raw, extended, raw.length)
    const after = withNotices(extended, [{ ...early }, { ...late }])
    const visit = vi.fn((item: ThreadItem) => item)
    for (let i = 1; i <= count; i++) {
      const item = before[i]!
      Object.defineProperty(before, i, { get: () => visit(item) })
    }
    const changes = threadChanges(before, after)
    expect(changes).toEqual({ prefix: count + 1, suffix: 1, items: [tail] })
    expect(visit).not.toHaveBeenCalled()
    expect(applyThreadChanges(before, changes)).toEqual(after)
  })

  it.each([false, true])('replaces preliminary output without revisiting 20,000 common items (notices %s)', notices => {
    const raw = Array.from({ length: 20_000 }, (_, i): ThreadItem => ({
      kind: 'user', id: String(i), text: 'Question', at: '2026-12-03T10:00:00.000Z',
    }))
    const preview = { kind: 'assistant', id: 'early', text: 'Ready', at: '2026-12-03T10:30:00.000Z' } satisfies ThreadItem
    const reply = { ...preview, id: 'native' }
    const view = (tail: ThreadItem) => {
      const items = [...raw, tail]
      rememberThreadPrefix(raw, items, raw.length)
      return withNotices(items, notices ? [notice('first', '2026-12-03T09:00:00.000Z')] : [])
    }
    const before = view(preview)
    const after = view(reply)
    let visits = 0
    for (let i = 0; i < before.length - 1; i++) {
      const item = before[i]!
      Object.defineProperty(before, i, { get: () => { visits++; return item } })
    }
    const changes = threadChanges(before, after)
    expect(visits).toBe(0)
    expect(changes).toEqual({ prefix: before.length - 1, suffix: 0, items: [reply] })
    expect(applyThreadChanges(before, changes)).toEqual(after)
  })

  it('reconciles an edited notice even when the underlying record is unchanged', () => {
    const raw: ThreadItem[] = [
      { kind: 'user', id: 'u1', text: 'First', at: '2026-12-03T10:00:00.000Z' },
      { kind: 'assistant', id: 'a1', text: 'Reply', at: '2026-12-03T10:10:00.000Z' },
    ]
    const mid = notice('mid', '2026-12-03T10:05:00.000Z')
    const before = withNotices(raw, [mid])
    const after = withNotices(raw, [{ ...mid, text: 'Edited' }])
    expect(threadChanges(before, after)).toEqual({ prefix: 1, suffix: 1, items: [{ ...mid, text: 'Edited' }] })
    expect(applyThreadChanges(before, threadChanges(before, raw))).toEqual(raw)
  })
})
