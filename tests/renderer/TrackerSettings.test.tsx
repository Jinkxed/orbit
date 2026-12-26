import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { TrackerPolicy } from '../../src/shared/trackerPermissions'
import type { ChangeEvent } from '../../src/shared/types'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { ProjectTicketDestination, TrackerSessionSettings } from '../../src/renderer/settings/TrackerSettings'

function pick(label: RegExp, value: string) {
  fireEvent.click(screen.getByRole('button', { name: label }))
  fireEvent.click(screen.getByRole('option', { name: value }))
}

const folder = '/demo/project'
const chooseFolder = async (): Promise<string | null> => folder
const choose = () => fireEvent.click(screen.getByRole('button', { name: 'Choose project folder…' }))
const destination = () => screen.getByRole('textbox', { name: 'Destination' })
const editDestination = (value: string) => fireEvent.change(destination(), { target: { value } })
const saveDestination = () => screen.getByRole('button', { name: 'Save destination' })
const openShield = () => fireEvent.click(screen.getByRole('button', { name: 'Session tracker permissions' }))

it('reads only a chosen folder and saves Linear as a generic destination', async () => {
  const bridge = createFixtureBridge().tracker!
  const read = vi.spyOn(bridge, 'policy')
  const save = vi.spyOn(bridge, 'savePolicy')
  const pickFolder = vi.fn<() => Promise<string | null>>(chooseFolder).mockResolvedValueOnce(null)
  render(<ProjectTicketDestination bridge={bridge} chooseFolder={pickFolder} active />)
  expect(read).not.toHaveBeenCalled()
  await act(async () => { choose() })
  expect(read).not.toHaveBeenCalled()
  choose()
  expect(await screen.findByText(folder)).toBeVisible()
  await screen.findByRole('button', { name: 'Project tracker: No tracker' })
  expect(read.mock.calls).toEqual([[{ folder }]])
  expect(screen.queryByRole('button', { name: /^Create tickets:/ })).not.toBeInTheDocument()
  pick(/^Project tracker:/, 'Linear')
  expect(screen.queryByLabelText('Native Linear team UUID')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Load statuses' })).not.toBeInTheDocument()
  expect(saveDestination()).toBeDisabled()
  editDestination(' Example workspace / ENG ')
  fireEvent.click(saveDestination())
  await waitFor(() => expect(saveDestination()).toBeDisabled())
  expect(save.mock.calls).toEqual([[{ folder }, {
    destination: { kind: 'Linear', name: 'Example workspace / ENG' }, rules: {},
  }, { rules: {} }]])
})

it('can confirm an older destination in place without editing individual grants', async () => {
  const bridge = createFixtureBridge().tracker!
  const policy = { rules: { create: 'allow' }, destination: { kind: 'Jira', name: 'Example' } } as const
  const original = { ...policy, confirmDestination: true }
  vi.spyOn(bridge, 'policy').mockResolvedValueOnce(original)
  const save = vi.spyOn(bridge, 'savePolicy')
  render(<ProjectTicketDestination bridge={bridge} chooseFolder={chooseFolder} active />)
  choose()
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm destination' }))
  await waitFor(() => expect(saveDestination()).toBeDisabled())
  expect(save.mock.calls).toEqual([[{ folder }, policy, original]])
})

it.each(['rename', 'remove'] as const)('drops folder allows when changing a saved destination (%s)', async change => {
  const bridge = createFixtureBridge().tracker!
  const original: TrackerPolicy = {
    destination: { kind: 'Jira', name: 'Workspace / ENG' },
    rules: { create: 'allow', update: 'ask', close: 'allow', conversation: 'deny' },
  }
  await bridge.savePolicy({ folder }, original, { rules: {} })
  const save = vi.spyOn(bridge, 'savePolicy')
  render(<ProjectTicketDestination bridge={bridge} chooseFolder={chooseFolder} active />)
  choose()
  await screen.findByRole('button', { name: 'Project tracker: Jira' })
  pick(/^Project tracker:/, 'Jira')
  expect(destination()).toHaveValue('Workspace / ENG')
  editDestination(' Workspace / ENG ')
  expect(saveDestination()).toBeDisabled()
  if (change === 'rename') editDestination('Workspace / OPS')
  else pick(/^Project tracker:/, 'No tracker')
  fireEvent.click(saveDestination())
  await waitFor(() => expect(saveDestination()).toBeDisabled())
  expect(save.mock.calls).toEqual([[{ folder }, {
    ...(change === 'rename' ? { destination: { kind: 'Jira', name: 'Workspace / OPS' } } : {}),
    rules: { update: 'ask', conversation: 'deny' },
  }, original]])
})

it.each([['Ask all', 'ask'], ['Deny all', 'deny']] as const)('saves %s through one restriction selector for the session', async (label, rule) => {
  const bridge = createFixtureBridge().tracker!
  const read = vi.spyOn(bridge, 'policy')
  const save = vi.spyOn(bridge, 'savePolicy')
  render(<TrackerSessionSettings bridge={bridge} provider="claude" nativeRef="example-session" />)
  expect(read).not.toHaveBeenCalled()
  openShield()
  fireEvent.click(await screen.findByRole('button', { name: 'Ticket actions: Inherit' }))
  expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Inherit', 'Ask all', 'Deny all'])
  expect(within(screen.getByRole('dialog')).getAllByRole('listbox')).toHaveLength(1)
  fireEvent.click(screen.getByRole('option', { name: label }))
  fireEvent.click(screen.getByRole('button', { name: 'Save restrictions' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(read.mock.calls).toEqual([[{ provider: 'claude', nativeRef: 'example-session' }]])
  expect(save.mock.calls).toEqual([[{ provider: 'claude', nativeRef: 'example-session' }, {
    rules: { create: rule, update: rule, comment: rule, close: rule, conversation: rule, delete: rule },
  }, { rules: {} }]])
  openShield()
  expect(await screen.findByRole('button', { name: `Ticket actions: ${label}` })).toBeVisible()
})

it('displays custom session restrictions and keeps them until an explicit save', async () => {
  const bridge = createFixtureBridge().tracker!
  const scope = { provider: 'claude', nativeRef: 'example-session' } as const
  const original = { rules: { update: 'ask', close: 'deny' } } as const
  await bridge.savePolicy(scope, original, { rules: {} })
  const save = vi.spyOn(bridge, 'savePolicy')
  render(<TrackerSessionSettings bridge={bridge} {...scope} />)
  openShield()
  await screen.findByRole('button', { name: 'Ticket actions: Custom restrictions' })
  expect(screen.getByText('Update tickets (ask) · Complete tickets (deny)')).toBeVisible()
  const submit = screen.getByRole('button', { name: 'Save restrictions' })
  expect(submit).toBeDisabled()
  pick(/^Ticket actions:/, 'Ask all')
  pick(/^Ticket actions:/, 'Custom restrictions')
  expect(submit).toBeDisabled()
  expect(save).not.toHaveBeenCalled()
  pick(/^Ticket actions:/, 'Inherit')
  fireEvent.click(submit)
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(save.mock.calls).toEqual([[scope, { rules: {} }, original]])
})

it('refreshes only the named folder once visible and keeps a conflicting destination draft', async () => {
  const bridge = createFixtureBridge().tracker!
  const read = vi.spyOn(bridge, 'policy')
  const save = vi.spyOn(bridge, 'savePolicy')
  let notify!: (event: ChangeEvent) => void
  const off = vi.fn()
  const onChange = (cb: typeof notify) => { notify = cb; return off }
  const editor = (active: boolean) => <ProjectTicketDestination bridge={bridge} chooseFolder={chooseFolder} onChange={onChange} active={active} />
  const { rerender, unmount } = render(editor(true))
  choose()
  await screen.findByRole('button', { name: 'Project tracker: No tracker' })
  expect(read.mock.calls).toEqual([[{ folder }]])
  const changed = (folder: string) => notify({ kind: 'trackerPermissions', folder })
  act(() => changed('/elsewhere'))
  expect(read).toHaveBeenCalledTimes(1)
  pick(/^Project tracker:/, 'Jira')
  editDestination('My draft')
  rerender(editor(false))
  act(() => changed(folder))
  expect(read).toHaveBeenCalledTimes(1)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    act(() => { changed(folder); changed(folder) })
    expect(read).toHaveBeenCalledTimes(1)
    hidden.mockReturnValue(false)
    fireEvent(document, new Event('visibilitychange'))
    expect(read).toHaveBeenCalledTimes(1)
    read.mockResolvedValueOnce({ rules: { create: 'allow' }, destination: { kind: 'Linear', name: 'Saved team' } })
    rerender(editor(true))
    await screen.findByText(/Project ticket settings changed/)
    expect(read.mock.calls).toEqual([[{ folder }], [{ folder }]])
    expect(destination()).toHaveValue('My draft')
    expect(screen.queryByRole('button', { name: 'Save destination' })).not.toBeInTheDocument()
    expect(save).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Discard edits and reload' }))
    expect(destination()).toHaveValue('Saved team')
    expect(saveDestination()).toBeDisabled()
    rerender(editor(false))
    rerender(editor(true))
    expect(read).toHaveBeenCalledTimes(2)
    hidden.mockReturnValue(true)
    act(() => { changed(folder); changed(folder) })
    expect(read).toHaveBeenCalledTimes(2)
    hidden.mockReturnValue(false)
    await act(async () => { fireEvent(document, new Event('visibilitychange')) })
    expect(read).toHaveBeenCalledTimes(3)
    unmount()
    expect(off).toHaveBeenCalledTimes(1)
  } finally {
    hidden.mockRestore()
  }
})
