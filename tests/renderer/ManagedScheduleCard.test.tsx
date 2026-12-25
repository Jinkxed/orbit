import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { ManagedBridge, ManagedConfig, ManagedConversation, ManagedDraft, ManagedState } from '../../src/shared/managedRuns'
import type { ChangeEvent } from '../../src/shared/types'
import { deferred } from '../deferred'
import { ManagedScheduleCard } from '../../src/renderer/composer/ManagedScheduleCard'

const draft: ManagedDraft = {
  id: 'agent',
  revision: 3,
  definition: { schemaVersion: 2, name: 'Release check', instructions: 'Summarize release notes.' },
}
const config: ManagedConfig = {
  provider: 'codex', model: 'fixture-model', folder: '/fixture/project', time: '09:30', cadence: 'weekdays',
}

const project = { folder: '/canonical/project', folderId: 'device:inode' }

function mount(drafts = [draft], watched = false) {
  const conversation: ManagedConversation = { drafts, request: null }
  const state: ManagedState = {
    binding: { ...config, token: 'saved', revision: 3, approved: true, enabled: true },
    models: [{ provider: config.provider, id: config.model, label: 'Fixture Model', efforts: ['medium', 'high'] }],
    nextAt: Date.parse('2026-12-21T14:30:00Z'), timeZone: 'America/New_York', runId: null,
    busy: false, canRun: true, status: null, lastAt: null, history: [], lastAttempt: null, error: null,
  }
  const listeners = new Set<(event: ChangeEvent) => void>()
  const api: ManagedBridge = {
    conversation: vi.fn(async () => ({ ...conversation })),
    state: vi.fn(async () => ({ ...state })),
    ...(watched && { stopState: vi.fn(async () => {}) }),
    answer: vi.fn(async () => {}),
    chooseFolder: vi.fn(), reviewFolder: vi.fn(async () => ({ project, timeZone: state.timeZone })), configure: vi.fn(async () => {}), schedule: vi.fn(), investigate: vi.fn(), runNow: vi.fn(), resetSession: vi.fn(),
  }
  const bar = document.createElement('div')
  const { container } = render(<ManagedScheduleCard reviewSlot={bar} api={api} runId="run" openRun={vi.fn()} onChange={(listener) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }} />)
  container.append(bar)
  return {
    api, state, conversation, container, bar,
    update: (...events: ChangeEvent[]) => act(async () => events.forEach(event => listeners.forEach(listener => listener(event)))),
  }
}

async function openSchedule(name = '1 agent') {
  fireEvent.click(await screen.findByRole('button', { name }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Schedule settings' }))
  await dialog.findByText('Active')
  return dialog
}

it('keeps only a count in the bar and reads schedule details only while open', async () => {
  const { api, bar, container, conversation, update } = mount([])
  await update({ kind: 'portable' })
  expect(bar).toBeEmptyDOMElement()
  conversation.drafts = [draft, { ...draft, id: 'other' }]
  await update({ kind: 'portable' })
  expect(within(bar).getByRole('button', { name: '2 agents' })).toBeVisible()
  expect(container.children).toHaveLength(1)
  expect(container.firstChild).toBe(bar)
  await update({ kind: 'managed' })
  expect(api.state).not.toHaveBeenCalled()
  conversation.drafts = [draft]
  await update({ kind: 'portable' })
  fireEvent.click(within(bar).getByRole('button', { name: '1 agent' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Run now' }))
  expect(api.runNow).toHaveBeenCalledExactlyOnceWith(draft, 'saved')
  fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  await update({ kind: 'managed' })
  expect(api.state).toHaveBeenCalledTimes(1)
})

it('lets you leave settings to reach Stop before a manual run finishes starting', async () => {
  const { api } = mount()
  const starting = deferred()
  vi.mocked(api.runNow).mockReturnValueOnce(starting.promise)
  const dialog = await openSchedule()
  fireEvent.click(dialog.getByRole('button', { name: 'Run now' }))
  expect(dialog.getByRole('button', { name: 'Starting…' })).toBeDisabled()
  expect(dialog.getByRole('button', { name: 'Close' })).toBeEnabled()
  fireEvent.click(dialog.getByRole('button', { name: 'Close dialog' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => starting.resolve())
  expect(api.runNow).toHaveBeenCalledTimes(1)
})

it('keeps a blocked schedule warning and disabled Run now inside settings', async () => {
  const { state, api } = mount()
  state.canRun = false
  state.error = 'Check the managed session folders.'
  const button = await screen.findByRole('button', { name: '1 agent' })
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(button)
  const dialog = within(await screen.findByRole('dialog'))
  expect(await dialog.findByRole('alert')).toHaveTextContent(state.error)
  expect(dialog.getByRole('button', { name: 'Run now' })).toBeDisabled()
  expect(api.runNow).not.toHaveBeenCalled()
})

it('shows the live schedule and sends native changes only after a separate review', async () => {
  const { api } = mount()
  const edit = await screen.findByRole('button', { name: '1 agent' })
  edit.focus()
  fireEvent.click(edit)
  const dialog = within(await screen.findByRole('dialog'))
  await dialog.findByText('Active')
  expect(dialog.getByText(/Next run/)).toBeVisible()
  expect(dialog.queryByText(config.folder)).toBeNull()
  fireEvent.click(dialog.getByRole('button', { name: 'Reasoning effort: Provider default' }))
  fireEvent.click(dialog.getByRole('option', { name: 'High' }))
  expect(dialog.getByRole('button', { name: 'Run now' })).toBeDisabled()
  fireEvent.change(dialog.getByLabelText('Local time'), { target: { value: '10:45' } })
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  expect(await dialog.findByText(project.folder)).toBeVisible()
  expect(api.reviewFolder).toHaveBeenCalledWith(config.folder)
  expect(dialog.getByText(/Weekdays at/)).toBeVisible()
  expect(dialog.getByText(/\(America\/New_York\)/)).toBeVisible()
  expect(dialog.getByText(draft.definition.instructions)).toBeVisible()
  expect(dialog.getByText('High')).toBeVisible()
  expect(dialog.getByLabelText('Enable schedule on approval')).toBeChecked()
  expect(api.configure).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Approve revision 3' }))
  await waitFor(() => expect(api.configure).toHaveBeenCalledWith(draft, 'saved', { ...config, effort: 'high', time: '10:45' }, project, { enable: true, timeZone: 'America/New_York' }))
  expect(api.schedule).not.toHaveBeenCalled()
  await waitFor(() => expect(edit).toHaveFocus())
})

it('leaves an open schedule alone while changing the conversation style', async () => {
  const { api, update } = mount()
  await openSchedule()
  await update({ kind: 'settings', key: 'appearance' })
  await update({ kind: 'portable', configuredId: 'other' })
  expect(api.state).toHaveBeenCalledTimes(1)
  await update({ kind: 'models' })
  expect(api.state).toHaveBeenCalledTimes(2)
})

it('defers the schedule read when a request expires while hidden and catches up once', async () => {
  const { api, conversation, update } = mount()
  fireEvent.click(await screen.findByRole('button', { name: '1 agent' }))
  await screen.findByText('Active')
  conversation.request = { id: 'proposal', action: 'enable', draft, config, timeZone: 'America/New_York' }
  await update({ kind: 'managed-request', runId: 'run' })
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    conversation.request = null
    await update({ kind: 'managed-request', runId: 'run' })
    await update({ kind: 'managed' })
    expect(api.state).toHaveBeenCalledTimes(1)
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(api.state).toHaveBeenCalledTimes(2)
  } finally {
    hidden.mockRestore()
  }
})

it.each([true, false])('shows the trusted folder and whether repair resumes scheduling (%s)', async enable => {
  const { api, conversation, update } = mount([])
  conversation.request = { id: 'repair', action: 'configure', folderRepair: true, draft, config, enable, timeZone: 'America/New_York' }
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Review request' }))
  const name = enable ? 'Approve folder and resume' : 'Approve folder'
  const dialog = within(await screen.findByRole('dialog', { name }))
  expect(dialog.getByText(/Confirm you trust/)).toHaveTextContent(enable ? 'resumes' : 'stay off')
  expect(dialog.getByText(config.folder)).toBeVisible()
  expect(dialog.getByText(draft.definition.instructions)).toBeVisible()
  expect(api.answer).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name }))
  expect(api.answer).toHaveBeenCalledWith('run', 'repair', true)
})

it('keeps approval scoped to the exact pending request and dismisses explicitly', async () => {
  const { api, conversation, update } = mount()
  conversation.request = { id: 'proposal', action: 'enable', draft, config: { ...config, effort: 'high' }, timeZone: 'America/New_York' }
  await update({ kind: 'managed-request', runId: 'run' })
  const review = await screen.findByRole('button', { name: 'Review request' })
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(review)
  const dialog = within(await screen.findByRole('dialog', { name: 'Enable schedule' }))
  expect(dialog.getByText(config.folder)).toBeVisible()
  expect(dialog.getByText(draft.definition.instructions)).toBeVisible()
  expect(dialog.getByText('High')).toBeVisible()
  expect(api.answer).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Dismiss request' }))
  expect(api.answer).toHaveBeenCalledWith('run', 'proposal', false)
  expect(api.schedule).not.toHaveBeenCalled()
  conversation.request = { ...conversation.request, id: 'replacement' }
  await update({ kind: 'managed-request', runId: 'run' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(review).toBeVisible()
  expect(api.conversation).toHaveBeenLastCalledWith('run', true)
})

it('blocks review approval if the model loses the selected effort and allows choosing the default', async () => {
  const { api, state, update } = mount()
  state.binding = { ...state.binding!, effort: 'high' }
  const dialog = await openSchedule()
  expect(dialog.getByRole('button', { name: 'Reasoning effort: High' })).toBeVisible()
  fireEvent.change(dialog.getByLabelText('Local time'), { target: { value: '10:45' } })
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  await dialog.findByRole('button', { name: 'Approve revision 3' })
  state.models = [{ ...state.models[0]!, efforts: [] }]
  await update({ kind: 'models' })
  expect(dialog.getByRole('button', { name: 'Approve revision 3' })).toBeDisabled()
  expect(dialog.getByRole('alert')).toHaveTextContent('effort is unavailable')
  expect(api.configure).not.toHaveBeenCalled()

  fireEvent.click(dialog.getByRole('button', { name: 'Back to editing' }))
  fireEvent.click(dialog.getByRole('button', { name: 'Reasoning effort: High (unavailable)' }))
  fireEvent.click(dialog.getByRole('option', { name: 'Provider default' }))
  expect(dialog.queryByRole('button', { name: /Reasoning effort/ })).toBeNull()
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  expect(await dialog.findByText('Provider default')).toBeVisible()
  fireEvent.click(dialog.getByRole('button', { name: 'Approve revision 3' }))
  await waitFor(() => expect(api.configure).toHaveBeenCalledWith(draft, 'saved', { ...config, effort: null, time: '10:45' }, project, { enable: true, timeZone: 'America/New_York' }))
})

it('requires another review if the local zone changes while enabling a schedule', async () => {
  const { api } = mount()
  const dialog = await openSchedule()
  fireEvent.change(dialog.getByLabelText('Local time'), { target: { value: '10:45' } })
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  const approve = await dialog.findByRole('button', { name: 'Approve revision 3' })
  vi.mocked(api.configure).mockRejectedValueOnce(new Error('The time zone changed. Go back and review the schedule again.'))
  vi.mocked(api.reviewFolder).mockResolvedValueOnce({ project, timeZone: 'Europe/Paris' })
  fireEvent.click(approve)
  expect(await dialog.findByRole('alert')).toHaveTextContent('time zone changed')
  expect(dialog.getByText(/America\/New_York/)).toBeVisible()
  expect(api.configure).toHaveBeenCalledTimes(1)
  fireEvent.click(dialog.getByRole('button', { name: 'Back to editing' }))
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  expect(await dialog.findByText(/Europe\/Paris/)).toBeVisible()
  expect(dialog.getByRole('button', { name: 'Approve revision 3' })).toBeEnabled()
})

it('blocks a local approval if the saved binding changes while reviewing', async () => {
  const { api, state, update } = mount()
  const dialog = await openSchedule()
  fireEvent.change(dialog.getByLabelText('Local time'), { target: { value: '10:45' } })
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  await dialog.findByRole('button', { name: 'Approve revision 3' })
  state.binding = { ...state.binding!, enabled: false, token: 'replacement' }
  await update({ kind: 'portable' })
  expect(dialog.getByRole('button', { name: 'Approve revision 3' })).toBeDisabled()
  expect(dialog.getByRole('alert')).toHaveTextContent('Run settings changed')
  expect(api.configure).not.toHaveBeenCalled()
})

it('leaves a failed run message with its agent when switching schedules', async () => {
  const other = { ...draft, id: 'other', definition: { ...draft.definition, name: 'Second agent' } }
  const { api } = mount([draft, other])
  vi.mocked(api.runNow).mockRejectedValueOnce(new Error('Session unavailable'))
  const dialog = await openSchedule('2 agents')
  fireEvent.click(dialog.getByRole('button', { name: 'Run now' }))
  expect(await dialog.findByRole('alert')).toHaveTextContent('Session unavailable')
  fireEvent.click(dialog.getByRole('button', { name: 'Managed agent: Release check' }))
  fireEvent.click(dialog.getByRole('option', { name: 'Second agent' }))
  await dialog.findByText('Active')
  expect(dialog.queryByRole('alert')).toBeNull()
})

it('keeps the edited agent selected through reordering and closes when that agent is removed', async () => {
  const other = { ...draft, id: 'other', definition: { ...draft.definition, name: 'Second agent' } }
  const { api, conversation, update } = mount([draft, other])
  const dialog = await openSchedule('2 agents')
  fireEvent.change(dialog.getByLabelText('Local time'), { target: { value: '10:45' } })
  conversation.drafts = [other, draft]
  await update({ kind: 'portable' })
  expect(dialog.getByRole('button', { name: 'Managed agent: Release check' })).toBeVisible()
  expect(dialog.getByLabelText('Local time')).toHaveValue('10:45')

  fireEvent.click(dialog.getByRole('button', { name: 'Managed agent: Release check' }))
  fireEvent.click(dialog.getByRole('option', { name: 'Second agent' }))
  expect(await dialog.findByRole('button', { name: 'Managed agent: Second agent' })).toBeVisible()
  expect(await dialog.findByLabelText('Local time')).toHaveValue('09:30')
  conversation.drafts = [draft]
  await update({ kind: 'portable' })
  expect(screen.queryByRole('dialog')).toBeNull()
  conversation.drafts = [draft, other]
  await update({ kind: 'portable' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(api.configure).not.toHaveBeenCalled()
})

it('moves focus from schedule settings to a new request only when the focused control disappears', async () => {
  const { conversation, update } = mount()
  const edit = await screen.findByRole('button', { name: '1 agent' })
  edit.focus()
  conversation.request = { id: 'proposal', action: 'pause', draft, config, timeZone: 'America/New_York' }
  await update({ kind: 'managed-request', runId: 'run' })
  expect(screen.getByRole('button', { name: 'Review agent request' })).toHaveFocus()
})

it('keeps edits when a request arrives and returns focus to review when the editor closes', async () => {
  const { api, conversation, update } = mount()
  const edit = await screen.findByRole('button', { name: '1 agent' })
  edit.focus()
  fireEvent.click(edit)
  const dialog = within(await screen.findByRole('dialog'))
  await dialog.findByText('Active')
  fireEvent.change(dialog.getByLabelText('Local time'), { target: { value: '10:45' } })
  conversation.request = { id: 'proposal', action: 'pause', draft, config, timeZone: 'America/New_York' }
  await update({ kind: 'managed-request', runId: 'run' })
  expect(dialog.getByLabelText('Local time')).toHaveValue('10:45')
  fireEvent.click(dialog.getByRole('button', { name: 'Close dialog' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Review agent request' })).toHaveFocus())
  expect(api.answer).not.toHaveBeenCalled()
  expect(api.configure).not.toHaveBeenCalled()
})

it('closes an expired request on the change event and restores Run now', async () => {
  const { api, conversation, update } = mount()
  conversation.request = { id: 'proposal', action: 'pause', draft, config, timeZone: 'America/New_York' }
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Review request' }))
  expect(screen.getByRole('dialog', { name: 'Pause schedule' })).toBeVisible()

  conversation.request = null
  await update({ kind: 'managed-request', runId: 'run' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Review request' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '1 agent' }))
  expect(await screen.findByRole('button', { name: 'Run now' })).toBeEnabled()
  expect(api.answer).not.toHaveBeenCalled()
})

it('reviews selected days and shows delivery evidence in the schedule editor', async () => {
  const { api, state } = mount()
  state.history = [{
    id: 'history', at: Date.parse('2026-12-19T14:30:00Z'), trigger: 'manual',
    outcome: 'handed_off', runId: 'parent', sessionLink: null,
  }]
  const dialog = await openSchedule()
  expect(dialog.getByText('Manual · Handed off')).toBeVisible()
  fireEvent.click(dialog.getByRole('button', { name: /Repeat:/ }))
  fireEvent.click(await screen.findByRole('option', { name: 'Specific days' }))
  expect(dialog.getByRole('button', { name: 'Review changes' })).toBeDisabled()
  fireEvent.click(dialog.getByRole('button', { name: 'Sun' }))
  fireEvent.click(dialog.getByRole('button', { name: 'Thu' }))
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  expect(await dialog.findByText(/Sun, Thu at/)).toBeVisible()
  expect(api.configure).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Approve revision 3' }))
  await waitFor(() => expect(api.configure).toHaveBeenCalledWith(draft, 'saved', { ...config, effort: null, cadence: 'custom', days: [0, 4] }, project, { enable: true, timeZone: 'America/New_York' }))
})

it('shows a legacy handoff in the composer without implying completion or trigger', async () => {
  const { state, api } = mount()
  state.lastAt = Date.parse('2026-12-19T14:30:00Z')
  state.lastAttempt = 'sent'
  fireEvent.click(await screen.findByRole('button', { name: '1 agent' }))
  const last = within(await screen.findByRole('region', { name: 'Last attempt' }))
  expect(last.getByText(/Sent to session/)).toBeVisible()
  expect(last.queryByText(/completed|manual|scheduled/i)).toBeNull()
  expect(api.state).toHaveBeenLastCalledWith({ id: draft.id, revision: draft.revision }, 'run')
})

it('makes the two schedules and the single replacement click explicit', async () => {
  const { api, conversation, update } = mount()
  const old = { ...draft, id: 'old', definition: { ...draft.definition, name: 'Former check' } }
  conversation.request = { id: 'swap', action: 'configure', draft, config, enable: true, timeZone: 'UTC',
    replace: { draft: old, config: { ...config, time: '08:00' } } }
  await update({ kind: 'managed-request', runId: 'run' })
  expect(await screen.findByText('Needs you')).toBeVisible()
  expect(screen.getByText(/Replace schedule ·/)).toHaveTextContent('Replace schedule · Release check')
  expect(screen.queryByRole('button', { name: '1 agent' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Review request' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText(/Approve the first agent’s instructions/)).toBeVisible()
  expect(dialog.getByText('Pause this schedule')).toBeVisible()
  expect(dialog.getByText('Former check')).toBeVisible()
  expect(dialog.getByText(draft.definition.name)).toBeVisible()
  expect(api.answer).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Replace schedule' }))
  expect(api.answer).toHaveBeenCalledExactlyOnceWith('run', 'swap', true)
})

it('shows proposed instructions and continued scheduling before accepting a revision', async () => {
  const { api, conversation, update } = mount()
  conversation.request = { id: 'edit', action: 'revise', draft, config, timeZone: 'UTC', enable: true,
    proposed: { ...draft, revision: 4, definition: { ...draft.definition, instructions: 'Compare release dates.' } } }
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Review request' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('Compare release dates.')).toBeVisible()
  expect(dialog.getByText(/schedule will stay active/)).toBeVisible()
  expect(api.answer).not.toHaveBeenCalled()
})

it('identifies both projects and the session change before approving a move from a different project', async () => {
  const { api, conversation, update } = mount([])
  conversation.request = { id: 'move', action: 'configure', draft, config, enable: true, timeZone: 'UTC', moveFrom: '/original/project' }
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Review request' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('/original/project')).toBeVisible()
  expect(dialog.getByText(config.folder)).toBeVisible()
  expect(dialog.getByText(/next run starts a new session/)).toBeVisible()
  expect(api.answer).not.toHaveBeenCalled()
})

it('reviews the exact expression, human cadence and local zone before approving cron', async () => {
  const { api } = mount()
  const dialog = await openSchedule()
  fireEvent.click(dialog.getByRole('button', { name: /Repeat:/ }))
  fireEvent.click(await screen.findByRole('option', { name: 'Cron' }))
  expect(dialog.getByRole('button', { name: 'Review changes' })).toBeDisabled()
  const cron = '*/15 * * * *'
  fireEvent.change(dialog.getByLabelText('Cron expression'), { target: { value: cron } })
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  expect(await dialog.findByText('Every 15 minutes · ' + cron)).toBeVisible()
  expect(dialog.getByText(/America\/New_York/)).toBeVisible()
  expect(api.configure).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Approve revision 3' }))
  await waitFor(() => expect(api.configure).toHaveBeenCalledWith(
    draft, 'saved', { ...config, time: null, effort: null, cadence: 'cron', cron }, project, { enable: true, timeZone: 'America/New_York' },
  ))
})

it('reviews a half-hour Slack check before saving the schedule', async () => {
  const { api } = mount()
  const dialog = await openSchedule()
  fireEvent.click(dialog.getByRole('button', { name: /Repeat:/ }))
  fireEvent.click(await screen.findByRole('option', { name: 'Every 30 minutes' }))
  fireEvent.click(dialog.getByRole('button', { name: 'Add Slack check' }))
  expect(dialog.getByRole('button', { name: 'Review changes' })).toBeDisabled()
  const slackCheck = { channelId: 'C0123456789', match: 'Review requests' }
  fireEvent.change(dialog.getByLabelText('Public Slack channel ID'), { target: { value: slackCheck.channelId } })
  fireEvent.change(dialog.getByLabelText('When should the agent run?'), { target: { value: slackCheck.match } })
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  expect(await dialog.findByText(slackCheck.match, { selector: 'dd' })).toBeVisible()
  expect(api.configure).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Approve revision 3' }))
  await waitFor(() => expect(api.configure).toHaveBeenCalledWith(
    draft, 'saved', { ...config, time: null, effort: null, cadence: 'cron', cron: '*/30 * * * *', slackCheck }, project, { enable: true, timeZone: 'America/New_York' },
  ))
})

it('tracks only the active composer editor and discards a hidden revision reply', async () => {
  const { api, state, update } = mount([draft], true)
  state.runId = 'linked'
  const dialog = await openSchedule()
  const firstWatch = vi.mocked(api.state).mock.calls[0]?.[2]
  expect(firstWatch).toBeTruthy()
  for (let i = 0; i < 8; i++) await update({ kind: 'sessions', runIds: ['elsewhere'] },
    { kind: 'outside', outsideIds: ['elsewhere'] }, { kind: 'managed', agentId: 'different' })
  expect(api.state).toHaveBeenCalledTimes(1)

  const slow = deferred<ManagedState>()
  vi.mocked(api.state).mockReturnValueOnce(slow.promise)
  await update({ kind: 'managed-editor', watch: firstWatch! })
  expect(api.state).toHaveBeenCalledTimes(2)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(api.stopState).toHaveBeenCalledExactlyOnceWith(firstWatch)
    await update({ kind: 'managed', agentId: draft.id }, { kind: 'models' })
    expect(api.state).toHaveBeenCalledTimes(2)
    state.canRun = false
    state.busy = true
    state.status = 'Working in side sessions'
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    const nextWatch = vi.mocked(api.state).mock.calls.at(-1)?.[2]
    expect(nextWatch).not.toBe(firstWatch)
    expect(api.state).toHaveBeenCalledTimes(3)
    await act(async () => slow.resolve({ ...state, busy: false, canRun: true, status: null }))
    expect(dialog.getByRole('button', { name: 'Run now' })).toBeDisabled()
    await update({ kind: 'managed-editor', watch: firstWatch! })
    expect(api.state).toHaveBeenCalledTimes(3)
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
    expect(api.stopState).toHaveBeenLastCalledWith(nextWatch)
  } finally { hidden.mockRestore() }
})
