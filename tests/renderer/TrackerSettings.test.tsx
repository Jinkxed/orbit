import type { ChangeEvent } from '../../src/shared/types'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { TrackerSessionSettings, TrackerSettings } from '../../src/renderer/settings/TrackerSettings'

function pick(label: RegExp, value: string) {
  fireEvent.click(screen.getByRole('button', { name: label }))
  fireEvent.click(screen.getByRole('option', { name: value }))
}

it('uses conservative defaults and keeps project overrides separate', async () => {
  const bridge = createFixtureBridge().tracker!
  const save = vi.spyOn(bridge, 'savePolicy')
  render(<TrackerSettings bridge={bridge} chooseFolder={async () => '/demo/project'} />)
  expect(await screen.findByRole('button', { name: 'Delete tickets: Deny' })).toBeVisible()
  expect(screen.getByText(/Provider connectors also apply their own approvals/)).toBeVisible()
  expect(screen.queryByRole('button', { name: /^Share estimated API cost:/ })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /^Include side sessions in the estimate:/ })).not.toBeInTheDocument()
  expect(screen.queryByLabelText('Linear personal API key')).not.toBeInTheDocument()
  pick(/^Create tickets:/, 'Allow')
  fireEvent.click(screen.getByRole('button', { name: 'Save permissions' }))
  await waitFor(() => expect(save).toHaveBeenCalledWith(null, { rules: { create: 'allow' } }, { rules: {} }))
  fireEvent.click(screen.getByRole('button', { name: 'Choose project folder…' }))
  expect(await screen.findByText('/demo/project')).toBeVisible()
  expect(await screen.findByRole('button', { name: 'Create tickets: Inherit' })).toBeVisible()
  pick(/^Project tracker:/, 'Jira')
  fireEvent.change(screen.getByRole('textbox', { name: 'Destination' }), { target: { value: 'Example workspace / ENG' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save permissions' }))
  await waitFor(() => expect(save).toHaveBeenLastCalledWith({ folder: '/demo/project' }, {
    destination: { kind: 'Jira', name: 'Example workspace / ENG' }, rules: {},
  }, { rules: {} }))
})

it('saves Linear as a generic project destination with a name only', async () => {
  const bridge = createFixtureBridge().tracker!
  const save = vi.spyOn(bridge, 'savePolicy')
  render(<TrackerSettings bridge={bridge} chooseFolder={async () => '/demo/project'} />)
  fireEvent.click(screen.getByRole('button', { name: 'Choose project folder…' }))
  await screen.findByRole('button', { name: 'Project tracker: No tracker' })
  pick(/^Project tracker:/, 'Linear')
  expect(screen.queryByLabelText('Native Linear team UUID')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Load statuses' })).not.toBeInTheDocument()
  fireEvent.change(screen.getByRole('textbox', { name: 'Destination' }), { target: { value: 'Example workspace / ENG' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save permissions' }))
  await waitFor(() => expect(save).toHaveBeenCalledWith({ folder: '/demo/project' }, {
    destination: { kind: 'Linear', name: 'Example workspace / ENG' }, rules: {},
  }, { rules: {} }))
})

it('only lets session settings tighten access and saves the rule for the provider session', async () => {
  const bridge = createFixtureBridge().tracker!
  const save = vi.spyOn(bridge, 'savePolicy')
  render(<TrackerSessionSettings bridge={bridge} provider="claude" nativeRef="example-session" />)
  fireEvent.click(screen.getByRole('button', { name: 'Session tracker permissions' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Complete tickets: Inherit' }))
  expect(screen.queryByRole('option', { name: 'Allow' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('option', { name: 'Deny' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save permissions' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(save).toHaveBeenCalledWith({ provider: 'claude', nativeRef: 'example-session' }, { rules: { close: 'deny' } }, { rules: {} })
})

it('refreshes just the approved folder, coalesces hidden approvals and preserves a conflicting draft', async () => {
  const bridge = createFixtureBridge().tracker!
  const read = vi.spyOn(bridge, 'policy')
  let notify!: (event: ChangeEvent) => void
  const off = vi.fn()
  const onChange = (cb: typeof notify) => { notify = cb; return off }
  const { unmount } = render(<TrackerSettings bridge={bridge} chooseFolder={async () => '/demo'} onChange={onChange} />)
  fireEvent.click(screen.getByRole('button', { name: 'Choose project folder…' }))
  await screen.findByRole('button', { name: 'Create tickets: Inherit' })
  expect(read).toHaveBeenCalledTimes(2)
  read.mockClear()
  const changed = (folder: string) => notify({ kind: 'trackerPermissions', folder })
  act(() => changed('/elsewhere'))
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    act(() => { changed('/demo'); changed('/demo') })
    expect(read).not.toHaveBeenCalled()
    read.mockResolvedValueOnce({ rules: { create: 'allow' } })
    hidden.mockReturnValue(false)
    fireEvent(document, new Event('visibilitychange'))
    await screen.findByRole('button', { name: 'Create tickets: Allow' })
    expect(read).toHaveBeenCalledTimes(1)
    pick(/^Update tickets:/, 'Deny')
    read.mockResolvedValueOnce({ rules: { create: 'allow', close: 'allow' } })
    act(() => changed('/demo'))
    await screen.findByText(/Project permissions changed/)
    expect(read).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: 'Update tickets: Deny' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Discard edits and reload' }))
    expect(screen.getByRole('button', { name: 'Complete tickets: Allow' })).toBeVisible()
    unmount()
    expect(off).toHaveBeenCalledTimes(1)
  } finally {
    hidden.mockRestore()
  }
})
