import { act, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ChangeEvent } from '../../src/shared/types'
import { broadcasts } from './helpers'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'
import * as threads from '../../src/renderer/thread/ThreadView'
import * as boxes from '../../src/renderer/composer/SessionComposer'
import * as tasks from '../../src/renderer/foryou/TodoRow'
import * as usage from '../../src/renderer/usage/UsageCorner'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function mount(selected: string) {
  vi.useFakeTimers()
  const seed = sampleSeed()
  const bridge = createFixtureBridge({ ...seed, settings: { ...seed.settings, 'ui.selected': selected } })
  const broadcast = broadcasts(bridge)
  let tick = 0
  const list = bridge.sessions.list
  bridge.sessions.list = async (ids) => (await list(ids)).map((row) =>
    row.id === 'l2' ? { ...row, title: 'Other session ' + tick } : row)
  await act(async () => { render(<App bridge={bridge} />) })
  const fire = (event: ChangeEvent) => {
    tick++
    return broadcast(event)
  }
  return { bridge, fire }
}

it.each(['session:run:p1', 'for-you'])('keeps unrelated updates out of %s', async (view) => {
  const spies = [vi.spyOn(threads, 'ThreadView'), vi.spyOn(boxes, 'SessionComposer'), vi.spyOn(tasks, 'TodoRow'), vi.spyOn(usage, 'UsageCorner')]
  const { bridge, fire } = await mount(view)
  expect(spies.map((s) => s.mock.calls.length > 0)).toEqual([view !== 'for-you', true, view === 'for-you', true])
  const list = vi.spyOn(bridge.sessions, 'list')
  const changes: ChangeEvent[] = [{ kind: 'sessions', runIds: ['l2'] }, { kind: 'sessions' }]
  for (const event of changes) {
    spies.forEach((s) => s.mockClear())
    await fire(event)
    const counts = spies.map((s) => s.mock.calls.length)
    expect.soft(counts).toEqual([0, 0, 0, 0])
  }
  expect(list.mock.calls).toEqual([[['l2']], [undefined]])
  if (view !== 'for-you') {
    await fire({ kind: 'sessions', runIds: ['p1'] })
    expect(spies[0]).toHaveBeenCalled()
    expect(spies[1]).toHaveBeenCalled()
  }
})

it('only reads an outside transcript for its session', async () => {
  const { bridge, fire } = await mount('session:outside:o1')
  const read = vi.spyOn(bridge.sessions, 'thread')
  await fire({ kind: 'sessions', runIds: ['l2'] })
  expect(read).not.toHaveBeenCalled()
  for (const id of ['o2', 'o1']) {
    read.mockClear()
    await fire({ kind: 'outside', outsideIds: [id] })
    expect.soft(read).toHaveBeenCalledTimes(id === 'o1' ? 1 : 0)
  }
  read.mockClear()
  await fire({ kind: 'thread', key: 'outside:o1' })
  await fire({ kind: 'outside', outsideIds: ['o1'], listOnly: true })
  await fire({ kind: 'outside', listOnly: true })
  expect(read).toHaveBeenCalledOnce()
  read.mockClear()
  await fire({ kind: 'outside', pairedWithSessions: true })
  await fire({ kind: 'sessions' })
  expect(read).toHaveBeenCalledOnce()
})

it('defers hidden reads and refreshes each dirty list once on show', async () => {
  const { bridge, fire } = await mount('session:run:p1')
  const reads = [
    vi.spyOn(bridge.sessions, 'list'), vi.spyOn(bridge.outside, 'list'), vi.spyOn(bridge.todos, 'list'),
    vi.spyOn(bridge.tasks, 'groups'), vi.spyOn(bridge.board, 'layout'), vi.spyOn(bridge.sessions, 'activity'),
    vi.spyOn(bridge.sessions, 'thread'),
  ]
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  for (let i = 0; i < 2; i++) {
    await fire({ kind: 'sessions', runIds: ['p1'] })
    await fire({ kind: 'outside' })
    await fire({ kind: 'todos' })
    await fire({ kind: 'board' })
  }
  expect.soft(reads.map((s) => s.mock.calls.length)).toEqual(reads.map(() => 0))
  reads.forEach((s) => s.mockClear())
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(reads.map((s) => s.mock.calls.length)).toEqual(reads.map(() => 1))
})

it('folds a pending Sites timer into the show refresh', async () => {
  const { bridge, fire } = await mount('sites')
  const read = vi.spyOn(bridge.sites, 'list')
  await fire({ kind: 'sessions' })
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  await fire({ kind: 'outside' })
  expect(read).not.toHaveBeenCalled()
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(read).toHaveBeenCalledTimes(1)
  await act(async () => vi.advanceTimersByTime(2000))
  expect(read).toHaveBeenCalledTimes(1)
})
