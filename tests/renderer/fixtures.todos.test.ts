import { renderHook, waitFor, act } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createFixtureBridge, sampleSeed, withTasksPreview } from '../../src/renderer/fixtures/orbit.fixture'
import { useOrbit } from '../../src/renderer/state/useOrbit'
import { HOUSEKEEPING_KEY, HOUSEKEEPING_OFF } from '../../src/shared/housekeeping'
import { DEFAULT_MODEL } from '../../src/shared/models'
import type { ChangeEvent, TaskGroup, TaskScreen, Todo } from '../../src/shared/types'

describe('the fixture bridge todos', () => {
  it("seeds two samples, a manual one with a due date and one from a session, and the sample cards' three checks", async () => {
    const { todos: all, suggestions } = await createFixtureBridge(sampleSeed()).todos.list()
    const todos = all.filter((t) => t.kind !== 'check')
    expect(todos).toHaveLength(2)
    expect(all.filter((t) => t.kind === 'check').map((t) => t.id).sort()).toEqual(['c-o8-1', 'c-o8-2', 'c-o9-1'])
    // One waiting proposal: close the session todo, with a long reason so the Suggested row's wrapping shows.
    expect(suggestions).toEqual([expect.objectContaining({ id: 'ts1', op: expect.objectContaining({ op: 'close', id: 't2' }), targetId: 't2', state: 'pending' })])
    expect(todos.find((t) => t.origin === 'manual')).toMatchObject({ createdBy: 'chad', source: null, dueOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) })
    expect(todos.find((t) => t.origin === 'session')).toMatchObject({
      createdBy: 'for_you', source: { provider: 'claude', title: expect.any(String), opens: true }, lastEvent: { by: 'for_you', kind: 'added' },
    })
  })

  it('an empty fixture has no todos, and each change broadcasts one todos event', async () => {
    const bridge = createFixtureBridge()
    expect(await bridge.todos.list()).toEqual({ todos: [], suggestions: [] })
    const seen: ChangeEvent[] = []
    bridge.onChange((e) => seen.push(e))
    const t = await bridge.todos.create({ text: '  Call the vendor ', dueOn: '2026-12-02' })
    expect(t).toMatchObject({ text: 'Call the vendor', dueOn: '2026-12-02', origin: 'manual', createdBy: 'chad', state: 'open' })
    await bridge.todos.update(t.id, { text: 'Call the vendor back' })
    await bridge.todos.close(t.id)
    await bridge.todos.reopen(t.id)
    expect(seen).toEqual(Array(4).fill({ kind: 'todos' }))
    await expect(bridge.todos.create({ text: ' ' })).rejects.toThrow(/text/)
  })

  it('close, undo, remove and openSource behave like main', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const manual = (await bridge.todos.list()).todos.find((t) => t.origin === 'manual')!
    await bridge.todos.close(manual.id)
    const done = (await bridge.todos.list()).todos.find((t) => t.id === manual.id)!
    expect(done).toMatchObject({ state: 'done', closedBy: 'chad', lastEvent: { by: 'chad', kind: 'closed' } })

    await bridge.todos.undo(done.lastEvent!.id)
    expect((await bridge.todos.list()).todos.find((t) => t.id === manual.id)).toMatchObject({ state: 'open', closedAt: null, lastEvent: { kind: 'reopened' } })

    // Undoing Tasks' add removes the todo; removing is soft and the todo leaves the list.
    const session = (await bridge.todos.list()).todos.find((t) => t.origin === 'session' && t.kind === 'yours')!
    await bridge.todos.openSource(session.id)
    await expect(bridge.todos.openSource(manual.id)).rejects.toThrow('This session has no app to open it in.')
    await bridge.todos.undo(session.lastEvent!.id)
    await bridge.todos.remove(manual.id)
    // Only the sample cards' checks are left.
    expect((await bridge.todos.list()).todos.filter((t) => t.kind !== 'check')).toEqual([])
    await expect(bridge.todos.undo('nope')).rejects.toThrow(/Unknown todo event/)
  })
})

describe('the fixture bridge follows main on the edge cases', () => {
  it('refuses blank text and bad dates, writes nothing for a no-op edit, and dismisses a done todo', async () => {
    const bridge = createFixtureBridge()
    const t = await bridge.todos.create({ text: 'Call the vendor' })
    const seen: ChangeEvent[] = []
    bridge.onChange((e) => seen.push(e))
    await expect(bridge.todos.update(t.id, { text: '   ' })).rejects.toThrow('A todo needs text')
    await expect(bridge.todos.update(t.id, { dueOn: 'friday' })).rejects.toThrow(/Invalid date/)
    await expect(bridge.todos.create({ text: 'x', dueOn: '2026-13-01' })).rejects.toThrow(/Invalid date/)
    await bridge.todos.update(t.id, { text: ' Call the vendor ' })
    expect(seen).toEqual([])
    const before = (await bridge.todos.list()).todos[0]!.lastEvent

    await bridge.todos.close(t.id)
    await bridge.todos.close(t.id)
    expect(seen).toHaveLength(1)
    await bridge.todos.close(t.id, 'dismissed')
    const [dismissed] = (await bridge.todos.list()).todos
    expect(dismissed).toMatchObject({ state: 'dismissed', lastEvent: { kind: 'dismissed' } })
    expect(dismissed!.lastEvent!.id).not.toBe(before!.id)

    // Undoing the dismissal puts it back to done, recorded as a close (main's mapping).
    await bridge.todos.undo(dismissed!.lastEvent!.id)
    expect((await bridge.todos.list()).todos[0]).toMatchObject({ state: 'done', lastEvent: { kind: 'closed', by: 'chad' } })
  })

  it('undoing an older edit leaves later changes to other fields alone', async () => {
    const bridge = createFixtureBridge()
    const t = await bridge.todos.create({ text: 'Draft', dueOn: '2026-12-01' })
    await bridge.todos.update(t.id, { text: 'Draft v2' })
    const textEdit = (await bridge.todos.list()).todos[0]!.lastEvent!.id
    await bridge.todos.update(t.id, { dueOn: '2026-12-09' })
    await bridge.todos.undo(textEdit)
    expect((await bridge.todos.list()).todos[0]).toMatchObject({ text: 'Draft', dueOn: '2026-12-09', lastEvent: { kind: 'edited' } })

  })
})

describe('the fixture bridge, like main, on repeat undo', () => {
  it('undoing the same event twice changes and tells once', async () => {
    const bridge = createFixtureBridge()
    const t = await bridge.todos.create({ text: 'Twice' })
    await bridge.todos.update(t.id, { text: 'Twice v2' })
    const edit = (await bridge.todos.list()).todos[0]!.lastEvent!.id
    const seen: ChangeEvent[] = []
    bridge.onChange((e) => seen.push(e))
    await bridge.todos.undo(edit)
    const undone = (await bridge.todos.list()).todos[0]!
    await bridge.todos.undo(edit)
    expect(seen).toHaveLength(1)
    expect((await bridge.todos.list()).todos[0]).toEqual(undone)
  })
})

describe('the fixture bridge delete', () => {
  it('returns the event id, and undo with it brings the todo back, like main', async () => {
    const bridge = createFixtureBridge()
    const t = await bridge.todos.create({ text: 'Delete me' })
    const eventId = await bridge.todos.remove(t.id)
    expect(eventId).toEqual(expect.any(String))
    expect((await bridge.todos.list()).todos).toEqual([])
    await bridge.todos.undo(eventId)
    expect((await bridge.todos.list()).todos).toMatchObject([{ id: t.id, text: 'Delete me', state: 'open' }])
  })
})

describe('the fixture bridge undo of an add', () => {
  it('removes a created todo', async () => {
    const bridge = createFixtureBridge()
    const t = await bridge.todos.create({ text: 'Temporary' })
    const [made] = (await bridge.todos.list()).todos
    await bridge.todos.undo(made!.lastEvent!.id)
    expect(made!.id).toBe(t.id)
    expect((await bridge.todos.list()).todos).toEqual([])
  })
})

describe('useOrbit follow-ups', () => {
  it('loads todos and suggestions, and reloads when a todos change arrives', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.todos).toHaveLength(5))
    expect(result.current.suggestions.map((s) => s.id)).toEqual(['ts1'])

    await act(async () => {
      await result.current.createTodo({ text: 'Added from the tab' })
    })
    await waitFor(() => expect(result.current.todos.map((t) => t.text)).toContain('Added from the tab'))

    const id = result.current.todos.find((t) => t.text === 'Added from the tab')!.id
    await act(async () => {
      await result.current.closeTodo(id)
    })
    await waitFor(() => expect(result.current.todos.find((t) => t.id === id)?.state).toBe('done'))
  })
})

describe('useOrbit follow-ups and outside sessions', () => {
  it('reloads todos on an outside change, since a source title and its opening come from the sessions', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const listeners: ((e: ChangeEvent) => void)[] = []
    bridge.onChange = (cb) => {
      listeners.push(cb)
      return () => listeners.splice(listeners.indexOf(cb), 1)
    }
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.todos).toHaveLength(5))
    const list = vi.spyOn(bridge.todos, 'list')
    await act(async () => listeners.forEach((cb) => cb({ kind: 'outside' })))
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    await act(async () => listeners.forEach((cb) => cb({ kind: 'settings', key: 'ui.layout' })))
    expect(list).toHaveBeenCalledTimes(1)
  })
})

describe('the fixture bridge suggestions', () => {
  it('accepting applies the op as Tasks, a gone target goes stale, and dismissing changes only the suggestion', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const seen: ChangeEvent[] = []
    bridge.onChange((e) => seen.push(e))
    // The sample proposes closing t2; accepting closes it, by Tasks, and the suggestion leaves the list.
    await bridge.todos.acceptSuggestion('ts1')
    let listed = await bridge.todos.list()
    expect(listed.suggestions).toEqual([])
    expect(listed.todos.find((t) => t.id === 't2')).toMatchObject({ state: 'done', closedBy: 'for_you', lastEvent: { by: 'for_you', kind: 'closed' } })
    expect(seen).toEqual([{ kind: 'todos' }])
    await bridge.todos.acceptSuggestion('ts1')
    await bridge.todos.dismissSuggestion('ts1')
    expect(seen).toHaveLength(1)
    await expect(bridge.todos.acceptSuggestion('nope')).rejects.toThrow(/Unknown suggestion/)

    // A close of a todo that is no longer open goes stale and changes no todo. The edit moves t1 a day past its seeded
    // due (today), so it changes the todo whatever day the test runs.
    const seed = sampleSeed()
    const seededDue = seed.todos!.find((t) => t.id === 't1')!.dueOn!
    const newDue = new Date(Date.parse(`${seededDue}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
    const stale = createFixtureBridge({
      ...seed,
      suggestions: [
        { id: 's-close', op: { op: 'close', id: 't2', why: 'shipped' }, targetId: 't2', state: 'pending', createdAt: new Date().toISOString() },
        { id: 's-add', op: { op: 'add', text: 'Ping the vendor', due: null, from: null, kind: 'yours' }, targetId: null, state: 'pending', createdAt: new Date().toISOString() },
        { id: 's-edit', op: { op: 'edit', id: 't1', due: newDue }, targetId: 't1', state: 'pending', createdAt: new Date().toISOString() },
      ],
    })
    await stale.todos.close('t2')
    await stale.todos.acceptSuggestion('s-close')
    listed = await stale.todos.list()
    expect(listed.todos.find((t) => t.id === 't2')).toMatchObject({ state: 'done', closedBy: 'chad' })
    expect(listed.suggestions.map((s) => s.id)).toEqual(['s-add', 's-edit'])

    await stale.todos.acceptSuggestion('s-add')
    await stale.todos.acceptSuggestion('s-edit')
    listed = await stale.todos.list()
    expect(listed.todos.find((t) => t.text === 'Ping the vendor')).toMatchObject({ origin: 'session', createdBy: 'for_you', state: 'open' })
    expect(listed.todos.find((t) => t.id === 't1')).toMatchObject({ dueOn: newDue, lastEvent: { by: 'for_you', kind: 'edited' } })
    expect(listed.suggestions).toEqual([])
  })

  it('useOrbit passes accept and dismiss through to the bridge', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.suggestions).toHaveLength(1))
    await act(() => result.current.dismissSuggestion('ts1'))
    await waitFor(() => expect(result.current.suggestions).toEqual([]))
  })
})

describe('the fixture bridge task groups', () => {
  const at = new Date('2026-12-04T10:00:00Z').toISOString()
  /** A seeded open todo: Auto when it has a source title, Manual otherwise. */
  const seeded = (id: string, text: string, source: string | null = null): Todo => ({
    id, text, dueOn: null, origin: source ? 'session' : 'manual',
    source: source ? { provider: 'claude', nativeRef: `fixture-${id}`, title: source, runId: null, opens: true } : null,
    state: 'open', kind: 'yours', createdBy: source ? 'for_you' : 'chad', createdAt: at, closedAt: null, closedBy: null, closeWhy: null,
    lastEvent: { id: `${id}-added`, by: source ? 'for_you' : 'chad', kind: 'added' }, groupId: null, sent: null, screen: null,
  })
  const seed = () => ({
    todos: [
      seeded('a1', 'Separate PR for the retry logic', 'Retry logic'),
      seeded('a2', 'Check the flaky watcher test', 'Retry logic'),
      seeded('b1', 'Tidy the bakeoff output', 'Bakeoff'),
      seeded('m1', 'Ask Jack about the queue'),
      seeded('m2', 'Check the vale dashboard'),
    ],
  })
  const choice = { provider: 'claude' as const, model: DEFAULT_MODEL.claude.model, effort: DEFAULT_MODEL.claude.effort ?? null, fast: false }

  it('groupSimilar groups the open tasks in no group by where they came from, and undoBatch puts the list back', async () => {
    const bridge = createFixtureBridge(seed())
    const before = await bridge.todos.list()
    const seen: ChangeEvent[] = []
    bridge.onChange((e) => seen.push(e))
    const out = await bridge.tasks.groupSimilar('yours')
    // The lone Bakeoff task fits no group of two, so it stays out.
    expect(out).toEqual({ batchId: expect.any(String), created: 2, joined: 4, considered: 5, total: 5 })
    const { groups } = await bridge.tasks.groups()
    expect(groups.map((g) => [g.name, g.createdBy])).toEqual([['Retry logic', 'housekeeping'], ['Manual tasks', 'housekeeping']])
    const groupOf = Object.fromEntries((await bridge.todos.list()).todos.map((t) => [t.id, t.groupId]))
    expect(groupOf).toEqual({ a1: groups[0]!.id, a2: groups[0]!.id, b1: null, m1: groups[1]!.id, m2: groups[1]!.id })
    expect(seen).toEqual([{ kind: 'todos' }])

    // A second press finds one task in no group and makes nothing.
    expect(await bridge.tasks.groupSimilar('yours')).toEqual({ batchId: null, created: 0, joined: 0, considered: 1, total: 1 })

    await bridge.tasks.undoBatch(out.batchId!)
    expect((await bridge.tasks.groups()).groups).toEqual([])
    const after = await bridge.todos.list()
    expect(after.todos.map((t) => [t.id, t.groupId, t.state])).toEqual(before.todos.map((t) => [t.id, t.groupId, t.state]))
  })

  it('groupSimilar refuses with the exact copy while housekeeping is off', async () => {
    const bridge = createFixtureBridge({ ...seed(), settings: { [HOUSEKEEPING_KEY]: HOUSEKEEPING_OFF } })
    await expect(bridge.tasks.groupSimilar('yours')).rejects.toThrow('Group similar needs housekeeping (Settings > General)')
  })

  it('makes, renames, dissolves and undoes a group; move honors the group', async () => {
    const bridge = createFixtureBridge(seed())
    await expect(bridge.tasks.createGroup(' ')).rejects.toThrow('Invalid group label')
    const g = await bridge.tasks.createGroup('  Docs ')
    expect(g).toMatchObject({ name: 'Docs', createdBy: 'chad', folder: null, boardGroupId: null })
    await bridge.tasks.move('m1', g.id)
    await bridge.tasks.move('m2', g.id)
    await expect(bridge.tasks.move('m2', 'nope')).rejects.toThrow('Unknown task group nope')
    await bridge.tasks.renameGroup(g.id, 'Docs and dashboards')
    await bridge.tasks.setGroupFolder(g.id, '/Users/me/work/orbit')
    expect((await bridge.tasks.groups()).groups).toEqual([{ ...g, name: 'Docs and dashboards', folder: '/Users/me/work/orbit', openCount: 2, kind: 'yours' }])
    const m1 = (await bridge.todos.list()).todos.find((t) => t.id === 'm1')!
    expect(m1).toMatchObject({ groupId: g.id, lastEvent: { kind: 'edited', by: 'chad' } })

    // Undoing the move takes the task out again.
    await bridge.todos.undo(m1.lastEvent!.id)
    expect((await bridge.todos.list()).todos.find((t) => t.id === 'm1')!.groupId).toBeNull()

    const batch = await bridge.tasks.dissolveGroup(g.id)
    expect((await bridge.tasks.groups()).groups).toEqual([])
    expect((await bridge.todos.list()).todos.find((t) => t.id === 'm2')!.groupId).toBeNull()
    await bridge.tasks.undoBatch(batch)
    expect((await bridge.tasks.groups()).groups.map((x) => x.id)).toEqual([g.id])
    expect((await bridge.todos.list()).todos.find((t) => t.id === 'm2')!.groupId).toBe(g.id)
  })

  it('createGroup with todo ids moves them into the new group in one change, telling once; an unknown id makes nothing', async () => {
    const bridge = createFixtureBridge(seed())
    const seen: ChangeEvent[] = []
    bridge.onChange((e) => seen.push(e))
    await expect(bridge.tasks.createGroup('Queue', ['m1', 'nope'])).rejects.toThrow('Unknown todo nope')
    expect((await bridge.tasks.groups()).groups).toEqual([])
    expect(seen).toEqual([])
    const g = await bridge.tasks.createGroup('Queue', ['m1', 'a1'])
    expect(seen).toEqual([{ kind: 'todos' }])
    const groupOf = Object.fromEntries((await bridge.todos.list()).todos.map((t) => [t.id, t.groupId]))
    expect(groupOf).toEqual({ a1: g.id, a2: null, b1: null, m1: g.id, m2: null })
  })

  it("a task group's Home group reads as none once it is dissolved on Home", async () => {
    const bridge = createFixtureBridge(seed())
    const g = await bridge.tasks.createGroup('Send these', ['a1', 'a2'])
    const out = await bridge.tasks.send({ extraFolders: [], groupId: g.id, todoIds: ['a1', 'a2'], held: [], folder: '/Users/me/work/orbit', screens: {}, choice, permissionProfile: 'auto' })
    expect((await bridge.tasks.groups()).groups[0]!.boardGroupId).toBe(out.boardGroupId)
    await bridge.board.ungroup(out.boardGroupId!)
    expect((await bridge.tasks.groups()).groups[0]!.boardGroupId).toBeNull()
  })

  it('screen: ready for even-length text, needs detail with a rewrite otherwise, Manual never; the pass rate counts first screens', async () => {
    const bridge = createFixtureBridge(seed())
    const g = await bridge.tasks.createGroup('Retry')
    for (const id of ['a1', 'a2', 'b1', 'm1']) await bridge.tasks.move(id, g.id)
    const out = await bridge.tasks.screen(g.id)
    // 'Separate PR for the retry logic' is 31 characters, 'Check the flaky watcher test' 28, 'Tidy the bakeoff output' 23.
    expect(out).toEqual({
      a1: { id: expect.any(String), verdict: 'needs_detail', reason: expect.any(String), rewrite: 'Separate PR for the retry logic (in src/)', at: expect.any(String) },
      a2: { id: expect.any(String), verdict: 'ready', reason: expect.any(String), rewrite: null, at: expect.any(String) },
      b1: { id: expect.any(String), verdict: 'needs_detail', reason: expect.any(String), rewrite: 'Tidy the bakeoff output (in src/)', at: expect.any(String) },
    })
    expect((await bridge.todos.list()).todos.find((t) => t.id === 'a2')!.screen).toEqual(out['a2'])
    expect((await bridge.tasks.groups()).passRate).toEqual({ ready: 1, screened: 3 })

    // Use rewrite: the text changes and its screen goes; the next screen judges the new text (41 characters) afresh, and
    // the pass rate still counts the task's first screen only.
    await bridge.todos.update('a1', { text: (out['a1'] as TaskScreen).rewrite! })
    expect((await bridge.todos.list()).todos.find((t) => t.id === 'a1')!.screen).toBeNull()
    const again = await bridge.tasks.screen(g.id)
    expect(again['a1']).toMatchObject({ verdict: 'needs_detail', rewrite: 'Separate PR for the retry logic (in src/) (in src/)' })
    expect((again['a1'] as TaskScreen).id).not.toBe((out['a1'] as TaskScreen).id)
    expect(again['a2']).toEqual(out['a2'])
    expect((await bridge.tasks.groups()).passRate).toEqual({ ready: 1, screened: 3 })

    const off = createFixtureBridge({ ...seed(), settings: { [HOUSEKEEPING_KEY]: HOUSEKEEPING_OFF } })
    const og = await off.tasks.createGroup('Off')
    await off.tasks.move('a1', og.id)
    expect(await off.tasks.screen(og.id)).toEqual({ a1: { error: 'Not screened: housekeeping is off' } })
  })

  it('sendPreview and send: one session per ticked task, refused ones named, held ones left, a Home group for two or more', async () => {
    const bridge = createFixtureBridge(seed())
    const g = await bridge.tasks.createGroup('Send these')
    for (const id of ['a1', 'a2', 'm1', 'm2']) await bridge.tasks.move(id, g.id)
    expect(await bridge.tasks.sendPreview(g.id)).toEqual({
      rows: ['a1', 'a2', 'm1', 'm2'].map((todoId) => ({ todoId, folder: null, folderState: 'none', sourceGone: false, error: null })),
      groupFolderGone: false,
    })
    const req = { groupId: g.id, todoIds: ['a1', 'a2', 'm1'], held: ['m2'], folder: null, extraFolders: [], screens: {}, choice, permissionProfile: 'auto' as const }
    await expect(bridge.tasks.send({ ...req, choice: { ...choice, model: 'claude-nope-1' } })).rejects.toThrow('Unknown claude model claude-nope-1')
    expect(await bridge.sessions.list()).toEqual([])

    // No folder anywhere: every ticked task is refused by itself.
    expect(await bridge.tasks.send(req)).toEqual({
      started: [],
      failed: ['a1', 'a2', 'm1'].map((todoId) => ({ todoId, error: 'It has no folder: choose a folder for the group' })),
      boardGroupId: null,
    })
    await bridge.todos.close('a2')
    const out = await bridge.tasks.send({ ...req, folder: '/Users/me/work/orbit' })
    expect(out.failed).toEqual([{ todoId: 'a2', error: 'It is no longer open' }])
    expect(out.started.map((s) => s.todoId)).toEqual(['a1', 'm1'])
    const sessions = await bridge.sessions.list()
    expect(sessions.map((r) => r.id).sort()).toEqual(out.started.map((s) => s.runId).sort())
    expect(out.boardGroupId).toEqual(expect.any(String))
    const layout = await bridge.board.layout()
    expect(layout.groups).toEqual([{ id: out.boardGroupId, label: 'Send these' }])
    expect((await bridge.tasks.groups()).groups[0]!.boardGroupId).toBe(out.boardGroupId)
    const listed = (await bridge.todos.list()).todos
    expect(listed.find((t) => t.id === 'a1')!.sent).toEqual({ runId: out.started[0]!.runId, at: expect.any(String), failed: false })
    expect(listed.find((t) => t.id === 'm2')!.sent).toBeNull()
    expect(await bridge.tasks.sendPreview(g.id)).toEqual({ rows: [{ todoId: 'm2', folder: null, folderState: 'none', sourceGone: false, error: null }], groupFolderGone: false })
    // Like main: a task already sent is refused by itself, and counts as sent in its group.
    expect(await bridge.tasks.send({ ...req, todoIds: ['a1'], held: [], folder: '/Users/me/work/orbit' })).toEqual({
      started: [],
      failed: [{ todoId: 'a1', error: 'It was already sent' }],
      boardGroupId: out.boardGroupId,
    })
    expect((await bridge.tasks.groups()).groups[0]).toMatchObject({ openCount: 3, sentCount: 2 })
  })

  it('groupSimilar sorts only the 80 newest open tasks in no group and says so, and never joins a done group', async () => {
    const many = Array.from({ length: 83 }, (_, i) => ({
      ...seeded(`n${i}`, `Task ${i}`, 'Same session'),
      createdAt: new Date(Date.parse(at) + i * 60_000).toISOString(),
    }))
    const bridge = createFixtureBridge({ todos: many })
    const out = await bridge.tasks.groupSimilar('yours')
    expect(out).toMatchObject({ created: 1, joined: 80, considered: 80, total: 83 })
    const groupOf = Object.fromEntries((await bridge.todos.list()).todos.map((t) => [t.id, t.groupId]))
    // The three oldest were not asked about.
    expect(['n0', 'n1', 'n2'].map((id) => groupOf[id])).toEqual([null, null, null])

    const done = createFixtureBridge(seed())
    const finished = await done.tasks.createGroup('Retry logic', ['a1'])
    await done.todos.close('a1')
    expect((await done.tasks.groups()).groups[0]).toMatchObject({ openCount: 0, sentCount: 0 })
    // a2's bucket names the done group: it would join it (one task is enough to join), but a done group takes none.
    await done.tasks.groupSimilar('yours')
    expect((await done.todos.list()).todos.find((t) => t.id === 'a2')!.groupId).toBeNull()
    expect((await done.tasks.groups()).groups.find((g) => g.id === finished.id)).toMatchObject({ openCount: 0 })
  })

  it('undoBatch keeps a task moved after the batch where it was put, and reverses the rest', async () => {
    const bridge = createFixtureBridge(seed())
    const out = await bridge.tasks.groupSimilar('yours')
    const mine = await bridge.tasks.createGroup('Mine')
    await bridge.tasks.move('a1', mine.id)
    await bridge.tasks.undoBatch(out.batchId!)
    const groupOf = Object.fromEntries((await bridge.todos.list()).todos.map((t) => [t.id, t.groupId]))
    expect(groupOf).toEqual({ a1: mine.id, a2: null, b1: null, m1: null, m2: null })
    expect((await bridge.tasks.groups()).groups.map((g) => g.name)).toEqual(['Mine'])
  })

  it('undoBatch keeps a group it made while a task moved into it since is there, like main', async () => {
    const bridge = createFixtureBridge(seed())
    const out = await bridge.tasks.groupSimilar('yours')
    const made = (await bridge.tasks.groups()).groups.find((g) => g.createdBy === 'housekeeping')!
    await bridge.tasks.move('m1', made.id)
    await bridge.tasks.undoBatch(out.batchId!)
    const groupOf = Object.fromEntries((await bridge.todos.list()).todos.map((t) => [t.id, t.groupId]))
    expect(groupOf).toEqual({ a1: null, a2: null, b1: null, m1: made.id, m2: null })
    expect((await bridge.tasks.groups()).groups.map((g) => [g.id, g.openCount])).toEqual([[made.id, 1]])
  })

  it("a new Home group holds only this send's sessions: an earlier one left ungrouped stays ungrouped, like main", async () => {
    const bridge = createFixtureBridge(seed())
    const g = await bridge.tasks.createGroup('Send these', ['a1', 'a2', 'm1', 'm2'])
    const req = { groupId: g.id, held: [], extraFolders: [], folder: '/Users/me/work/orbit', screens: {}, choice, permissionProfile: 'auto' as const }
    const first = await bridge.tasks.send({ ...req, todoIds: ['a1', 'a2'] })
    await bridge.board.ungroup(first.boardGroupId!)
    const second = await bridge.tasks.send({ ...req, todoIds: ['m1', 'm2'] })
    const layout = await bridge.board.layout()
    expect(layout.groups.map((x) => x.id)).toEqual([second.boardGroupId])
    expect(Object.values(layout.groupOf).filter((id) => id === second.boardGroupId)).toHaveLength(2)
  })

  it('a task whose session failed reads failed, counts as unsent and is sent again; the rest stay sent', async () => {
    const preview = withTasksPreview(sampleSeed(), 'groups')
    preview.runs!.find((r) => r.id === 'ts1')!.status = 'failed'
    const bridge = createFixtureBridge(preview)
    const sentOf = async (id: string) => (await bridge.todos.list()).todos.find((t) => t.id === id)!.sent
    expect(await sentOf('g1')).toMatchObject({ runId: 'ts1', failed: true })
    expect(await sentOf('g2')).toMatchObject({ runId: 'ts2', failed: false })
    expect((await bridge.tasks.groups()).groups.find((g) => g.id === 'tg-release')).toMatchObject({ sentCount: 1 })
    expect((await bridge.tasks.sendPreview('tg-release')).rows.map((r) => r.todoId)).toContain('g1')

    const out = await bridge.tasks.send({ extraFolders: [], groupId: 'tg-release', todoIds: ['g1', 'g2'], held: [], folder: null, screens: {}, choice, permissionProfile: 'auto' })
    expect(out.failed).toEqual([{ todoId: 'g2', error: 'It was already sent' }])
    expect(out.started.map((x) => x.todoId)).toEqual(['g1'])
    expect(await sentOf('g1')).toMatchObject({ runId: out.started[0]!.runId, failed: false })
  })

  it('screen tells the list as each call of ten lands', async () => {
    const many = Array.from({ length: 12 }, (_, i) => seeded(`s${i}`, `Screen me ${i}`, 'Same session'))
    const bridge = createFixtureBridge({ todos: many })
    const g = await bridge.tasks.createGroup('Twelve', many.map((t) => t.id))
    const seen: ChangeEvent[] = []
    bridge.onChange((e) => seen.push(e))
    await bridge.tasks.screen(g.id)
    expect(seen).toEqual([{ kind: 'todos' }, { kind: 'todos' }])
    await bridge.tasks.screen(g.id)
    expect(seen).toHaveLength(2)
  })

  it('useOrbit loads the task groups and pass rate and reloads them on a todos change', async () => {
    const bridge = createFixtureBridge(seed())
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.todos).toHaveLength(5))
    expect(result.current.taskGroups).toEqual([])
    expect(result.current.passRate).toEqual({ ready: 0, screened: 0 })
    let made: TaskGroup | undefined
    await act(async () => {
      made = await result.current.createTaskGroup('Retry', ['a2'])
      await result.current.moveTodo('m1', made.id)
      await result.current.screenTaskGroup(made.id)
    })
    await waitFor(() => expect(result.current.taskGroups.map((g) => g.name)).toEqual(['Retry']))
    await waitFor(() => expect(result.current.todos.filter((t) => t.groupId === made!.id).map((t) => t.id).sort()).toEqual(['a2', 'm1']))
    await waitFor(() => expect(result.current.passRate).toEqual({ ready: 1, screened: 1 }))
    await act(async () => {
      await result.current.dissolveTaskGroup(made!.id)
    })
    await waitFor(() => expect(result.current.taskGroups).toEqual([]))
  })
})

describe('useOrbit task groups on a board change', () => {
  it('reloads the task groups when the board changes, so a Home group dissolved on Home clears Open on Home', async () => {
    const bridge = createFixtureBridge(withTasksPreview(sampleSeed(), 'groups'))
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.taskGroups.find((g) => g.id === 'tg-release')?.boardGroupId).toBe('group-release'))
    const seen: ChangeEvent[] = []
    bridge.onChange((e) => seen.push(e))
    await act(async () => {
      await bridge.board.ungroup('group-release')
    })
    // Only the board is told: the groups are read again for it.
    expect(seen).toEqual([{ kind: 'board' }])
    await waitFor(() => expect(result.current.taskGroups.find((g) => g.id === 'tg-release')?.boardGroupId).toBeNull())
  })
})

describe('the task groups preview seed', () => {
  it('leaves the sample alone unless asked for', () => {
    const seed = sampleSeed(0)
    expect(withTasksPreview(seed, null)).toBe(seed)
  })

  it('shows every state: three groups, one sent into a live Home group, each verdict, Auto and Manual, ungrouped Due and Open', async () => {
    const bridge = createFixtureBridge(withTasksPreview(sampleSeed(), 'groups'))
    const { groups } = await bridge.tasks.groups()
    expect(groups.map((g) => g.name)).toEqual(['Retry and release', 'iOS checks', 'Docs cleanup'])
    const sent = groups.find((g) => g.boardGroupId !== null)!
    expect((await bridge.board.layout()).groups.map((g) => g.id)).toContain(sent.boardGroupId)
    const { todos } = await bridge.todos.list()
    expect(new Set(todos.flatMap((t) => (t.screen ? [t.screen.verdict] : [])))).toEqual(new Set(['ready', 'needs_detail', 'human_only', 'not_needed']))
    expect(todos.filter((t) => t.sent).map((t) => t.groupId)).toEqual(['tg-release', 'tg-release'])
    const ungrouped = todos.filter((t) => t.groupId === null)
    expect(ungrouped.some((t) => t.dueOn !== null)).toBe(true)
    expect(ungrouped.some((t) => t.dueOn === null)).toBe(true)
    for (const g of groups) expect(todos.filter((t) => t.groupId === g.id).length).toBeGreaterThan(0)
    expect(new Set(todos.map((t) => t.origin))).toEqual(new Set(['manual', 'session']))
  })
})

describe('the fixture bridge task kinds', () => {
  const kinds = () => createFixtureBridge(withTasksPreview(sampleSeed(), 'kinds'))
  const byId = async (bridge: ReturnType<typeof kinds>) => Object.fromEntries((await bridge.todos.list()).todos.map((t) => [t.id, t]))

  it('the kinds preview holds agent tasks, checks under two sessions, one with none, and a closed check', async () => {
    const { todos } = await kinds().todos.list()
    const of = (kind: Todo['kind']) => todos.filter((t) => t.kind === kind && t.state === 'open')
    expect(of('agent')).toHaveLength(3)
    // Four of its own, beside the sample cards' three.
    expect(of('check')).toHaveLength(7)
    expect(new Set(of('check').map((t) => t.source?.nativeRef ?? null))).toEqual(new Set(['fixture-seats', 'fixture-children', 'fixture-o8', 'fixture-o9', null]))
    expect(todos.find((t) => t.closeWhy === 'stale')).toMatchObject({ kind: 'check', state: 'dismissed' })
    expect(withTasksPreview(sampleSeed(), null).todos).toHaveLength(5)
  })

  it("a card's checks are fixture checks of its session: closing or dismissing one takes it off the card, undo puts it back", async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const seen: ChangeEvent[] = []
    bridge.onChange((e) => seen.push(e))
    const checksOf = async (id: string) => (await bridge.outside.list()).find((r) => r.id === id)?.checks?.map((c) => c.id) ?? []
    const todos = await byId(bridge as never)
    for (const [id, ref] of [['c-o8-1', 'fixture-o8'], ['c-o8-2', 'fixture-o8'], ['c-o9-1', 'fixture-o9']] as const) {
      expect(todos[id]).toMatchObject({ kind: 'check', state: 'open', source: { nativeRef: ref } })
    }
    expect(await checksOf('o8')).toEqual(['c-o8-1', 'c-o8-2'])
    expect(await checksOf('o9')).toEqual(['c-o9-1'])

    await bridge.todos.close('c-o8-1', 'closed')
    await bridge.todos.close('c-o9-1', 'dismissed')
    expect(await checksOf('o8')).toEqual(['c-o8-2'])
    expect((await bridge.outside.list()).find((r) => r.id === 'o9')).not.toHaveProperty('checks')
    // The board reloads its rows on a todos change, as main's does.
    expect(seen).toContainEqual({ kind: 'outside' })
    await bridge.todos.undo((await byId(bridge as never))['c-o8-1']!.lastEvent!.id)
    expect(await checksOf('o8')).toEqual(['c-o8-1', 'c-o8-2'])
  })

  it('update applies a kind, clears the group and undo restores both; a patch that changes nothing writes no event', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const t = await bridge.todos.create({ text: 'Call the vendor' })
    const g = await bridge.tasks.createGroup('Vendors', [t.id])
    await bridge.todos.update(t.id, { kind: 'agent' })
    const moved = (await byId(bridge as never))[t.id]!
    expect(moved).toMatchObject({ kind: 'agent', groupId: null, lastEvent: { by: 'chad', kind: 'edited' } })
    await bridge.todos.update(t.id, { kind: 'agent' })
    expect((await byId(bridge as never))[t.id]!.lastEvent).toEqual(moved.lastEvent)
    await bridge.todos.undo(moved.lastEvent!.id)
    expect((await byId(bridge as never))[t.id]).toMatchObject({ kind: 'yours', groupId: g.id })
    await expect(bridge.todos.update(t.id, { kind: 'bogus' as never })).rejects.toThrow('Invalid todo kind bogus')
  })

  it('an accepted edit suggestion applies its kind', async () => {
    const seed = withTasksPreview(sampleSeed(), 'kinds')
    const bridge = createFixtureBridge({
      ...seed,
      suggestions: [{ id: 'sk', op: { op: 'edit', id: 'k4', kind: 'yours' }, targetId: 'k4', state: 'pending', createdAt: new Date().toISOString() }],
    })
    await bridge.todos.acceptSuggestion('sk')
    expect((await byId(bridge as never)).k4).toMatchObject({ kind: 'yours', lastEvent: { by: 'for_you', kind: 'edited' } })
  })

  it('groupSimilar groups only its kind, joining only groups of that kind, and move refuses a mixed group', async () => {
    const bridge = kinds()
    const out = await bridge.tasks.groupSimilar('agent')
    expect(out).toMatchObject({ created: 1, joined: 2, considered: 3, total: 3 })
    const todos = await byId(bridge as never)
    expect([todos.k1!.groupId, todos.k2!.groupId]).toEqual([expect.any(String), todos.k1!.groupId])
    expect(todos.k3!.groupId).toBeNull()
    for (const id of ['k4', 'k5', 'k6', 'k7', 't1', 't2']) expect(todos[id]!.groupId).toBeNull()
    await expect(bridge.tasks.move('k4', todos.k1!.groupId)).rejects.toThrow('A task can only join a group of its own kind')
    await expect(bridge.tasks.createGroup('Mixed', ['k3', 'k7'])).rejects.toThrow('A task can only join a group of its own kind')
    await bridge.tasks.move('k3', todos.k1!.groupId)
    expect((await byId(bridge as never)).k3!.groupId).toBe(todos.k1!.groupId)
  })
})
