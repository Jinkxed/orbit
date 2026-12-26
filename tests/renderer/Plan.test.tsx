import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { beginDraftSubmission, newDraft, updateDraft, useDraft } from '../../src/renderer/composer/drafts'
import { deferred } from '../deferred'
import { LinkHost } from '../../src/renderer/links/LinkedWork'
import { cancelPendingLink, requestOpenLink, showLinks } from '../../src/renderer/links/LinkActions'
import { lookup, type Directory } from '../../src/renderer/links/directory'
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
  fireEvent.click(screen.getByLabelText(/Link the next new session/))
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
  expect(screen.getByLabelText(/Link the next new session/)).toBeChecked()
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
  const run = vi.spyOn(bridge.shifts, 'run')
  run.mockResolvedValue({ id: 'old', name: 'Past shift' } as NonNullable<Awaited<ReturnType<typeof bridge.shifts.run>>>)
  const resolve = lookup({ bridge, orbit: { todos: [] }, shifts: null, meetings: [] } as unknown as Directory)
  expect((await resolve({ kind: 'task', objectKey: task.id }))?.name).toBe(task.text)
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
