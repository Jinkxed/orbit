import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { ManagedRunControls } from '../../src/renderer/agents/ManagedRunControls'
import { resolveCapability } from '../../src/shared/capabilities'
import type { OrbitBridge } from '../../src/shared/types'
import type { ManagedBridge, ManagedState } from '../../src/shared/managedRuns'
import { deferred } from '../deferred'

vi.mock('../../src/shared/capabilities', async (importOriginal) => {
  const catalog = await importOriginal<typeof import('../../src/shared/capabilities')>()
  return { ...catalog, resolveCapability: vi.fn(catalog.resolveCapability) }
})

beforeEach(() => { vi.mocked(resolveCapability).mockClear() })

function setup(instructions: string, binding: ManagedState['binding'] = null, overrides: Partial<ManagedBridge> = {}) {
  const state: ManagedState = {
    binding,
    models: [
      { provider: 'codex', id: 'fixture-model', label: 'Fixture Model', efforts: [] },
      { provider: 'gemini', id: 'sample-model', label: 'Sample Model', efforts: [] },
    ],
    nextAt: null, timeZone: 'UTC', runId: null, busy: false, canRun: false, status: null, lastAt: null,
    history: [], lastAttempt: null, error: null,
  }
  const api: ManagedBridge = {
    conversation: vi.fn(), answer: vi.fn(), state: vi.fn(async () => state), chooseFolder: vi.fn(),
    reviewFolder: vi.fn(), configure: vi.fn(), schedule: vi.fn(), investigate: vi.fn(), runNow: vi.fn(), resetSession: vi.fn(),
    ...overrides,
  }
  const props = { api, id: 'agent', revision: 2, instructions, changed: false, onChange: vi.fn<OrbitBridge['onChange']>(() => () => {}) }
  const rendered = render(<ManagedRunControls {...props} />)
  return { api, state, onChange: props.onChange, rerender: (next: string) => rendered.rerender(<ManagedRunControls {...props} instructions={next} />) }
}

const autoDoneName = 'Automatically mark successful runs as done'
const configured: NonNullable<ManagedState['binding']> = {
  provider: 'codex', model: 'fixture-model', folder: '/fixture/project', time: '09:00',
  approved: true, enabled: true, revision: 2, token: 'saved',
}

it('saves auto-done directly and reflects the binding after a managed change', async () => {
  const saving = deferred()
  const setAutoDone = vi.fn().mockReturnValueOnce(saving.promise).mockResolvedValueOnce(undefined)
  const { api, state, onChange } = setup('Check the build.', configured, { setAutoDone })
  const toggle = await screen.findByRole('switch', { name: autoDoneName, checked: false })
  expect(toggle).toHaveAccessibleDescription(/Previous work on Home.*Recent runs/)

  fireEvent.click(toggle)
  expect(setAutoDone).toHaveBeenNthCalledWith(1, { id: 'agent', revision: 2 }, 'saved', true)
  expect(toggle).toBeDisabled()
  expect(toggle).not.toBeChecked()

  await act(async () => saving.resolve())
  expect(toggle).not.toBeChecked()
  vi.mocked(api.state).mockResolvedValueOnce({ ...state, binding: { ...configured, autoDone: true, token: 'updated' } })
  const [emit] = onChange.mock.calls.at(-1)!
  const reads = vi.mocked(api.state).mock.calls.length
  await act(async () => emit({ kind: 'managed-preference', agentId: 'other' }))
  expect(api.state).toHaveBeenCalledTimes(reads)
  await act(async () => emit({ kind: 'managed-preference', agentId: 'agent' }))
  expect(api.state).toHaveBeenCalledTimes(reads + 1)
  expect(screen.getByRole('switch', { name: autoDoneName, checked: true })).toBe(toggle)

  await act(async () => { fireEvent.click(toggle) })
  expect(setAutoDone).toHaveBeenNthCalledWith(2, { id: 'agent', revision: 2 }, 'updated', false)
  expect(api.schedule).not.toHaveBeenCalled()
  expect(api.reviewFolder).not.toHaveBeenCalled()
  expect(api.configure).not.toHaveBeenCalled()
  expect(screen.getByRole('switch', { name: 'Pause schedule', checked: true })).toBeEnabled()
  expect(screen.getByRole('status')).toHaveTextContent('Approved · Revision 2')
})

it('shows a save error and retains the saved switch state', async () => {
  const setAutoDone = vi.fn().mockRejectedValue(new Error('The saved settings changed.'))
  setup('Check the build.', { ...configured, autoDone: true }, { setAutoDone })
  const toggle = await screen.findByRole('switch', { name: autoDoneName, checked: true })
  fireEvent.click(toggle)
  expect(await screen.findByRole('alert')).toHaveTextContent('The saved settings changed.')
  expect(toggle).toBeChecked()
  expect(toggle).toBeEnabled()
})

it.each([
  { condition: 'the bridge does not support it', binding: configured, overrides: {}, button: 'Edit run settings' },
  { condition: 'the agent is unconfigured', binding: null, overrides: { setAutoDone: vi.fn() }, button: 'Choose project folder' },
])('hides auto-done when $condition', async ({ binding, overrides, button }) => {
  setup('Check the build.', binding, overrides)
  await screen.findByRole('button', { name: button })
  expect(screen.queryByRole('switch', { name: autoDoneName })).not.toBeInTheDocument()
})

it('skips managed state reads for behavior preferences and still refreshes the available models', async () => {
  const { api, onChange } = setup('Check the build.')
  await waitFor(() => expect(api.state).toHaveBeenCalledTimes(1))
  const [emit] = onChange.mock.calls.at(-1)!
  await act(async () => {
    for (const key of ['notices.finished', 'tickets.completion', 'delegation', 'housekeeping.suggestedReplies']) {
      emit({ kind: 'settings', key })
    }
  })
  expect(api.state).toHaveBeenCalledTimes(1)
  await act(async () => emit({ kind: 'settings', key: 'agent.default' }))
  expect(api.state).toHaveBeenCalledTimes(2)
})

const requirements = () => within(screen.getByRole('region', { name: 'Capability requirements' }))

it('uses the current instructions and selected model to distinguish setup, unverified access and unsupported Chrome', async () => {
  const instructions = 'Use Chrome and Google Drive for weekly checks. Compare with previous reports.'
  const { api, rerender } = setup(instructions)
  await screen.findByRole('region', { name: 'Capability requirements' })
  expect(requirements().getByText(/Choose a schedule time or cron expression/)).toBeVisible()
  expect(requirements().getByText(/A new conversation may have no previous report/)).toBeVisible()
  expect(requirements().getAllByText(/Choose an available model/)).toHaveLength(2)
  const choose = (name: string) => {
    fireEvent.click(screen.getByRole('button', { name: /^Provider and model:/ }))
    fireEvent.click(screen.getByRole('option', { name }))
  }
  choose('ChatGPT · Fixture Model')
  expect(requirements().getByText(/Access unverified. Enable Chrome in Providers/)).toBeVisible()
  expect(requirements().getByText(/Access unverified. Verify the selected account/)).toBeVisible()
  choose('Gemini · Sample Model')
  expect(requirements().getByText(/This provider does not support this Orbit feature/)).toBeVisible()
  rerender('Summarize the report we receive every weekday. Run this only when I click Run now.')
  expect(requirements().getByText(/Optional for manual runs/)).toBeVisible()
  rerender('Summarize the weekly report whenever I run this manually.')
  expect(screen.queryByRole('region', { name: 'Capability requirements' })).toBeNull()
  rerender('Summarize the local notes.')
  expect(screen.queryByRole('region', { name: 'Capability requirements' })).toBeNull()
  expect(api.state).toHaveBeenCalledTimes(1)
  expect(api.configure).not.toHaveBeenCalled()
  expect(api.schedule).not.toHaveBeenCalled()
  expect(api.runNow).not.toHaveBeenCalled()
})

it('uses the saved schedule and Slack screening without claiming either ran', async () => {
  const { api } = setup('Summarize the matching messages.', {
    provider: 'codex', model: 'fixture-model', folder: '/fixture/project', time: '09:00',
    slackCheck: { channelId: 'C00000000', match: 'digest' }, approved: true, enabled: true, revision: 2, token: 'saved',
  })
  await screen.findByRole('region', { name: 'Capability requirements' })
  expect(requirements().getByText(/Delivery unverified/)).toBeVisible()
  expect(requirements().getByText(/Slack screening requires an authorized Codex connection/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Edit schedule' }))
  fireEvent.change(screen.getByLabelText('Schedule time'), { target: { value: '' } })
  expect(requirements().getByText(/Complete the schedule settings/)).toBeVisible()
  expect(requirements().getByText(/complete the Slack screening fields/)).toBeVisible()
  expect(api.state).toHaveBeenCalledTimes(1)
  expect(api.configure).not.toHaveBeenCalled()
  expect(api.schedule).not.toHaveBeenCalled()
})

it('does no repeat requirements work for unchanged or hidden inputs', async () => {
  const { api, rerender } = setup('Use Chrome.', {
    provider: 'codex', model: 'fixture-model', folder: '/fixture/project', time: null,
    approved: true, enabled: false, revision: 2, token: 'saved',
  })
  await screen.findByRole('region', { name: 'Capability requirements' })
  expect(resolveCapability).toHaveBeenCalledTimes(1)
  rerender('Use Chrome.')
  expect(resolveCapability).toHaveBeenCalledTimes(1)

  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  try {
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    rerender('Use the browser.')
    expect(resolveCapability).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('region', { name: 'Capability requirements' })).toBeNull()
    visibility.mockReturnValue('visible')
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(requirements().getByText(/Verify browser tools/)).toBeVisible()
    expect(resolveCapability).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(api.state).toHaveBeenCalledTimes(1))
  } finally {
    visibility.mockRestore()
  }
})
