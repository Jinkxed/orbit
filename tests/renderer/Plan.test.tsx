import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { beginDraftSubmission, newDraft, updateDraft, useDraft } from '../../src/renderer/composer/drafts'
import { deferred } from '../deferred'
import { LinkHost } from '../../src/renderer/links/LinkedWork'
import { cancelPendingLink, requestOpenLink, showLinks } from '../../src/renderer/links/LinkActions'
import { lookup, type Directory } from '../../src/renderer/links/directory'
import { acceptDaySnapshot, type DaySnapshot } from '../../src/shared/planDay'
import { SCHEDULE_KEY } from '../../src/shared/schedule'
import { dayStorageKey, type DayStorage } from '../../src/renderer/plan/DayStorage'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { LINKS_CHANGED } from '../../src/renderer/links/LinkedWork'
import { usePendingReminders } from '../../src/renderer/links/usePendingReminders'
import { broadcasts } from './helpers'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
  sessionStorage.clear()
})

const fixture = () => createFixtureBridge({ ...sampleSeed(), settings: { 'agent.preferred': 'claude' } })
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }))
const brief = () => within(screen.getByRole('region', { name: 'Day brief' }))

it('recovers a private note, linked session and independent composer across Home and Plan', async () => {
  const bridge = fixture()
  const list = vi.spyOn(bridge.links!, 'list')
  const alarms = vi.spyOn(bridge.links!, 'reminders')
  render(<App bridge={bridge} />)
  await screen.findByRole('region', { name: 'Needs you' })
  tab('Plan')
  await screen.findByRole('button', { name: 'Add task' })
  click('Ad hoc meeting')
  type('Meeting title', 'Renewal review')
  click('Add local meeting')
  type('My next steps', 'Confirm the revised timeline')
  fireEvent.click(brief().getByRole('button', { name: 'Linked work' }))
  await screen.findByLabelText('Find work')
  expect(alarms).not.toHaveBeenCalled()
  type('Find work', 'Harbor')
  fireEvent.click(await within(screen.getByRole('dialog')).findByText(/Harbor: review gate/))
  await screen.findByRole('button', { name: 'Unlink Harbor: review gate' })
  click('Close linked work')
  expect(screen.queryByLabelText(/Link the next new session/)).toBeNull()
  for (const name of ['Inbox', 'Focus & wrap-up', 'Templates']) expect(screen.queryByRole('button', { name })).toBeNull()
  const suggest = () => fireEvent.click(brief().getByTitle('Draft in composer'))
  suggest()
  const box = () => within(screen.getByRole('main')).getByRole('combobox', { name: 'Message' })
  await waitFor(() => expect(box()).toHaveTextContent('Renewal review'))
  expect(box()).not.toHaveTextContent('Confirm the revised timeline')
  suggest()
  expect(await screen.findByText('Review your current Plan draft before preparing another.')).toBeVisible()
  tab('Home')
  expect(box()).not.toHaveTextContent('Renewal review')
  list.mockClear()
  tab('Plan')
  expect(screen.queryByLabelText(/Link the next new session/)).toBeNull()
  expect(screen.getByLabelText('My next steps')).toHaveValue('Confirm the revised timeline')
  expect(box()).toHaveTextContent('Renewal review')
  await brief().findByRole('button', { name: 'Harbor: review gate' })
  expect(list).toHaveBeenCalledTimes(1)
  const [origin] = list.mock.calls[0]
  const change = (url: string) => window.dispatchEvent(new CustomEvent(LINKS_CHANGED, { detail: [url] }))
  change('orbit://meeting/other')
  expect(list).toHaveBeenCalledTimes(1)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  fireEvent(document, new Event('visibilitychange'))
  change(origin)
  change(origin)
  expect(list).toHaveBeenCalledTimes(1)
  hidden.mockReturnValue(false)
  fireEvent(document, new Event('visibilitychange'))
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
  fireEvent.click(brief().getByRole('button', { name: 'Linked work' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Unlink Harbor: review gate' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Unlink Harbor: review gate' })).toBeNull())
  type('Find work', 'Harbor')
  expect(await within(screen.getByRole('dialog')).findByText(/Harbor: review gate/)).toBeInTheDocument()
  click('Close linked work')
  await waitFor(() => expect(brief().queryByRole('button', { name: 'Harbor: review gate' })).toBeNull())
})

it('reads only named pending reminders, coalescing hidden changes and pausing off Tasks', async () => {
  const bridge = fixture()
  const emit = broadcasts(bridge)
  const read = vi.spyOn(bridge.links!, 'reminders')
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const hook = renderHook(active => usePendingReminders(bridge, active), { initialProps: false })
  await emit({ kind: 'reminders', ids: ['zero'] })
  expect(read).not.toHaveBeenCalled()
  hook.rerender(true)
  await waitFor(() => expect(hook.result.current).not.toBeNull())
  await emit({ kind: 'todos' })
  await emit({ kind: 'reminders', ids: ['one'] })
  hidden.mockReturnValue(true)
  await emit({ kind: 'reminders', ids: ['two'] })
  await emit({ kind: 'reminders', ids: ['two', 'three'] })
  expect(read.mock.calls).toEqual([[undefined], [['one']]])
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  hook.unmount()
  await emit({ kind: 'reminders', ids: ['four'] })
  expect(read.mock.calls).toEqual([[undefined], [['one']], [['two', 'three']]])
})

it('releases only an unsent review draft cleared by the editor', () => {
  const draft = newDraft()
  const hook = renderHook(() => useDraft(draft))
  const cancel = vi.fn()
  draft.onDiscard = cancel
  act(() => hook.result.current[1]('Review'))
  act(() => hook.result.current[1](''))
  expect(cancel).toHaveBeenCalledTimes(1)
  draft.onDiscard = cancel
  act(() => hook.result.current[1]('Another review'))
  // A voice-only send leaves the typed approval untouched.
  act(() => updateDraft(draft, { sending: true }))
  act(() => updateDraft(draft, { sending: false }))
  expect(draft.onDiscard).toBe(cancel)
  expect(beginDraftSubmission(draft)).toBe(true)
  act(() => hook.result.current[1](''))
  expect(cancel).toHaveBeenCalledTimes(1)
})

it('checks the owner for cold task links and older shift briefs without loading search candidates', async () => {
  const bridge = fixture()
  const alarms = vi.spyOn(bridge.links!, 'reminders')
  const [task] = (await bridge.todos.list()).todos
  const list = vi.spyOn(bridge.todos, 'list')
  const taskName = vi.spyOn(bridge.links!, 'task')
  const run = vi.spyOn(bridge.shifts, 'run')
  run.mockResolvedValue({ id: 'old', name: 'Past shift' } as NonNullable<Awaited<ReturnType<typeof bridge.shifts.run>>>)
  const resolve = lookup({ bridge, orbit: { todos: [] }, shifts: null, meetings: [] } as unknown as Directory)
  expect((await resolve({ kind: 'task', objectKey: task.id }))?.name).toBe(task.text)
  expect(taskName).toHaveBeenCalledExactlyOnceWith(task.id)
  expect(list).not.toHaveBeenCalled()
  expect((await resolve({ kind: 'shift', objectKey: 'old' }))?.name).toBe('Past shift')
  expect(run).toHaveBeenCalledExactlyOnceWith('old')
  expect(alarms).not.toHaveBeenCalled()
})

it('a later native destination supersedes an in-flight object link', async () => {
  const bridge = fixture()
  const key = deferred<string | null>()
  vi.spyOn(bridge.links!, 'key').mockReturnValue(key.promise)
  const navigate = vi.fn()
  const data = { bridge, orbit: { todos: (await bridge.todos.list()).todos } } as unknown as Directory
  render(<LinkHost data={data} navigate={navigate} />)
  act(() => { requestOpenLink('orbit://task/t1') })
  expect(bridge.links!.key).toHaveBeenCalledTimes(1)
  act(() => { cancelPendingLink() })
  await act(async () => { key.resolve('t1') })
  expect(navigate).not.toHaveBeenCalled()
})

it('removes a backlink created before a mirrored meeting gained a shared ID', async () => {
  const bridge = fixture()
  const api = bridge.links!
  const task = await api.address('task', 't1')
  const old = await api.address('meeting', 'prior')
  const current = await api.address('meeting', 'current')
  await api.change(old, task, 'link')
  const data = { bridge, orbit: { todos: (await bridge.todos.list()).todos },
    meetings: [{ id: 'current', aliases: ['prior'], title: 'Review' }] } as unknown as Directory
  render(<LinkHost data={data} navigate={vi.fn()} />)
  act(() => { showLinks({ kind: 'meeting', objectKey: 'current' }) })
  const remove = await screen.findByRole('button', { name: /^Unlink / })
  type('Find work', task)
  fireEvent.keyDown(screen.getByLabelText('Find work'), { key: 'Enter' })
  await waitFor(() => expect(remove).toBeEnabled())
  expect(await api.list(current)).toEqual([])
  fireEvent.click(remove)
  await waitFor(() => expect(screen.queryByRole('button', { name: /^Unlink / })).toBeNull())
  expect(await api.list(old)).toEqual([])
  expect(await api.list(task)).toEqual([])
})

it.each([false, true])('uses the Focus commitment’s meeting for a new session unless unchecked (%s)', async (remove) => {
  const day = '2026-12-10'
  const time = (clock: string) => Date.parse(day + 'T' + clock + 'Z')
  vi.spyOn(Date, 'now').mockReturnValue(time('11:00'))
  const calendarId = 'studio'
  const snapshot: DaySnapshot = {
    account: { provider: 'sample calendar', id: 'synthetic', label: 'Studio' },
    day, zone: 'UTC', capturedAt: time('08:30'), coverage: 'complete', unresolved: 0,
    calendars: [{ id: calendarId, title: 'Studio', visibility: 'included' }],
    occurrences: ([
      ['guide', 'Guide review', '09:00', '10:00'],
      ['sketch', 'Sketch review', '12:00', '13:00'],
    ] as const).map(([eventId, title, start, end]) => ({
      calendarId, eventId, title, start: time(start), end: time(end),
      busy: true, allDay: false, cancelled: false, private: false,
    })),
    evidence: [{
      calendarId, eventId: 'guide', source: 'Sample notes', reference: 'guide-notes', claims: [
        { kind: 'commitment', side: 'mine', action: 'Share the updated guide', owner: 'Avery', quote: 'I will share the updated guide.' },
      ],
    }],
  }
  const IDs = ['guide-meeting', 'sketch-meeting']
  const account = acceptDaySnapshot(undefined, snapshot, new Set(), () => IDs.shift()!)
  const saved: DayStorage = { accounts: [account], active: account.key, revoked: [], adHoc: [] }
  localStorage.setItem(dayStorageKey, JSON.stringify(saved))
  const bridge = createFixtureBridge({ ...sampleSeed(), settings: {
    'agent.preferred': 'claude', 'composer.folder': '/synthetic/studio', 'composer.openStarted': 'stay',
    [SCHEDULE_KEY]: JSON.stringify({ days: [1, 2, 3, 4, 5], start: '08:00', end: '17:00', timeZone: 'UTC' }),
  } })
  bridge.sessions.folders = async () => ['/synthetic/studio']
  vi.spyOn(bridge.sessions, 'checkFolder').mockResolvedValue(null)
  const start = vi.spyOn(bridge.sessions, 'start')
  const change = vi.spyOn(bridge.links!, 'change')
  render(<App bridge={bridge} />)
  await screen.findByRole('tab', { name: 'Plan' })
  tab('Plan')
  expect(await brief().findByRole('heading', { name: 'Focus', level: 1 })).toBeVisible()
  click('Draft follow-up')
  const choiceLabel = 'Link this follow-up session to Guide review'
  const choice = screen.getByRole('checkbox', { name: choiceLabel })
  expect(choice).toBeChecked()
  fireEvent.click(screen.getByRole('button', { name: /Sketch review/ }))
  expect(brief().getByRole('heading', { name: 'Sketch review', level: 1 })).toBeVisible()
  expect(choice).toBeChecked()
  expect(change).not.toHaveBeenCalled()
  if (remove) fireEvent.click(choice)
  click('Send')
  await waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    text: expect.stringContaining('Share the updated guide'),
  })))
  await waitFor(() => expect(screen.queryByRole('checkbox', { name: choiceLabel })).toBeNull())
  if (remove) expect(change).not.toHaveBeenCalled()
  else await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith(
    'orbit://meeting/guide-meeting', expect.stringMatching(/^orbit:\/\/session\/claude\//), 'link',
  ))
})

it('links each Plan send and quick task to the displayed moment, even across a delayed start', async () => {
  const bridge = createFixtureBridge({ ...sampleSeed(), settings: {
    'agent.preferred': 'claude', 'composer.folder': '/synthetic/studio', 'composer.openStarted': 'stay',
  } })
  bridge.sessions.folders = async () => ['/synthetic/studio']
  vi.spyOn(bridge.sessions, 'checkFolder').mockResolvedValue(null)
  const change = vi.spyOn(bridge.links!, 'change')
  const create = vi.spyOn(bridge.todos, 'create')
  const hostStart = bridge.sessions.start
  const accepted = deferred()
  const start = vi.spyOn(bridge.sessions, 'start').mockImplementationOnce(async input => {
    await accepted.promise
    return hostStart(input)
  })
  render(<App bridge={bridge} />)
  await screen.findByRole('region', { name: 'Needs you' })
  tab('Plan')
  await screen.findByRole('button', { name: 'Add task' })
  click('Ad hoc meeting')
  type('Meeting title', 'Studio planning')
  click('Add local meeting')
  const send = async (text: string) => {
    const box = within(screen.getByRole('main')).getByRole('combobox', { name: 'Message' })
    fireEvent.change(box, { target: { value: text } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled())
    click('Send')
  }
  const pick = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }))
  const add = (text: string) => {
    click('Add task')
    expect(screen.getByLabelText('New todo')).toHaveFocus()
    type('New todo', text)
    fireEvent.keyDown(screen.getByLabelText('New todo'), { key: 'Enter' })
  }
  add('Reserve the studio')
  await brief().findByRole('button', { name: 'Reserve the studio' })
  const [origin, task] = change.mock.calls[0]
  expect(task).toMatch(/^orbit:\/\/task\//)
  expect(create).toHaveBeenCalledExactlyOnceWith({ text: 'Reserve the studio', dueOn: null })
  type('My next steps', 'Keep this private')
  await send('Get my emails and context for this meeting')
  await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
  expect(start.mock.calls[0][0].text).toContain('Get my emails and context for this meeting')
  expect(start.mock.calls[0][0].text).toContain('Studio planning')
  expect(start.mock.calls[0][0].text).not.toContain('Keep this private')
  pick(/Morning work/)
  await act(async () => accepted.resolve())
  await waitFor(() => expect(change).toHaveBeenCalledTimes(2))
  expect(change.mock.calls[1]).toEqual([origin, expect.stringMatching(/^orbit:\/\/session\//), 'link'])
  expect(brief().queryByText('Reserve the studio')).toBeNull()
  add('Pick a time')
  await brief().findByRole('button', { name: 'Pick a time' })
  const morning = change.mock.calls[2][0]
  expect(morning).not.toBe(origin)
  const taskName = vi.spyOn(bridge.links!, 'task')
  const list = vi.spyOn(bridge.links!, 'list')
  await send('List priorities')
  await waitFor(() => expect(change).toHaveBeenCalledTimes(4))
  await send('Review the timeline')
  await waitFor(() => expect(change).toHaveBeenCalledTimes(5))
  expect(taskName).not.toHaveBeenCalled()
  expect(list).not.toHaveBeenCalled()
  expect(change.mock.calls.slice(3).map(([from]) => from)).toEqual([morning, morning])
  pick(/Studio planning/)
  await brief().findByRole('button', { name: 'Reserve the studio' })
  expect(brief().queryByText('Pick a time')).toBeNull()
  tab('Home')
  await send('Separate work')
  await waitFor(() => expect(start).toHaveBeenCalledTimes(4))
  expect(change).toHaveBeenCalledTimes(5)
  act(() => { requestOpenLink(morning) })
  const day = within(await screen.findByRole('region', { name: 'Day brief' }))
  await day.findByRole('heading', { name: 'Morning work' })
  await day.findByRole('button', { name: 'Pick a time' })
})

it('resolves multiple Focus backlinks in the Plan zone with one schedule read', async () => {
  const bridge = fixture()
  const get = vi.spyOn(bridge.settings, 'get').mockResolvedValue(JSON.stringify({
    days: [1, 2, 3, 4, 5], start: '08:00', end: '17:00', timeZone: 'America/Los_Angeles',
  }))
  const resolve = lookup({ bridge, meetings: [] } as unknown as Directory)
  const items = await Promise.all(['00:00', '00:30'].map(clock =>
    resolve({ kind: 'meeting', objectKey: 'plan-focus-' + Date.parse('2026-12-11T' + clock + 'Z') })))
  expect(get).toHaveBeenCalledExactlyOnceWith(SCHEDULE_KEY)
  expect(items[0]?.name).toContain('Focus · Dec 10, 2026')
  expect(items[1]?.name).not.toBe(items[0]?.name)
})

it('clears a saved task after a failed link without creating a duplicate', async () => {
  const bridge = fixture()
  const create = vi.spyOn(bridge.todos, 'create')
  const saved = deferred<boolean>()
  const write = vi.spyOn(bridge.links!, 'change').mockReturnValue(saved.promise)
  render(<App bridge={bridge} />)
  await screen.findByRole('region', { name: 'Needs you' })
  tab('Plan')
  await screen.findByRole('button', { name: 'Add task' })
  fireEvent.click(screen.getByRole('button', { name: /Wrap-up/ }))
  click('Add task')
  type('New todo', 'Send summary')
  fireEvent.keyDown(screen.getByLabelText('New todo'), { key: 'Enter' })
  await waitFor(() => expect(write).toHaveBeenCalledOnce())
  tab('Home')
  await act(async () => saved.reject(new Error('Unavailable')))
  tab('Plan')
  expect(await screen.findByText(/Task saved in Tasks/)).toBeVisible()
  fireEvent.click(await screen.findByRole('button', { name: 'Add task' }))
  expect(screen.getByLabelText('New todo')).toHaveValue('')
  fireEvent.keyDown(screen.getByLabelText('New todo'), { key: 'Enter' })
  expect(create).toHaveBeenCalledTimes(1)
})

it('appends a new task without reading existing links or clearing a newer draft', async () => {
  const bridge = fixture()
  const api = bridge.links!
  const list = vi.spyOn(api, 'list')
  const key = vi.spyOn(api, 'key')
  const save = api.change
  const ready = deferred()
  const change = vi.spyOn(api, 'change')
  render(<App bridge={bridge} />)
  await screen.findByRole('region', { name: 'Needs you' })
  tab('Plan')
  fireEvent.click(await screen.findByRole('button', { name: 'Add task' }))
  const enter = () => fireEvent.keyDown(screen.getByLabelText('New todo'), { key: 'Enter' })
  type('New todo', 'First item')
  enter()
  await brief().findByRole('button', { name: 'First item' })
  list.mockClear()
  key.mockClear()
  change.mockImplementationOnce(async (...args) => { await ready.promise; return save(...args) })
  type('New todo', 'Second item')
  enter()
  await waitFor(() => expect(change).toHaveBeenCalledTimes(2))
  type('New todo', 'Third item')
  type('Due date', '2027-01-05')
  await act(async () => ready.resolve())
  expect(brief().getByText('Second item')).toBeVisible()
  expect(screen.getByLabelText('New todo')).toHaveValue('Third item')
  expect(screen.getByLabelText('Due date')).toHaveValue('2027-01-05')
  expect(list).not.toHaveBeenCalled()
  expect(key).not.toHaveBeenCalled()
})
