import { createRef } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import orbitIcon from '../../build/AppIcon.icon/Assets/Vortex.svg'
import { Agents } from '../../src/renderer/agents/Agents'
import { REVIEWER, type PortableBridge, type AgentDraft, type DraftList } from '../../src/shared/portableAgents'
import type { ManagedBridge, ManagedState } from '../../src/shared/managedRuns'
import type { CalendarBridge } from '../../src/shared/calendarAgent'
import { buildInboxPrompt } from '../../src/shared/planWorkflows'
import type { ChangeEvent } from '../../src/shared/types'
import { deferred } from '../deferred'

function mount(managed?: ManagedBridge, onRefresh?: () => Promise<void>, calendarAgent?: CalendarBridge) {
  const listeners = new Set<(event: ChangeEvent) => void>()
  const change = (event: ChangeEvent) => listeners.forEach((listener) => listener(event))
  const drafts: AgentDraft[] = []
  const localSchedules: NonNullable<DraftList['localSchedules']> = {}
  const api: PortableBridge = {
    managed,
    list: vi.fn(async () => ({ drafts: [...drafts], problems: [], model: 'test-model', localSchedules: { ...localSchedules } })),
    save: vi.fn(),
    history: vi.fn(),
    archive: vi.fn(async ({ id }) => {
      const index = drafts.findIndex((d) => d.id === id)
      if (index < 0) throw new Error('Unknown agent')
      drafts.splice(index, 1)
      change({ kind: 'portable', archivedId: id })
    }),
    openHost: vi.fn(),
    importFile: vi.fn(async () => REVIEWER),
    exportFile: vi.fn(async () => true),
    generate: vi.fn(async () => REVIEWER),
    preview: vi.fn(async () => [
      { actual: 'flag', reason: 'Regression' },
      { actual: 'flag', reason: 'Unexpected' },
    ]),
  }
  const openRun = vi.fn()
  const onChange = (cb: (event: ChangeEvent) => void) => {
    listeners.add(cb)
    return () => void listeners.delete(cb)
  }
  const reviewRef = createRef<(definition: AgentDraft['definition']) => void>()
  render(<Agents reviewRef={reviewRef} bridge={{ portable: api, onChange, calendarAgent }} standing={null} errors={[]} running={[]} now={0}
    onRefresh={onRefresh ?? vi.fn()} onOpen={vi.fn()} onGoTo={({ ref }) => openRun(ref.id)} />)
  return {
    api,
    review: (definition: AgentDraft['definition']) => act(() => reviewRef.current!(definition)),
    openRun,
    refresh: () => act(async () => change({ kind: 'managed' })),
    update: (...events: ChangeEvent[]) => act(async () => events.forEach(change)),
    async scheduleRow(time: string | null) {
      localSchedules.a = time === null ? null : { time, cadence: 'daily' }
      await act(async () => change({ kind: 'portable' }))
    },
    async chatDraft(definition: AgentDraft['definition'] = REVIEWER, imported?: true) {
      drafts.push({ id: drafts.length ? String(drafts.length + 1) : 'a', revision: 1, definition, imported, updatedAt: '2026-12-17T00:00:00Z' })
      await act(async () => change({ kind: 'portable' }))
    },
  }
}
const click = async (text: string) => fireEvent.click(await screen.findByText(text))

it('keeps a covered calendar draft reachable in Idle without asking for approval', async () => {
  const { api, update } = mount()
  vi.mocked(api.list).mockResolvedValue({
    drafts: [{ id: 'proposal', revision: 1, updatedAt: '', definition: {
      schemaVersion: 2, name: 'Calendar Agent', instructions: 'Review the day',
    } }],
    calendarDuplicates: { candidates: ['proposal'], ids: ['proposal'] },
    problems: [], model: null,
  })
  await update({ kind: 'portable' })
  expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull()
  const idle = within(screen.getByRole('region', { name: 'Idle' }))
  expect(idle.getByRole('button', { name: /Already set up in Plan.*View draft/ })).toBeVisible()
})

it('opens a chat draft, sends only on request, clears stale results and keeps the host mapping out of exports', async () => {
  const { api, chatDraft } = mount()
  expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull()
  await chatDraft()
  const section = within(screen.getByRole('region', { name: 'Needs you' }))
  expect(section.getByText('1')).toBeVisible()
  const heading = section.getByRole('heading', { name: 'Needs you' })
  expect(heading).toBeVisible()
  expect(heading.parentElement?.querySelector('img')).toBeNull()
  const draft = within(section.getByRole('listitem', { name: REVIEWER.name }))
  expect(draft.getByRole('img', { name: 'Orbit Managed' })).toHaveAttribute('src', orbitIcon)
  fireEvent.click(section.getByText(REVIEWER.name))
  expect(api.preview).not.toHaveBeenCalled()
  await click('Test examples')
  await screen.findByText(/Mismatch/)
  expect(api.preview).toHaveBeenCalledWith(REVIEWER, 'test-model')
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New title' } })
  expect(screen.queryByText(/Mismatch/)).toBeNull()
  await click('Compare hosts')
  await screen.findByText(/No subscription created/)
  fireEvent.change(screen.getByPlaceholderText('owner/repository'), { target: { value: 'example/private' } })
  await screen.findByText('Copy instructions')
  expect(api.openHost).not.toHaveBeenCalled()
  await click('Back to draft')
  fireEvent.click(screen.getByRole('button', { name: /More actions for/ }))
  await click('Export')
  await click('Save JSON file')
  await waitFor(() => expect(api.exportFile).toHaveBeenCalledWith({ ...REVIEWER, name: 'New title' }))
  expect(api.save).not.toHaveBeenCalled()
})

it('keeps diff lines separate when editing an imported example', async () => {
  const { api, review } = mount()
  review(REVIEWER)
  await screen.findByLabelText('Example 1')
  const diff = '@@ login @@\n-validateExpiry()\n+return session'
  fireEvent.change(screen.getByLabelText('Example 1'), { target: { value: diff } })
  await click('Save draft')
  await waitFor(() => expect(api.save).toHaveBeenCalledWith(
    expect.objectContaining({ examples: [{ input: diff, expect: 'flag' }, REVIEWER.examples[1]] }),
    undefined,
    true,
  ))
})

it('edits and exports an interview draft without inventing a trigger, host or reviewer tests', async () => {
  const { api, review } = mount()
  const plan = { schemaVersion: 2 as const, name: 'Escalations', instructions: 'Summarize each escalation for me.' }
  review(plan)
  const input = await screen.findByLabelText('Instructions')
  expect(screen.queryByText('Examples')).toBeNull()
  expect(screen.queryByText('Compare hosts')).toBeNull()
  expect(screen.queryByText(/GitHub/)).toBeNull()
  const instructions = 'Summarize urgent messages and propose a response.'
  fireEvent.change(input, { target: { value: instructions } })
  await click('Export')
  await click('Save JSON file')
  await click('Save draft')
  expect(api.exportFile).toHaveBeenCalledWith({ ...plan, instructions })
  expect(api.save).toHaveBeenCalledWith({ ...plan, instructions }, undefined, true)
})

it('preserves unsupported imports for inspection without preview or setup and asks before discarding', async () => {
  const { api, review } = mount()
  review({ ...REVIEWER, continuity: 'persistent' })
  await screen.findByText('Compare hosts')
  expect(screen.queryByText('Test examples')).toBeNull()
  await click('Compare hosts')
  await screen.findByText(/Unsupported requirements/)
  expect(screen.queryByPlaceholderText('owner/repository')).toBeNull()
  await click('Back to draft')
  await click('Cancel')
  await click('Discard changes')
  expect(api.save).not.toHaveBeenCalled()
  expect(api.preview).not.toHaveBeenCalled()
})

const PLAN = { schemaVersion: 2 as const, name: 'Release watcher', instructions: 'Check upstream releases against the current integration.' }

it('confirms the saved agent in place, preserves edits on cancel and returns to the list after archive', async () => {
  const { api, chatDraft, scheduleRow } = mount()
  await chatDraft(PLAN)
  await scheduleRow('09:00')
  await chatDraft(REVIEWER)
  await click(PLAN.name)
  expect(screen.queryByText(/Forget/)).toBeNull()
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Unsaved name' } })
  fireEvent.click(screen.getByRole('button', { name: /More actions for/ }))
  await click('Archive')
  const dialog = within(await screen.findByRole('dialog', { name: 'Archive Release watcher?' }))
  expect(dialog.getByText(/delete any schedule.*Unsaved changes/)).toBeInTheDocument()
  fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
  expect(api.archive).not.toHaveBeenCalled()
  await waitFor(() => expect(screen.getByRole('button', { name: /More actions for/ })).toHaveFocus())
  expect(screen.getByLabelText('Name')).toHaveValue('Unsaved name')
  fireEvent.click(screen.getByRole('button', { name: /More actions for/ }))
  await click('Archive')
  await click('Archive agent')
  await screen.findByText(REVIEWER.name)
  expect(api.archive).toHaveBeenCalledExactlyOnceWith({ id: 'a', revision: 1 })
  expect(api.save).not.toHaveBeenCalled()
  expect(screen.queryByText(PLAN.name)).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('keeps the draft open if archive fails', async () => {
  const { api, chatDraft } = mount()
  await chatDraft(PLAN)
  vi.mocked(api.archive).mockRejectedValueOnce(new Error('This agent changed. Reopen it before continuing.'))
  await click(PLAN.name)
  fireEvent.click(screen.getByRole('button', { name: /More actions for/ }))
  await click('Archive')
  await click('Archive agent')
  expect(await screen.findByRole('alert')).toHaveTextContent(/agent changed/)
  await click('Cancel')
  expect(screen.getByLabelText('Name')).toHaveValue(PLAN.name)
  fireEvent.click(screen.getByRole('button', { name: /More actions for/ }))
  await click('Archive')
  expect(screen.queryByRole('alert')).toBeNull()
  await act(async () => api.archive({ id: 'a', revision: 1 }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByLabelText('Name')).toBeNull()
})

const CONFIG = { folder: '/fixture/project', provider: 'codex' as const, model: 'fixture-model', time: '09:30' }

const PROJECT = { folder: CONFIG.folder, folderId: 'fixture' }
const editSchedule = async () => fireEvent.click(await screen.findByRole('button', { name: 'Edit schedule' }))
const editWorkspace = async () => fireEvent.click(await screen.findByRole('button', { name: 'Edit run settings' }))

function localExecution(onRefresh?: () => Promise<void>) {
  const state: ManagedState = {
    binding: null, models: [{ provider: CONFIG.provider, id: CONFIG.model, label: 'Fixture Model', efforts: ['medium', 'high'] }],
    nextAt: null, timeZone: 'America/New_York', runId: null, busy: false, canRun: false,
    status: null, history: [], lastAttempt: null, lastAt: null, error: null,
  }
  const managed: ManagedBridge = {
    conversation: vi.fn(),
    answer: vi.fn(),
    state: vi.fn(async () => ({ ...state })),
    chooseFolder: vi.fn(async () => CONFIG.folder),
    reviewFolder: vi.fn(async folder => ({ project: { folder, folderId: 'fixture' }, timeZone: state.timeZone })),
    configure: vi.fn(async () => {}),
    schedule: vi.fn(async () => {}),
    investigate: vi.fn(), runNow: vi.fn(async () => {}),
    resetSession: vi.fn(async () => {}),
  }
  return { state, managed, ...mount(managed, onRefresh) }
}

it('refreshes the managed list and schedule labels even when nothing broadcasts, and keeps the last list on failure', async () => {
  const standing = vi.fn(async () => {})
  const { api, chatDraft } = mount(undefined, standing)
  await chatDraft(PLAN)
  const saved = await api.list()
  const button = screen.getByRole('button', { name: 'Refresh agents' })
  const stale = deferred<DraftList>()
  vi.mocked(api.list).mockReturnValueOnce(stale.promise).mockResolvedValueOnce({
    ...saved,
    localSchedules: { a: { time: '10:15', cadence: 'daily' } },
  })
  fireEvent.click(button)
  expect(button).toHaveAttribute('aria-busy', 'true')
  fireEvent.click(button)
  await screen.findByText(/Daily at 10:15/)
  expect(standing).toHaveBeenCalledTimes(2)
  expect(button).toHaveAttribute('aria-busy', 'false')
  await act(async () => stale.resolve(saved))
  expect(screen.getByText(/Daily at 10:15/)).toBeInTheDocument()

  vi.mocked(api.list).mockRejectedValueOnce(new Error('agent store unavailable'))
  fireEvent.click(button)
  expect(await screen.findByRole('alert')).toHaveTextContent('agent store unavailable')
  expect(screen.getByText(/Daily at 10:15/)).toBeInTheDocument()
  fireEvent.click(button)
  await screen.findByText(/Local draft/)
  expect(screen.queryByRole('alert')).toBeNull()
})

it('settles Refresh when a newer managed broadcast wins the list read', async () => {
  const { api, chatDraft, scheduleRow } = mount(undefined, async () => {})
  await chatDraft(PLAN)
  const stale = deferred<DraftList>()
  vi.mocked(api.list).mockReturnValueOnce(stale.promise)
  const button = screen.getByRole('button', { name: 'Refresh agents' })
  fireEvent.click(button)
  expect(button).toHaveAttribute('aria-busy', 'true')
  await scheduleRow('10:15')
  expect(button).toHaveAttribute('aria-busy', 'false')
  await act(async () => stale.reject(new Error('old error')))
  expect(screen.getByText(/Daily at 10:15/)).toBeInTheDocument()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('warns about another revision without replacing the open draft', async () => {
  const { api, chatDraft } = mount(undefined, async () => {})
  await chatDraft(PLAN)
  await click(PLAN.name)
  const next = await api.list()
  next.drafts[0] = { ...next.drafts[0]!, revision: 2, definition: { ...PLAN, name: 'Other revision' } }
  vi.mocked(api.list).mockResolvedValueOnce(next)
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Unsaved' } })
  fireEvent.click(screen.getByRole('button', { name: 'Refresh agents' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Revision 2 is available')
  expect(screen.getByLabelText('Name')).toHaveValue('Unsaved')
})

it('keeps a schedule-only edit through refresh and asks before discarding it', async () => {
  const { state, chatDraft } = localExecution(async () => {})
  state.binding = { ...CONFIG, token: 'approved', revision: 1, approved: true, enabled: false }
  await chatDraft(PLAN)
  await click(PLAN.name)
  await screen.findByText(/Schedule paused/)
  await editSchedule()
  fireEvent.change(screen.getByLabelText('Schedule time'), { target: { value: '07:15' } })
  const button = screen.getByRole('button', { name: 'Refresh agents' })
  fireEvent.click(button)
  await waitFor(() => expect(button).toHaveAttribute('aria-busy', 'false'))
  await click('Cancel')
  expect(screen.getByLabelText('Schedule time')).toHaveValue('07:15')
  expect(screen.getByText('Discard changes')).toBeInTheDocument()
})

it('refreshes an open managed schedule, keeps unsaved edits, and waits for the schedule read', async () => {
  const { state, managed, chatDraft } = localExecution(async () => {})
  state.binding = { ...CONFIG, token: 'approved', revision: 1, approved: true, enabled: false }
  await chatDraft(PLAN)
  expect(managed.state).not.toHaveBeenCalled()
  await click(PLAN.name)
  await screen.findByText(/Schedule paused/)
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Unsaved title' } })

  const refreshed = deferred<ManagedState>()
  vi.mocked(managed.state).mockReturnValueOnce(refreshed.promise)
  const button = screen.getByRole('button', { name: 'Refresh agents' })
  fireEvent.click(button)
  expect(button).toHaveAttribute('aria-busy', 'true')
  await act(async () => refreshed.resolve({
    ...state,
    binding: { ...state.binding!, enabled: true },
    nextAt: Date.parse('2026-12-19T14:30:00Z'),
  }))
  expect(await screen.findByText(/Next run/)).toBeInTheDocument()
  expect(screen.getByLabelText('Name')).toHaveValue('Unsaved title')
  expect(button).toHaveAttribute('aria-busy', 'false')

  vi.mocked(managed.state).mockRejectedValueOnce(new Error('schedule unavailable'))
  fireEvent.click(button)
  expect(await screen.findByRole('alert')).toHaveTextContent('schedule unavailable')
  expect(screen.getByText(/Next run/)).toBeInTheDocument()
})

it('keeps local execution actions and pickers at the schedule field size', async () => {
  const { state, chatDraft } = localExecution()
  state.binding = { ...CONFIG, token: 'scheduled', revision: 1, approved: true, enabled: true }
  state.runId = 'active'
  await chatDraft(PLAN)
  await click(PLAN.name)
  const panel = within(await screen.findByRole('region', { name: 'Local execution' }))
  await editSchedule()
  const field = await panel.findByLabelText('Schedule time')
  const size = field.closest('[data-size]')?.getAttribute('data-size')
  expect(size).toBe('sm')
  for (const button of panel.getAllByRole('button')) expect(button).toHaveAttribute('data-size', size)
})

it('approves a saved revision, enables and pauses explicitly, and opens the real session', async () => {
  const { state, managed, chatDraft, refresh, openRun } = localExecution()
  await chatDraft(PLAN)
  await click(PLAN.name)
  await screen.findByRole('region', { name: 'Local execution' })
  expect(await screen.findByRole('button', { name: 'Continue' })).toBeDisabled()
  expect(screen.queryByText('Approve revision 1')).toBeNull()
  await click('Choose project folder')
  fireEvent.click(await screen.findByRole('button', { name: /Provider and model:/ }))
  fireEvent.click(await screen.findByRole('option', { name: /Fixture Model/ }))
  await click('Continue')
  fireEvent.change(screen.getByLabelText('Schedule time'), { target: { value: CONFIG.time } })
  await click('Review changes')
  expect(await screen.findByLabelText('Enable schedule on approval')).toBeChecked()
  expect(managed.configure).not.toHaveBeenCalled()
  await click('Approve revision 1')
  await waitFor(() => expect(managed.configure).toHaveBeenCalledWith({ id: 'a', revision: 1 }, null, { ...CONFIG, effort: null, cadence: 'daily' }, PROJECT, { enable: true, timeZone: 'America/New_York' }))
  expect(managed.runNow).not.toHaveBeenCalled()
  expect(managed.schedule).not.toHaveBeenCalled()
  state.binding = { ...CONFIG, token: 'approved', revision: 1, approved: true, enabled: false }
  state.canRun = true
  await refresh()
  fireEvent.click(await screen.findByRole('switch', { name: 'Enable schedule' }))
  expect(managed.schedule).toHaveBeenCalledWith({ id: 'a', revision: 1 }, 'approved', true)
  state.binding = { ...state.binding, token: 'scheduled', enabled: true }
  state.nextAt = Date.parse('2026-12-19T14:30:00Z')
  await refresh()
  await screen.findByText(/Next run/)
  await click('Run now')
  expect(managed.runNow).toHaveBeenCalledWith({ id: 'a', revision: 1 }, 'scheduled')
  state.runId = 'real-run'
  state.busy = true
  state.canRun = false
  state.status = 'Working'
  await refresh()
  expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull()
  await click('Open session')
  expect(openRun).toHaveBeenCalledWith('real-run')
  fireEvent.click(await screen.findByRole('switch', { name: 'Pause schedule' }))
  expect(managed.schedule).toHaveBeenCalledWith({ id: 'a', revision: 1 }, 'scheduled', false)
})

it.each(['', '11:45'])('can approve a schedule edit to "%s" without enabling it', async time => {
  const { state, managed, chatDraft } = localExecution()
  state.binding = { ...CONFIG, token: 'paused', revision: 1, approved: true, enabled: false }
  await chatDraft(PLAN)
  await click(PLAN.name)
  await editSchedule()
  fireEvent.change(screen.getByLabelText('Schedule time'), { target: { value: time } })
  await click('Review changes')
  await screen.findByText('Approve settings')
  const enable = screen.queryByLabelText('Enable schedule on approval')
  if (time) {
    expect(enable).toBeChecked()
    fireEvent.click(enable!)
    await click('Back')
    await click('Review changes')
    expect(await screen.findByLabelText('Enable schedule on approval')).not.toBeChecked()
  } else expect(enable).toBeNull()
  await click('Approve settings')
  expect(managed.configure).toHaveBeenCalledExactlyOnceWith(
    { id: 'a', revision: 1 }, 'paused', { ...CONFIG, time: time || null, cadence: 'daily', effort: null }, PROJECT, { enable: false, timeZone: 'America/New_York' },
  )
})

it('preserves a pause when reapproving a folder with the same revision and equivalent cron timing', async () => {
  const { state, managed, chatDraft } = localExecution()
  const config = { ...CONFIG, time: null, cadence: 'cron' as const, cron: '*/30 * * * *' }
  state.binding = { ...config, token: 'paused', revision: 1, approved: false, enabled: false }
  await chatDraft(PLAN)
  await click(PLAN.name)
  await editSchedule()
  fireEvent.click(screen.getByRole('button', { name: /Repeat:/ }))
  fireEvent.click(await screen.findByRole('option', { name: 'Cron' }))
  fireEvent.change(screen.getByLabelText('Cron expression'), { target: { value: '*/30  * * * *' } })
  await click('Review changes')
  expect(await screen.findByLabelText('Enable schedule on approval')).not.toBeChecked()
  await click('Approve revision 1')
  expect(managed.configure).toHaveBeenCalledExactlyOnceWith(
    { id: 'a', revision: 1 }, 'paused', { ...config, effort: null }, PROJECT, { enable: false, timeZone: 'America/New_York' },
  )
})

it.each([
  ['0 9 * * MON-FRI', '0 9 * * 1-5'],
  ['0 9 * * *', '0 9 1-31 * 0-6'],
  ['0 9 * 4 *', '0 9 1-30 4 *'],
  ['0 9 31 1,3 *', '0 9 31 1-4 *'],
])('preserves a pause when rewriting %s as %s', async (cron, equivalent) => {
  const { state, chatDraft } = localExecution()
  state.binding = { ...CONFIG, time: null, cadence: 'cron', cron,
    token: 'paused', revision: 1, approved: true, enabled: false }
  await chatDraft(PLAN)
  await click(PLAN.name)
  await editSchedule()
  fireEvent.change(screen.getByLabelText('Cron expression'), { target: { value: equivalent } })
  await click('Review changes')
  expect(await screen.findByLabelText('Enable schedule on approval')).not.toBeChecked()
})

it('preserves a pause when specific days match the existing weekday schedule', async () => {
  const { state, chatDraft } = localExecution()
  state.binding = { ...CONFIG, cadence: 'weekdays', token: 'paused', revision: 1, approved: true, enabled: false }
  await chatDraft(PLAN)
  await click(PLAN.name)
  await editSchedule()
  fireEvent.click(screen.getByRole('button', { name: /Repeat:/ }))
  fireEvent.click(await screen.findByRole('option', { name: 'Specific days' }))
  const days = within(screen.getByRole('group', { name: 'Schedule days' }))
  for (const name of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']) fireEvent.click(days.getByRole('button', { name }))
  await click('Review changes')
  expect(await screen.findByLabelText('Enable schedule on approval')).not.toBeChecked()
})

it('blocks unsaved and stale revisions and keeps imported v2 plans in reference mode', async () => {
  const { state, managed, chatDraft, refresh } = localExecution()
  await chatDraft(PLAN)
  await click(PLAN.name)
  state.binding = { ...CONFIG, token: 'approved', revision: 1, approved: true, enabled: true }
  state.canRun = true
  await refresh()
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Working copy.' } })
  expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull()
  expect(screen.getByRole('switch', { name: 'Pause schedule' })).toBeEnabled()
  expect(managed.runNow).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: PLAN.instructions } })
  state.binding = { ...state.binding, approved: false, enabled: false }
  state.canRun = false
  state.error = 'Review and approve the saved revision.'
  await refresh()
  expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent(state.error)
  await click('Close')
  await chatDraft({ ...PLAN, name: 'Imported watcher' }, true)
  await click('Imported watcher')
  expect(screen.getByText('Revision 1 · Imported reference')).toBeInTheDocument()
  expect(screen.queryByRole('region', { name: 'Local execution' })).not.toBeInTheDocument()
})

it('shows active and paused schedule summaries from the list without reading each editor state', async () => {
  const { api, managed, chatDraft, scheduleRow, refresh } = localExecution()
  await chatDraft(PLAN)
  const row = screen.getByRole('button', { name: /Release watcher/ })
  expect(row).toHaveTextContent('Local draft · r1')
  await scheduleRow('09:30')
  expect(row).toHaveTextContent('Daily at 09:30 · r1')
  await scheduleRow(null)
  expect(row).toHaveTextContent('Schedule paused · r1')
  const reads = vi.mocked(api.list).mock.calls.length
  await refresh()
  expect(api.list).toHaveBeenCalledTimes(reads)
  expect(managed.state).not.toHaveBeenCalled()
})

it('edits selected days and opens the session from an older attempt', async () => {
  const { state, managed, chatDraft, openRun } = localExecution()
  state.binding = { ...CONFIG, token: 'scheduled', revision: 1, approved: true, enabled: true }
  state.history = [{
    id: 'history', at: Date.parse('2026-12-19T14:30:00Z'), trigger: 'scheduled',
    outcome: 'completed', runId: 'old-parent', sessionLink: null,
  }]
  await chatDraft(PLAN)
  await click(PLAN.name)
  await editSchedule()
  fireEvent.click(await screen.findByRole('button', { name: /Repeat:/ }))
  fireEvent.click(await screen.findByRole('option', { name: 'Specific days' }))
  const days = within(screen.getByRole('group', { name: 'Schedule days' }))
  const approve = screen.getByRole('button', { name: 'Review changes' })
  expect(approve).toBeDisabled()
  fireEvent.click(days.getByRole('button', { name: 'Sat' }))
  fireEvent.click(days.getByRole('button', { name: 'Mon' }))
  expect(days.getByRole('button', { name: 'Mon' })).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(approve)
  await click('Approve settings')
  await waitFor(() => expect(managed.configure).toHaveBeenCalledWith(
    { id: 'a', revision: 1 }, 'scheduled', { ...CONFIG, effort: null, cadence: 'custom', days: [1, 6] }, PROJECT, { enable: true, timeZone: 'America/New_York' },
  ))
  const history = within(screen.getByRole('region', { name: 'Recent runs' }))
  fireEvent.click(history.getByRole('button', { name: /Parent turn completed/ }))
  const details = within(screen.getByRole('region', { name: 'Run details' }))
  expect(details.getByText(/Scheduled/)).toBeVisible()
  expect(details.getByText('Parent turn completed')).toBeVisible()
  fireEvent.click(details.getByRole('button', { name: 'Open session' }))
  expect(openRun).toHaveBeenCalledWith('old-parent')
})

it('saves the selected effort and resets the choice when switching to a model without effort', async () => {
  const { state, managed, chatDraft, refresh } = localExecution()
  state.binding = { ...CONFIG, token: 'saved', revision: 1, approved: true, enabled: false }
  state.models.push({ provider: 'codex', id: 'without-effort', label: 'Without effort', efforts: [] })
  await chatDraft(PLAN)
  await click(PLAN.name)
  await editWorkspace()
  fireEvent.click(await screen.findByRole('button', { name: 'Reasoning effort: Provider default' }))
  expect(screen.queryByRole('option', { name: 'Low' })).toBeNull()
  fireEvent.click(await screen.findByRole('option', { name: 'High' }))
  await click('Review changes')
  await click('Approve settings')
  await waitFor(() => expect(managed.configure).toHaveBeenCalledWith(
    { id: 'a', revision: 1 }, 'saved', { ...CONFIG, effort: 'high', cadence: 'daily' }, PROJECT, { enable: false, timeZone: 'America/New_York' },
  ))

  state.binding = { ...state.binding, token: 'updated', effort: 'high' }
  await refresh()
  await editWorkspace()
  expect(await screen.findByRole('button', { name: 'Reasoning effort: High' })).toBeVisible()
  fireEvent.click(await screen.findByRole('button', { name: /Provider and model: .*Fixture Model/ }))
  fireEvent.click(await screen.findByRole('option', { name: /Without effort/ }))
  expect(screen.queryByRole('button', { name: /Reasoning effort/ })).toBeNull()
  await click('Review changes')
  await click('Approve settings')
  await waitFor(() => expect(managed.configure).toHaveBeenLastCalledWith(
    { id: 'a', revision: 1 }, 'updated', { ...CONFIG, model: 'without-effort', effort: null, cadence: 'daily' }, PROJECT, { enable: false, timeZone: 'America/New_York' },
  ))
})

it('shows the saved legacy handoff when recent runs are empty', async () => {
  const { state, chatDraft } = localExecution()
  state.binding = { ...CONFIG, token: 'approved', revision: 1, approved: true, enabled: false }
  state.lastAt = Date.parse('2026-12-19T14:30:00Z')
  state.lastAttempt = 'sent'
  await chatDraft(PLAN)
  await click(PLAN.name)
  const last = within(await screen.findByRole('region', { name: 'Last attempt' }))
  expect(last.getByText(/Sent to session/)).toBeVisible()
  expect(last.queryByText(/completed|manual|scheduled/i)).toBeNull()
})

it('validates a recurring schedule and clears the previous local time', async () => {
  const { state, managed, chatDraft } = localExecution()
  state.binding = { ...CONFIG, token: 'scheduled', revision: 1, approved: true, enabled: true }
  await chatDraft(PLAN)
  await click(PLAN.name)
  await editSchedule()
  fireEvent.click(await screen.findByRole('button', { name: /Repeat:/ }))
  fireEvent.click(await screen.findByRole('option', { name: 'Cron' }))
  const field = screen.getByLabelText('Cron expression')
  const approve = screen.getByRole('button', { name: 'Review changes' })
  fireEvent.change(field, { target: { value: '0 9 31 2 *' } })
  expect(approve).toBeDisabled()
  expect(screen.getByText(/never occurs/)).toBeVisible()
  const cron = '0 8,16 * * MON-FRI'
  fireEvent.change(field, { target: { value: cron } })
  fireEvent.click(approve)
  await click('Approve settings')
  await waitFor(() => expect(managed.configure).toHaveBeenCalledWith(
    { id: 'a', revision: 1 }, 'scheduled', { ...CONFIG, time: null, effort: null, cadence: 'cron', cron }, PROJECT, { enable: true, timeZone: 'America/New_York' },
  ))
})

it('inspects templates offline and hands a personalized copy to the ordinary editor without granting access', async () => {
  const { api, managed } = localExecution()
  await click('Templates')
  const library = screen.getByRole('region', { name: 'Agent templates' })
  expect(within(library).getByText('Sales meeting prep')).toBeVisible()
  await click('Calendar Agent')
  expect((screen.getByLabelText('Instructions') as HTMLTextAreaElement).value).toContain('workingHours')
  await click('Back to templates')
  for (const name of ['Product', 'Sales', 'Executive']) {
    const group = within(library).getByRole('region', { name })
    expect(within(group).getAllByRole('button')).toHaveLength(3)
  }
  for (const name of ["What's different today?", 'Decisions waiting on me', "Things I've delegated"]) {
    await click(name)
    expect((screen.getByLabelText('Instructions') as HTMLTextAreaElement).value).toContain('Return a private report here.')
    expect(screen.getByLabelText('Sources and scope')).toHaveValue('')
    expect(screen.getByText('Install as draft').closest('button')).toBeDisabled()
    await click('Back to templates')
  }
  await click('Project change briefing')
  expect(screen.getByText(/A proposed delay/)).toBeVisible()
  expect((screen.getByLabelText('Instructions') as HTMLTextAreaElement).value).toContain('Compare the latest project state')
  expect(screen.queryByText('Local execution')).toBeNull()
  expect(screen.getByText('Install as draft').closest('button')).toBeDisabled()
  await click('Back to templates')
  await click('Quiet deals')
  const scope = screen.getByLabelText('Sources and scope')
  fireEvent.change(scope, { target: { value: '  ' } })
  expect(screen.getByText('Install as draft').closest('button')).toBeDisabled()
  fireEvent.change(scope, { target: { value: ' Pipeline notes ' } })
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'My deals' } })
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Check the last 21 days.' } })
  expect(api.save).not.toHaveBeenCalled()
  expect(api.list).toHaveBeenCalledTimes(1)
  expect(api.generate).not.toHaveBeenCalled()
  expect(api.preview).not.toHaveBeenCalled()
  expect(managed.state).not.toHaveBeenCalled()
  const definition = { schemaVersion: 2 as const, name: 'My deals', instructions: 'Sources and scope: Pipeline notes\n\nCheck the last 21 days.' }
  vi.mocked(api.save).mockResolvedValueOnce({ id: 'fresh', revision: 1, definition, updatedAt: '' })
  await click('Install as draft')
  await screen.findByText(/Awaiting approval/)
  expect(vi.mocked(api.save).mock.calls).toEqual([[definition]])
  expect(screen.getByLabelText('Instructions')).toHaveValue(definition.instructions)
  expect(screen.queryByLabelText('Sources and scope')).toBeNull()
  expect(screen.getByText('Continue').closest('button')).toBeDisabled()
  expect(screen.queryByText('Approve revision 1')).toBeNull()
  expect(managed.chooseFolder).not.toHaveBeenCalled()
  expect(managed.configure).not.toHaveBeenCalled()
  expect(managed.schedule).not.toHaveBeenCalled()
  expect(managed.runNow).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'My revision' } })
  vi.mocked(api.save).mockResolvedValueOnce({ id: 'fresh', revision: 2, definition: { ...definition, name: 'My revision' }, updatedAt: '' })
  await click('Save draft')
  expect(api.save).toHaveBeenLastCalledWith({ ...definition, name: 'My revision' }, { id: 'fresh', revision: 1 }, undefined)
})

it('keeps a failed install editable and discards changes without mutating the template', async () => {
  const { api } = mount()
  await click('Templates')
  await click('Promise tracker')
  const initial = (screen.getByLabelText('Instructions') as HTMLTextAreaElement).value
  fireEvent.change(screen.getByLabelText('Sources and scope'), { target: { value: 'Meeting notes' } })
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'My edit' } })
  vi.mocked(api.save).mockRejectedValueOnce(new Error('Remove credentials from the definition.'))
  await click('Install as draft')
  const setup = screen.getByRole('complementary', { name: 'Template setup' })
  expect(await within(setup).findByRole('alert')).toHaveTextContent('Remove credentials')
  expect(screen.getByLabelText('Instructions')).toHaveValue('My edit')
  await click('Cancel')
  await click('Discard changes')
  await click('Promise tracker')
  expect(screen.getByLabelText('Instructions')).toHaveValue(initial)
  expect(screen.getByLabelText('Sources and scope')).toHaveValue('')
  await click('Back to templates')
  await click('Overview')
  expect(api.save).toHaveBeenCalledTimes(1)
})

it.each([
  ['Focus follow-up', 'one explicitly chosen follow-up'],
  ['End-of-day wrap-up', 'unfinished commitments'],
])('offers %s in the Agents library as a scoped private draft', async (name, task) => {
  const { api } = mount()
  await click('Templates')
  const productivity = screen.getByRole('region', { name: 'Productivity' })
  fireEvent.click(within(productivity).getByRole('button', { name: new RegExp(name) }))
  const instructions = screen.getByLabelText<HTMLTextAreaElement>('Instructions').value
  expect(instructions).toContain(task)
  expect(screen.getByRole('button', { name: 'Install as draft' })).toBeDisabled()
  expect(api.save).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('Sources and scope'), { target: { value: 'Today’s fixture session notes' } })
  vi.mocked(api.save).mockImplementation(async definition => ({ id: 'workflow', revision: 1, definition, updatedAt: '' }))
  await click('Install as draft')
  await screen.findByRole('button', { name: 'Close' })
  const saved = screen.getByLabelText<HTMLTextAreaElement>('Instructions').value
  expect(saved).toContain('Prepare a private review or draft here.')
  expect(saved).toContain('Do not send, change records or files, schedule actions or request additional access.')
  expect(saved).toContain('Today’s fixture session notes')
  expect(saved).toContain(task)
  expect(api.save).toHaveBeenCalledExactlyOnceWith({ schemaVersion: 2, name, instructions: saved })
})

const savedTemplatesKey = 'orbit.plan.workflows.v1.templates'
const savedWorkflow = {
  id: 'fixture-profile', origin: 'Calendar Agent', name: 'My meeting review',
  instructions: 'Summarize partner meetings.', meetingTypes: 'Partner reviews', exclusions: 'Personal meetings',
  sources: 'Fixture calendar in the work account', verbosity: 'Short', cadence: 'Friday at 09:00',
}

it('preserves saved Plan profile content and scope without enabling calendar sync', async () => {
  const original = JSON.stringify([savedWorkflow, { ...savedWorkflow, id: 'incomplete', name: 'Needs scope', sources: '' }])
  localStorage.setItem(savedTemplatesKey, original)
  const enable = vi.fn(async () => {})
  const { api } = mount(undefined, undefined, { enable, status: vi.fn(), pause: vi.fn() })
  await click('Templates')
  const savedProfiles = screen.getByRole('region', { name: 'Saved Plan templates' })
  fireEvent.click(within(savedProfiles).getByRole('button', { name: /Needs scope/ }))
  expect(screen.getByRole('button', { name: 'Install as draft' })).toBeDisabled()
  await click('Back to templates')
  await click(savedWorkflow.name)
  expect(screen.getByLabelText('Name')).toHaveValue(savedWorkflow.name)
  expect(screen.getByLabelText('Sources and scope')).toHaveValue(savedWorkflow.sources)
  expect(screen.getByLabelText('Instructions')).toHaveValue([
    savedWorkflow.instructions, 'Meeting types — Partner reviews', 'Exclusions — Personal meetings',
    'Detail level — Short', 'When to use — Friday at 09:00',
  ].join('\n\n'))
  expect(screen.getByRole('button', { name: 'Back to templates' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Enable Calendar Agent' })).toBeNull()
  expect(api.save).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('Sources and scope'), { target: { value: 'Partner calendar only' } })
  vi.mocked(api.save).mockImplementation(async definition => ({ id: 'saved-copy', revision: 1, definition, updatedAt: '' }))
  await click('Install as draft')
  await screen.findByRole('button', { name: 'Close' })
  expect(api.save).toHaveBeenCalledExactlyOnceWith({
    schemaVersion: 2, name: savedWorkflow.name, instructions: expect.stringContaining('Partner calendar only'),
  })
  const installed = screen.getByLabelText<HTMLTextAreaElement>('Instructions').value
  expect(installed).toContain('When to use — Friday at 09:00')
  expect(installed).not.toContain(savedWorkflow.sources)
  expect(enable).not.toHaveBeenCalled()
  expect(localStorage.getItem(savedTemplatesKey)).toBe(original)
})

it.each(['preset', 'saved profile'])('installs the inbox %s with an in-session briefing and no active schedule', async source => {
  const saved = source === 'saved profile'
  const scope = 'Fixture inbox in the work account since yesterday at 17:00'
  const name = saved ? 'My inbox review' : 'Overnight inbox'
  if (saved) localStorage.setItem(savedTemplatesKey, JSON.stringify([{
    ...savedWorkflow, name, origin: 'Overnight inbox', instructions: 'Use short replies.', sources: scope,
  }]))
  const { api, managed } = localExecution()
  await click('Templates')
  await click(name)
  const instructions = screen.getByLabelText<HTMLTextAreaElement>('Instructions')
  if (saved) {
    expect(screen.getByLabelText('Sources and scope')).toHaveValue(scope)
    expect(instructions.value).toContain('Use short replies.')
    expect(instructions.value).toContain('When to use — Friday at 09:00')
  } else {
    expect(instructions.value).toContain('an unanswered request')
    expect(screen.getByRole('button', { name: 'Install as draft' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Sources and scope'), { target: { value: scope } })
    fireEvent.change(instructions, { target: { value: 'Prioritize direct requests.' } })
  }
  expect(api.save).not.toHaveBeenCalled()
  const prompt = buildInboxPrompt(`Approved sources and scope — ${scope}\n\n${instructions.value}`)
  const definition = { schemaVersion: 2 as const, name, instructions: prompt }
  vi.mocked(api.save).mockResolvedValueOnce({ id: 'inbox-copy', revision: 1, definition, updatedAt: '' })
  await click('Install as draft')
  await screen.findByText(/Awaiting approval/)
  expect(api.save).toHaveBeenCalledExactlyOnceWith(definition)
  expect(screen.getByLabelText('Instructions')).toHaveValue(prompt)
  expect(prompt).toContain('Write a readable briefing in this session.')
  expect(prompt).toContain('private suggested reply')
  expect(prompt).not.toContain('orbit-plan/v1')
  expect(prompt).toContain('Perform read-only work.')
  expect(prompt).toContain('Never send a message, create an external draft')
  expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  expect(managed.chooseFolder).not.toHaveBeenCalled()
  expect(managed.configure).not.toHaveBeenCalled()
  expect(managed.schedule).not.toHaveBeenCalled()
  expect(managed.runNow).not.toHaveBeenCalled()
})

it('reviews changed effort without detaching a busy session or running on approval', async () => {
  const { state, managed, chatDraft, refresh, openRun } = localExecution()
  state.binding = { ...CONFIG, token: 'original', revision: 1, approved: true, enabled: false }
  state.runId = 'active'
  state.busy = true
  await chatDraft(PLAN)
  await click(PLAN.name)
  await editWorkspace()
  fireEvent.click(screen.getByRole('button', { name: 'Reasoning effort: Provider default' }))
  fireEvent.click(await screen.findByRole('option', { name: 'High' }))
  await click('Review changes')
  expect(await screen.findByLabelText('Enable schedule on approval')).not.toBeChecked()
  expect(screen.getByText('Provider default').tagName).toBe('DEL')
  expect(screen.getByText('High')).toBeVisible()
  expect(screen.getByText(/next run starts a new session/)).toBeVisible()
  expect(screen.getByText(/Wait for the current run/)).toBeVisible()
  expect(screen.queryByText('Approve settings')).toBeNull()
  await click('Open session')
  expect(openRun).toHaveBeenCalledWith('active')
  expect(managed.configure).not.toHaveBeenCalled()
  expect(managed.state).toHaveBeenCalledTimes(1)
  state.busy = false
  await refresh()
  await click('Approve settings')
  expect(managed.configure).toHaveBeenCalledExactlyOnceWith({ id: 'a', revision: 1 }, 'original',
    { ...CONFIG, cadence: 'daily', effort: 'high' }, PROJECT, { enable: false, timeZone: 'America/New_York' })
  expect(managed.runNow).not.toHaveBeenCalled()
  expect(managed.schedule).not.toHaveBeenCalled()
})

it('keeps schedule edits through export and a saved draft, and requires a fresh review after the binding changes', async () => {
  const { state, managed, api, chatDraft, refresh } = localExecution()
  state.binding = { ...CONFIG, token: 'active', revision: 1, approved: true, enabled: true }
  await chatDraft(PLAN)
  await click(PLAN.name)
  await editSchedule()
  fireEvent.change(screen.getByLabelText('Schedule time'), { target: { value: '10:15' } })
  fireEvent.click(screen.getByRole('button', { name: /More actions for/ }))
  await click('Export')
  await refresh()
  await refresh()
  expect(managed.state).toHaveBeenCalledTimes(1)
  await click('Back to draft')
  expect(managed.state).toHaveBeenCalledTimes(2)
  expect(screen.getByLabelText('Schedule time')).toHaveValue('10:15')
  await click('Review changes')
  await screen.findByText('Approve settings')
  const definition = { ...PLAN, instructions: 'Review the report.' }
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: definition.instructions } })
  expect(screen.getByText('Approve settings').closest('button')).toBeDisabled()
  vi.mocked(api.save).mockImplementationOnce(async () => {
    state.binding = { ...state.binding!, token: 'paused', enabled: false, approved: false }
    return { id: 'a', revision: 2, definition, updatedAt: '' }
  })
  await click('Save draft')
  await screen.findByText('Keep my edits')
  expect(screen.getByLabelText('Schedule time')).toHaveValue('10:15')
  expect(screen.getByText('Review changes').closest('button')).toBeDisabled()
  await click('Keep my edits')
  await click('Review changes')
  await click('Approve revision 2')
  expect(managed.configure).toHaveBeenCalledExactlyOnceWith({ id: 'a', revision: 2 }, 'paused',
    { ...CONFIG, time: '10:15', cadence: 'daily', effort: null }, PROJECT, { enable: true, timeZone: 'America/New_York' })
  expect(managed.reviewFolder).toHaveBeenCalledTimes(2)
})

it('keeps manual runs available for an idle follow-up and allows reset after the model becomes unavailable', async () => {
  const { state, managed, chatDraft, refresh } = localExecution()
  state.binding = { ...CONFIG, token: 'idle', revision: 1, approved: true, enabled: false }
  state.runId = 'conversation'
  state.needsYou = true
  state.canRun = true
  await chatDraft(PLAN)
  await click(PLAN.name)
  await screen.findByRole('button', { name: 'Open session' })
  await click('Run now')
  expect(managed.runNow).toHaveBeenCalledExactlyOnceWith({ id: 'a', revision: 1 }, 'idle')
  state.models = []
  state.canRun = false
  await refresh()
  expect(screen.queryByText('Run now')).toBeNull()
  await click('Session')
  await click('Use a new session…')
  expect(managed.resetSession).not.toHaveBeenCalled()
  await click('New session and pause')
  expect(managed.resetSession).toHaveBeenCalledExactlyOnceWith({ id: 'a', revision: 1 }, 'idle')
})

it('keeps the Agents editor idle until a change names its session or draft', async () => {
  const { state, managed, chatDraft, update } = localExecution()
  state.binding = { ...CONFIG, token: 'saved', revision: 1, approved: true, enabled: false }
  state.runId = 'bound'
  state.canRun = true
  await chatDraft(PLAN)
  await click(PLAN.name)
  const run = await screen.findByRole('button', { name: 'Run now' })
  expect(run).toBeEnabled()
  for (let i = 0; i < 8; i++) await update(
    { kind: 'sessions', runIds: ['streaming'] },
    { kind: 'outside', outsideIds: ['elsewhere'] },
    { kind: 'managed', agentId: 'other' },
    { kind: 'portable', savedId: 'other' },
    { kind: 'portable', configuredId: 'other' },
  )
  expect(managed.state).toHaveBeenCalledTimes(1)
  state.canRun = false
  state.busy = true
  state.status = 'Working in side sessions'
  await update({ kind: 'sessions', runIds: ['bound'] }, { kind: 'managed', agentId: 'a' })
  expect(managed.state).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull()
  expect(screen.getByText('Working in side sessions')).toBeVisible()
})

it('enables the unedited Calendar Agent from Templates through the same Plan action', async () => {
  const enable = vi.fn(async () => {})
  const { api } = mount(undefined, undefined, { enable, status: vi.fn(), pause: vi.fn() })
  await click('Templates')
  await click('Calendar Agent')
  await click('Enable Calendar Agent')
  expect(enable).toHaveBeenCalledTimes(1)
  expect(api.save).not.toHaveBeenCalled()
  await screen.findByRole('region', { name: 'Agent templates' })
})
