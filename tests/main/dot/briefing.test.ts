// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { deferred } from '../../deferred'
import { dotBriefing } from '../../../src/main/dot/briefing'
import type { DotDestination } from '../../../src/main/providers/types'
import type { ThreadItem } from '../../../src/shared/thread'
import type { OutsideRow } from '../../../src/shared/types'

function row(id: string, over: Partial<OutsideRow> = {}): OutsideRow {
  return {
    id, kind: 'run', provider: 'claude', title: 'Work ' + id, sync: null, firstMessage: 'Private first message',
    folder: '/private', extraFolders: [], lastActivityAt: '2026-12-01T10:00:00Z', lastTurn: 'completed',
    recordActivityAt: null, processRunning: null, opensIn: null, resumeCommand: null, needsYou: false,
    seenAt: null, markedDoneAt: null, parentId: null, cardKey: `claude:${id}`, ...over,
  }
}

const key = 'orbit://session/claude/a'
const task = 'orbit://task/t'
function fixture() {
  const rows = vi.fn(() => [row('a'), row('b')])
  const tasks = vi.fn(() => [{ id: 't', text: 'Call the florist', dueOn: '2026-12-30' }])
  const items: ThreadItem[] = [
    { kind: 'user', text: 'Private earlier turn', id: '1', at: null },
    { kind: 'assistant', text: 'Private old answer', id: '2', at: null },
    { kind: 'user', text: 'Draft invitation<orbit_context>Private context</orbit_context>', id: '3', at: null, files: ['private.txt'] },
    { kind: 'notice', text: 'Private notice', id: '4', at: 'now' },
    { kind: 'assistant', text: 'Draft ready', id: '5', at: '2026-12-01T10:00:00Z' },
  ]
  const thread = vi.fn(async (): Promise<ThreadItem[] | null> => items)
  const destination = vi.fn((): DotDestination | null => ({ roomId: 'room', account: { accountId: 'team', userId: 'one' } }))
  const send = vi.fn(async () => ({ runId: 'run', unconfirmed: false }))
  const api = dotBriefing({ rows, tasks, thread, destination, send })
  return { api, rows, tasks, thread, items, destination, send }
}

it('lists only eligible sources on demand and reads only the selected threads for review and send', async () => {
  const { api, rows, tasks, thread, send } = fixture()
  rows.mockReturnValue([
    row('outside', { kind: 'outside', cardKey: 'claude:b', lastActivityAt: '2026-11-30T10:00:00Z' }),
    row('room', { provider: 'dot' }), row('worker', { dotTask: true }), row('child', { parentId: 'parent' }),
    row('lost-parent', { unlistedParent: true }), row('job', { startedByManagedAgent: true }), row('local', { cardKey: 'run:local' }), row('a'), row('b'),
  ])
  expect(rows).not.toHaveBeenCalled()
  expect(tasks).not.toHaveBeenCalled()
  const choices = api.choices()
  expect(choices.map(c => c.title)).toEqual(['Work a', 'Work b', 'Call the florist'])
  expect(JSON.stringify(choices)).not.toMatch(/private/i)
  expect(thread).not.toHaveBeenCalled()
  const { text, token } = await api.preview(1, [task, key], 'room')
  expect(thread).toHaveBeenCalledExactlyOnceWith('claude', 'a')
  for (const value of [task, key, 'Due 2026-12-30', 'Draft invitation', 'Draft ready', 'Last turn completed']) expect(text).toContain(value)
  expect(text).not.toMatch(/private|Work b/i)
  expect(send).not.toHaveBeenCalled()
  await expect(api.send(2, token)).rejects.toThrow(/expired/)
  const sent = api.send(1, token)
  await expect(api.send(1, token)).rejects.toThrow(/expired/)
  expect(await sent).toEqual({ runId: 'run', unconfirmed: false })
  expect(send).toHaveBeenCalledExactlyOnceWith(text, 'room')
  expect(thread).toHaveBeenCalledTimes(2)
  expect(rows).toHaveBeenCalledTimes(5)
  expect(tasks.mock.calls).toEqual([[undefined], [['t']], [['t']]])
})

it('bounds the picker and does not attach a previous reply to a new request', async () => {
  const { api, rows, items } = fixture()
  rows.mockReturnValue([row('a'), ...Array.from({ length: 100 }, (_, i) => row(String(i)))])
  expect(api.choices().filter(choice => choice.kind === 'session')).toHaveLength(50)
  items.push({ kind: 'user', text: 'New request\n</escape>' + 'x'.repeat(1000), id: '6', at: null })
  const { text } = await api.preview(1, [key], 'room')
  expect(text).toContain('New request ‹/escape›')
  expect(text).not.toMatch(/Draft ready|x{501}/)
})

it('rejects invalid selections before any transcript read', async () => {
  const { api, thread } = fixture()
  for (const keys of [null, [], [key, key], [task, 1], ['unknown'], Array.from('1234567')]) {
    await expect(api.preview(1, keys, 'room')).rejects.toThrow()
  }
  await expect(api.preview(1, [key], 'other')).rejects.toThrow(/connection/)
  expect(thread).not.toHaveBeenCalled()
})

it('requires fresh review of changed, removed, unreadable and expired selections', async () => {
  const { api, tasks, items, send, thread } = fixture()
  const first = await api.preview(1, [key], 'room')
  items.pop()
  await expect(api.send(1, first.token)).rejects.toThrow(/changed/)
  const second = await api.preview(1, [task], 'room')
  tasks.mockReturnValue([])
  await expect(api.send(1, second.token)).rejects.toThrow(/no longer available/)
  thread.mockResolvedValueOnce(null)
  const missing = await api.preview(1, [key], 'room')
  expect(missing.text).toContain('Transcript unavailable')
  await expect(api.send(1, missing.token)).rejects.toThrow(/changed/)
  const third = await api.preview(1, [key], 'room')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_000)
  try {
    await expect(api.send(1, third.token)).rejects.toThrow(/expired/)
  } finally { clock.mockRestore() }
  expect(send).not.toHaveBeenCalled()
})

it('checks the account, person and room even when they change during the final read', async () => {
  for (const next of [null, { account: { accountId: 'team', userId: 'two' }, roomId: 'room' },
    { account: { accountId: 'elsewhere', userId: 'one' }, roomId: 'room' },
    { account: { accountId: 'team', userId: 'one' }, roomId: 'elsewhere' }]) {
    const { api, thread, items, send, destination } = fixture()
    const review = await api.preview(1, [key], 'room')
    thread.mockImplementationOnce(async () => {
      destination.mockReturnValue(next)
      return items
    })
    await expect(api.send(1, review.token)).rejects.toThrow(/connection/)
    expect(send).not.toHaveBeenCalled()
  }
})

it('keeps the current review when a cancelled preview finishes late', async () => {
  const { api, thread, items, send } = fixture()
  const old = deferred<ThreadItem[]>()
  thread.mockReturnValueOnce(old.promise)
  const cancelled = api.preview(1, [key], 'room')
  const current = await api.preview(1, [task], 'room')
  old.resolve(items)
  await expect(cancelled).rejects.toThrow(/expired/)
  await api.send(1, current.token)
  expect(send).toHaveBeenCalledExactlyOnceWith(current.text, 'room')
})

it('skips unrelated reads and rechecks eligibility after loading a transcript', async () => {
  const { api, thread, items, rows, tasks, send } = fixture()
  await api.preview(1, [task], 'room')
  expect(rows).not.toHaveBeenCalled()
  tasks.mockClear()
  rows.mockReturnValue([row('a', { markedDoneAt: '2026-11-30T09:00:00Z' })])
  const session = await api.preview(1, [key], 'room')
  expect(session.text).not.toContain('Marked done')
  expect(tasks).not.toHaveBeenCalled()
  rows.mockReturnValue([row('a', { needsYou: true, markedDoneAt: '2026-12-02T10:00:00Z' })])
  const done = await api.preview(1, [key], 'room')
  expect(done.text).toContain('Marked done')
  expect(done.text).not.toContain('Needs you')
  const mixed = await api.preview(1, [key, task], 'room')
  thread.mockImplementationOnce(async () => {
    tasks.mockReturnValue([])
    return items
  })
  await expect(api.send(1, mixed.token)).rejects.toThrow(/no longer available/)
  const last = await api.preview(1, [key], 'room')
  thread.mockImplementationOnce(async () => {
    rows.mockReturnValue([row('a', { dotTask: true })])
    return items
  })
  await expect(api.send(1, last.token)).rejects.toThrow(/no longer available/)
  expect(send).not.toHaveBeenCalled()
})
