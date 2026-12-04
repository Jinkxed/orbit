import { describe, expect, it } from 'vitest'
import { acceptVerdicts, groupTasksInput, screenChunks, screenTasksInput, type ScreenInputTask } from '../../../src/main/taskGroups/plan'
import { planGrouping } from '../../../src/shared/taskGroups'
import { AGENT_MESSAGE_CHARS } from '../../../src/shared/untrusted'

const open = (...ids: string[]) => new Set(ids)
const groups = [
  { id: 'g-docs', name: 'Docs cleanup' },
  { id: 'g-ios', name: 'iOS checks' },
]

describe('groupTasksInput', () => {
  it('lists each task with its fields and the existing groups by name only', () => {
    const json = JSON.parse(
      groupTasksInput([{ id: 't1', text: 'Fix the retry', auto: true, source: 'Retry work', folder: '/r' }], groups),
    )
    expect(json).toEqual({
      groups: ['Docs cleanup', 'iOS checks'],
      tasks: [{ id: 't1', text: 'Fix the retry', auto: true, source: 'Retry work', folder: '/r' }],
    })
  })
})

describe('planGrouping', () => {
  it('creates a new group from ungrouped open ids', () => {
    const plan = planGrouping({ groups: [{ name: ' Retry and release ', ids: ['a', 'b'], existing: null }] }, open('a', 'b'), groups)
    expect(plan).toEqual({ create: [{ name: 'Retry and release', ids: ['a', 'b'] }], join: [] })
  })

  it('drops ids that are not open and ungrouped, so a grouped task never moves', () => {
    const plan = planGrouping({ groups: [{ name: 'Retry', ids: ['a', 'grouped', 'closed', 'b'], existing: null }] }, open('a', 'b'), groups)
    expect(plan.create).toEqual([{ name: 'Retry', ids: ['a', 'b'] }])
  })

  it("drops an id's second appearance, within a group and across groups", () => {
    const plan = planGrouping(
      {
        groups: [
          { name: 'One', ids: ['a', 'b', 'a'], existing: null },
          { name: 'Two', ids: ['b', 'c', 'd'], existing: null },
        ],
      },
      open('a', 'b', 'c', 'd'),
      groups,
    )
    expect(plan.create).toEqual([
      { name: 'One', ids: ['a', 'b'] },
      { name: 'Two', ids: ['c', 'd'] },
    ])
    const all = plan.create.flatMap((g) => g.ids)
    expect(new Set(all).size).toBe(all.length)
  })

  it('drops a new group left with fewer than 2 ids, and its id stays free for a later group', () => {
    const plan = planGrouping(
      {
        groups: [
          { name: 'Lonely', ids: ['a', 'gone'], existing: null },
          { name: 'Pair', ids: ['a', 'b'], existing: null },
        ],
      },
      open('a', 'b'),
      groups,
    )
    expect(plan).toEqual({ create: [{ name: 'Pair', ids: ['a', 'b'] }], join: [] })
  })

  it('maps existing by case-folded name to join, where one id is enough', () => {
    const plan = planGrouping({ groups: [{ name: 'whatever', ids: ['a'], existing: 'docs CLEANUP' }] }, open('a'), groups)
    expect(plan).toEqual({ create: [], join: [{ groupId: 'g-docs', ids: ['a'] }] })
  })

  it('merges two joins of one existing group', () => {
    const plan = planGrouping(
      {
        groups: [
          { name: 'x', ids: ['a'], existing: 'iOS checks' },
          { name: 'y', ids: ['b'], existing: 'ios checks' },
        ],
      },
      open('a', 'b'),
      groups,
    )
    expect(plan.join).toEqual([{ groupId: 'g-ios', ids: ['a', 'b'] }])
  })

  it('joins an existing group named in name when existing is null, instead of making a second one', () => {
    const plan = planGrouping({ groups: [{ name: 'Docs Cleanup', ids: ['a'], existing: null }] }, open('a'), groups)
    expect(plan).toEqual({ create: [], join: [{ groupId: 'g-docs', ids: ['a'] }] })
  })

  it('treats an existing name that matches no group as a new group under its name', () => {
    const plan = planGrouping({ groups: [{ name: 'Fresh', ids: ['a', 'b'], existing: 'No such group' }] }, open('a', 'b'), groups)
    expect(plan).toEqual({ create: [{ name: 'Fresh', ids: ['a', 'b'] }], join: [] })
    const single = planGrouping({ groups: [{ name: 'Fresh', ids: ['a'], existing: 'No such group' }] }, open('a'), groups)
    expect(single).toEqual({ create: [], join: [] })
  })

  it('merges two new groups with one name', () => {
    const plan = planGrouping(
      {
        groups: [
          { name: 'Retry', ids: ['a', 'b'], existing: null },
          { name: 'retry', ids: ['c'], existing: null },
        ],
      },
      open('a', 'b', 'c'),
      groups,
    )
    expect(plan.create).toEqual([{ name: 'Retry', ids: ['a', 'b', 'c'] }])
  })

  it('refuses a name over 60 characters by dropping that group, truncating nothing', () => {
    const long = 'x'.repeat(61)
    const plan = planGrouping(
      {
        groups: [
          { name: long, ids: ['a', 'b'], existing: null },
          { name: 'x'.repeat(60), ids: ['c', 'd'], existing: null },
          { name: '   ', ids: ['e', 'f'], existing: null },
        ],
      },
      open('a', 'b', 'c', 'd', 'e', 'f'),
      groups,
    )
    expect(plan.create).toEqual([{ name: 'x'.repeat(60), ids: ['c', 'd'] }])
  })
})

describe('screenChunks', () => {
  const task = (i: number): ScreenInputTask => ({ id: `t${i}`, text: `task ${i}`, source: null, folder: null, turn: null })

  it('splits into calls of at most 10, in order', () => {
    const tasks = Array.from({ length: 23 }, (_, i) => task(i))
    const chunks = screenChunks(tasks)
    expect(chunks.map((c) => c.length)).toEqual([10, 10, 3])
    expect(chunks.flat().map((t) => t.id)).toEqual(tasks.map((t) => t.id))
  })

  it('gives no calls for no tasks and one for exactly 10', () => {
    expect(screenChunks([])).toEqual([])
    expect(screenChunks(Array.from({ length: 10 }, (_, i) => task(i))).map((c) => c.length)).toEqual([10])
  })
})

describe('screenTasksInput', () => {
  it('carries each task with its source, folder and turn', () => {
    const t: ScreenInputTask = { id: 't1', text: 'Fix it', source: 'Retry work', folder: '/r', turn: 'I fixed the retry.' }
    expect(JSON.parse(screenTasksInput([t]))).toEqual({ tasks: [t] })
  })

  it("cuts a turn to its last AGENT_MESSAGE_CHARS characters, by code points", () => {
    const turn = `${'a'.repeat(10)}\u{1F600}${'b'.repeat(AGENT_MESSAGE_CHARS - 1)}`
    const sent = JSON.parse(screenTasksInput([{ id: 't1', text: 'Fix it', source: null, folder: null, turn }])).tasks[0].turn as string
    expect(sent).toBe(`\u{1F600}${'b'.repeat(AGENT_MESSAGE_CHARS - 1)}`)
    expect(Array.from(sent)).toHaveLength(AGENT_MESSAGE_CHARS)
  })
})

describe('acceptVerdicts', () => {
  const v = (id: string, verdict: 'ready' | 'needs_detail' | 'human_only' | 'not_needed', rewrite: string | null = null) => ({
    id,
    verdict,
    reason: `reason ${id}`,
    rewrite,
  })

  it('drops an id not asked and a second verdict for one id', () => {
    const out = acceptVerdicts({ verdicts: [v('a', 'ready'), v('x', 'ready'), v('a', 'not_needed'), v('b', 'human_only')] }, open('a', 'b'))
    expect(out).toEqual([v('a', 'ready'), v('b', 'human_only')])
  })

  it('keeps rewrite only for needs_detail', () => {
    const out = acceptVerdicts(
      {
        verdicts: [v('a', 'ready', 'unasked rewrite'), v('b', 'needs_detail', ' Trim the bakeoff table '), v('c', 'not_needed', 'no')],
      },
      open('a', 'b', 'c'),
    )
    expect(out).toEqual([v('a', 'ready'), v('b', 'needs_detail', 'Trim the bakeoff table'), v('c', 'not_needed')])
  })

  it('nulls a blank rewrite', () => {
    expect(acceptVerdicts({ verdicts: [v('a', 'needs_detail', '   ')] }, open('a'))).toEqual([v('a', 'needs_detail')])
  })

  it('drops each malformed verdict alone, and a later well-formed one for that id is kept', () => {
    const out = acceptVerdicts(
      {
        verdicts: [
          'junk',
          null,
          ['a'],
          { id: 3, verdict: 'ready', reason: 'x', rewrite: null },
          { id: 'a', verdict: 'maybe', reason: 'x', rewrite: null },
          { id: 'b', verdict: 'ready', reason: '   ', rewrite: null },
          { id: 'c', verdict: 'ready', reason: 7, rewrite: null },
          { id: 'd', verdict: 'needs_detail', reason: 'Vague', rewrite: 5 },
          v('a', 'human_only'),
          v('f', 'ready'),
        ],
      },
      open('a', 'b', 'c', 'd', 'f'),
    )
    expect(out).toEqual([v('a', 'human_only'), v('f', 'ready')])
  })

  it('reads a missing rewrite as null, keeping the verdict', () => {
    const out = acceptVerdicts(
      { verdicts: [{ id: 'a', verdict: 'ready', reason: 'reason a' }, { id: 'b', verdict: 'needs_detail', reason: 'reason b' }] },
      open('a', 'b'),
    )
    expect(out).toEqual([v('a', 'ready'), v('b', 'needs_detail')])
  })

  it('keeps a reason as one line of at most 140 characters, cut by code points', () => {
    const long = `${'\u{1F600}'.repeat(150)}`
    const [kept] = acceptVerdicts({ verdicts: [{ id: 'a', verdict: 'ready', reason: long, rewrite: null }] }, open('a'))
    expect(Array.from(kept!.reason)).toHaveLength(140)
    expect(kept!.reason).toBe(`${'\u{1F600}'.repeat(139)}\u2026`)
    const exact = 'y'.repeat(140)
    expect(acceptVerdicts({ verdicts: [{ id: 'a', verdict: 'ready', reason: exact, rewrite: null }] }, open('a'))[0]!.reason).toBe(exact)
    expect(acceptVerdicts({ verdicts: [{ id: 'a', verdict: 'ready', reason: ' Two\n lines ', rewrite: null }] }, open('a'))[0]!.reason).toBe('Two lines')
  })
})
