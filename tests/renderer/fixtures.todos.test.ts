import { renderHook, waitFor, act } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/goals.fixture'
import { useOrbit } from '../../src/renderer/state/useOrbit'
import type { ChangeEvent } from '../../src/shared/types'

describe('the fixture bridge todos', () => {
  it('seeds two samples: a manual one with a due date and one from a session', async () => {
    const { todos, suggestions } = await createFixtureBridge(sampleSeed()).todos.list()
    expect(todos).toHaveLength(2)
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

    // Undoing For You's add removes the todo; removing is soft and the todo leaves the list.
    const session = (await bridge.todos.list()).todos.find((t) => t.origin === 'session')!
    await bridge.todos.openSource(session.id)
    await expect(bridge.todos.openSource(manual.id)).rejects.toThrow('This session has no app to open it in.')
    await bridge.todos.undo(session.lastEvent!.id)
    await bridge.todos.remove(manual.id)
    expect((await bridge.todos.list()).todos).toEqual([])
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

describe('the fixture bridge, like main, on repeat undo and unknown goals', () => {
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

  it('refuses a goal that does not exist', async () => {
    const bridge = createFixtureBridge()
    await expect(bridge.todos.create({ text: 'Orphan', goalId: 'no-such-goal' })).rejects.toThrow('Unknown goal')
    const t = await bridge.todos.create({ text: 'Unlinked' })
    await expect(bridge.todos.update(t.id, { goalId: 'no-such-goal' })).rejects.toThrow('Unknown goal')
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
    await waitFor(() => expect(result.current.todos).toHaveLength(2))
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
    await waitFor(() => expect(result.current.todos).toHaveLength(2))
    const list = vi.spyOn(bridge.todos, 'list')
    await act(async () => listeners.forEach((cb) => cb({ kind: 'outside' })))
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    await act(async () => listeners.forEach((cb) => cb({ kind: 'settings', key: 'ui.layout' })))
    expect(list).toHaveBeenCalledTimes(1)
  })
})

describe('the fixture bridge suggestions', () => {
  it('accepting applies the op as For You, a gone target goes stale, and dismissing changes only the suggestion', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const seen: ChangeEvent[] = []
    bridge.onChange((e) => seen.push(e))
    // The sample proposes closing t2; accepting closes it, by For You, and the suggestion leaves the list.
    await bridge.todos.acceptSuggestion('ts1')
    let listed = await bridge.todos.list()
    expect(listed.suggestions).toEqual([])
    expect(listed.todos.find((t) => t.id === 't2')).toMatchObject({ state: 'done', closedBy: 'for_you', lastEvent: { by: 'for_you', kind: 'closed' } })
    expect(seen).toEqual([{ kind: 'todos' }])
    await bridge.todos.acceptSuggestion('ts1')
    await bridge.todos.dismissSuggestion('ts1')
    expect(seen).toHaveLength(1)
    await expect(bridge.todos.acceptSuggestion('nope')).rejects.toThrow(/Unknown suggestion/)

    // A close of a todo that is no longer open goes stale and changes no todo.
    const stale = createFixtureBridge({
      ...sampleSeed(),
      suggestions: [
        { id: 's-close', op: { op: 'close', id: 't2', why: 'shipped' }, targetId: 't2', state: 'pending', createdAt: new Date().toISOString() },
        { id: 's-add', op: { op: 'add', text: 'Ping the vendor', due: null, from: null, goal: null }, targetId: null, state: 'pending', createdAt: new Date().toISOString() },
        { id: 's-edit', op: { op: 'edit', id: 't1', due: '2026-12-09' }, targetId: 't1', state: 'pending', createdAt: new Date().toISOString() },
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
    expect(listed.todos.find((t) => t.id === 't1')).toMatchObject({ dueOn: '2026-12-09', lastEvent: { by: 'for_you', kind: 'edited' } })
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
