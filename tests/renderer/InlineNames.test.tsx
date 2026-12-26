import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import * as orbitLinks from '../../src/shared/orbitLinks'
import { SCHEDULE_KEY } from '../../src/shared/schedule'
import type { ShiftRun } from '../../src/shared/shifts'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { InlineName, InlineNamesProvider } from '../../src/renderer/links/InlineNames'
import type { Directory } from '../../src/renderer/links/directory'
import { Covered } from '../../src/renderer/state/covered'
import { deferred } from '../deferred'
import { broadcasts } from './helpers'

const turn = () => act(async () => {})
const visibility = () => act(async () => { document.dispatchEvent(new Event('visibilitychange')) })

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

async function fixture() {
  const bridge = createFixtureBridge(sampleSeed())
  const emit = broadcasts(bridge)
  const { todos } = await bridge.todos.list()
  const orbit = {
    todos,
    boardLayout: { groups: [{ id: 'demo', label: 'Sample group' }] },
    taskGroups: [],
    siteLayout: null,
  } as unknown as Directory['orbit']
  const data: Directory = { bridge, orbit, shifts: null, meetings: [{ id: 'demo', title: 'Sample meeting', aliases: ['renamed'] }] }
  const api = bridge.links!
  const key = vi.spyOn(api, 'key')
  const names = (children: ReactNode, covered = false, snapshot = data) => (
    <InlineNamesProvider data={snapshot}><Covered.Provider value={covered}>{children}</Covered.Provider></InlineNamesProvider>
  )
  return { bridge, emit, data, api, key, names }
}

it('shows a short plain title and shares both in-flight reads across duplicate links', async () => {
  const { api, key, names } = await fixture()
  const href = await api.address('reminder', 'demo')
  const pending = deferred<Awaited<ReturnType<typeof api.reminders>>>()
  const reminders = vi.spyOn(api, 'reminders').mockReturnValue(pending.promise)
  const view = render(names(<><p><InlineName href={href} /></p><p><InlineName href={href} /></p></>))
  await turn()
  expect(key).toHaveBeenCalledExactlyOnceWith(href)
  expect(reminders).toHaveBeenCalledExactlyOnceWith(['demo'])
  expect(screen.getAllByText(href)).toHaveLength(2)
  await act(async () => pending.resolve([{ id: 'demo', message: ` <b>\n ${'x'.repeat(70)}`, dueAt: 0, taskId: null, link: href }]))
  expect(screen.getAllByText(`<b> ${'x'.repeat(55)}…`)).toHaveLength(2)
  expect(view.container.querySelector('b')).toBeNull()
})

it('uses a keyed task lookup, held group and meeting alias and keeps label renders independent of board updates', async () => {
  const { bridge, data, api, key, names, emit } = await fixture()
  const task = data.orbit.todos[0]
  const taskRead = vi.spyOn(api, 'task').mockResolvedValue('Sample task')
  const todoList = vi.spyOn(bridge.todos, 'list')
  const groupList = vi.spyOn(bridge.board, 'layout')
  const taskHref = await api.address('task', task.id)
  const groupHref = await api.address('group', 'session:demo')
  const meetingHref = await api.address('meeting', 'renamed')
  const target = vi.spyOn(orbitLinks, 'desktopTarget')
  const labels = () => <><p><InlineName href={taskHref} /></p><p><InlineName href={groupHref} /></p><p><InlineName href={meetingHref} /></p></>
  const view = render(names(labels()))
  await turn()
  expect(screen.getByText('Sample task')).toBeVisible()
  expect(screen.getByText('Sample group')).toBeVisible()
  expect(screen.getByText('Sample meeting')).toBeVisible()
  const parses = target.mock.calls.length
  expect(parses).toBeGreaterThan(0)
  view.rerender(names(labels(), false, { ...data, orbit: { ...data.orbit } }))
  await emit({ kind: 'sessions', runIds: ['some-run'] })
  expect(target).toHaveBeenCalledTimes(parses)
  expect(key).toHaveBeenCalledTimes(3)
  expect(taskRead).toHaveBeenCalledExactlyOnceWith(task.id)
  expect(todoList).not.toHaveBeenCalled()
  expect(groupList).not.toHaveBeenCalled()
})

it('shares the Plan zone for simultaneous Focus previews and releases it on return', async () => {
  const { bridge, api, key, names } = await fixture()
  const get = vi.spyOn(bridge.settings, 'get').mockResolvedValue(JSON.stringify({
    days: [1, 2, 3, 4, 5], start: '08:00', end: '17:00', timeZone: 'America/Los_Angeles',
  }))
  const urls = await Promise.all(['00:00', '00:30'].map(clock =>
    api.address('meeting', 'plan-focus-' + Date.parse('2026-12-11T' + clock + 'Z'))))
  const second = deferred<string | null>()
  key.mockResolvedValueOnce(await api.key(urls[0]!)).mockReturnValueOnce(second.promise)
  const labels = urls.map(href => <p key={href}><InlineName href={href} /></p>)
  const view = render(names(labels))
  await turn()
  expect(screen.getAllByText(/Focus · Dec 10, 2026/)).toHaveLength(1)
  await act(async () => second.resolve(await api.key(urls[1]!)))
  expect(screen.getAllByText(/Focus · Dec 10, 2026/)).toHaveLength(2)
  expect(get).toHaveBeenCalledExactlyOnceWith(SCHEDULE_KEY)
  view.rerender(names(null))
  view.rerender(names(labels))
  await turn()
  expect(get).toHaveBeenCalledTimes(2)
})

it('keeps cold, unavailable and unsupported links literal without broad reads', async () => {
  const { bridge, api, key, names } = await fixture()
  const hrefs = await Promise.all([
    api.address('task', 'missing'), api.address('group', 'site:missing'), api.address('site', '["collection","installation","site"]'),
  ])
  const fallbackReads = [vi.spyOn(bridge.todos, 'list'), vi.spyOn(bridge.sites, 'layout'), vi.spyOn(bridge.sites, 'list'),
    vi.spyOn(bridge.sites, 'refresh'), vi.spyOn(bridge, 'isDismissedSessionLink')]
  const unsupported = ['orbit://session/codex/sample', 'orbit://project/reserved', 'orbit://task/malformed/extra']
  render(names([...hrefs, ...unsupported].map(href => <p key={href}><InlineName href={href} /></p>)))
  await turn()
  for (const href of [...hrefs, ...unsupported]) expect(screen.getByText(href)).toBeVisible()
  expect(key.mock.calls).toEqual(hrefs.map(href => [href]))
  for (const read of fallbackReads) expect(read).not.toHaveBeenCalled()
})

it('waits to resolve hidden and covered links, and drops a replaced hidden link', async () => {
  const { api, key, names } = await fixture()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  const before = await api.address('meeting', 'old')
  const href = await api.address('meeting', 'demo')
  const view = render(names(<InlineName href={before} />))
  view.rerender(names(<InlineName href={href} />, true))
  expect(key).not.toHaveBeenCalled()
  hidden.mockReturnValue(false)
  await visibility()
  expect(key).not.toHaveBeenCalled()
  view.rerender(names(<InlineName href={href} />))
  await turn()
  expect(key).toHaveBeenCalledExactlyOnceWith(href)
  expect(screen.getByText('Sample meeting')).toBeVisible()
})

it.each(['hidden', 'covered'])('defers the title read when %s during opaque address resolution', async state => {
  const { api, key, names } = await fixture()
  const href = await api.address('reminder', 'demo')
  const pending = deferred<string>()
  key.mockReturnValueOnce(pending.promise)
  const reminders = vi.spyOn(api, 'reminders')
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const label = <InlineName href={href} />
  const view = render(names(label))
  if (state === 'hidden') {
    hidden.mockReturnValue(true)
    await visibility()
  } else view.rerender(names(label, true))
  await act(async () => pending.resolve('demo'))
  expect(reminders).not.toHaveBeenCalled()
  if (state === 'hidden') {
    hidden.mockReturnValue(false)
    await visibility()
  } else view.rerender(names(label))
  await turn()
  expect(key).toHaveBeenCalledExactlyOnceWith(href)
  expect(reminders).toHaveBeenCalledExactlyOnceWith(['demo'])
})

it('keeps the new href literal on failure when the previous title arrives late', async () => {
  const { bridge, api, key, names } = await fixture()
  const before = await api.address('shift', 'old')
  const href = await api.address('shift', 'new')
  const pending = deferred<ShiftRun>()
  const shift = vi.spyOn(bridge.shifts, 'run').mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('gone'))
  const view = render(names(<InlineName href={before} />))
  await turn()
  expect(shift).toHaveBeenCalledExactlyOnceWith('old')
  view.rerender(names(<InlineName href={href} />))
  expect(screen.getByText(href)).toBeVisible()
  await act(async () => pending.resolve({ id: 'old', name: 'Previous shift', startedAt: '2026-01-01', stopped: true, items: [] }))
  expect(view.container.textContent).toBe(href)
  expect(key.mock.calls).toEqual([[before], [href]])
})

it('drops a pending site title on account change without rereading other links', async () => {
  const { api, emit, key, names } = await fixture()
  const href = await api.address('site', 'chatgpt-sites:demo')
  const meeting = await api.address('meeting', 'demo')
  const pending = deferred<{ key: string; title: string }>()
  const site = api.site = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(null)
  const view = render(names(<><p><InlineName href={href} /></p><p><InlineName href={meeting} /></p></>))
  await turn()
  expect(site).toHaveBeenCalledExactlyOnceWith('chatgpt-sites:demo')
  await emit({ kind: 'sites', accountChanged: true })
  await act(async () => pending.resolve({ key: 'chatgpt-sites:demo', title: 'Previous account title' }))
  expect(site).toHaveBeenCalledTimes(2)
  expect(key.mock.calls.filter(([url]) => url === meeting)).toHaveLength(1)
  expect(view.container.textContent).toBe(href + 'Sample meeting')
})
