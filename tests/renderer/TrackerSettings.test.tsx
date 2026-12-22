import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { TrackerSessionSettings, TrackerSettings } from '../../src/renderer/TrackerSettings'

function pick(label: RegExp, value: string) {
  fireEvent.click(screen.getByRole('button', { name: label }))
  fireEvent.click(screen.getByRole('option', { name: value }))
}

it('uses conservative defaults and keeps project overrides and the connection separate', async () => {
  const bridge = createFixtureBridge().tracker!
  const save = vi.spyOn(bridge, 'savePolicy')
  render(<TrackerSettings bridge={bridge} chooseFolder={async () => '/demo/project'} />)
  expect(await screen.findByRole('button', { name: 'Share estimated API cost: Deny' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Delete tickets: Deny' })).toBeVisible()
  pick(/^Create tickets:/, 'Allow')
  fireEvent.click(screen.getByRole('button', { name: 'Save permissions' }))
  await waitFor(() => expect(save).toHaveBeenCalledWith(null, { rules: { create: 'allow' } }, { rules: {} }))
  fireEvent.click(screen.getByRole('button', { name: 'Choose project folder…' }))
  expect(await screen.findByText('/demo/project')).toBeVisible()
  await screen.findByRole('button', { name: 'Share estimated API cost: Inherit' })
  pick(/^Project tracker:/, 'Jira')
  fireEvent.change(screen.getByRole('textbox', { name: 'Destination' }), { target: { value: 'Example workspace / ENG' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save permissions' }))
  await waitFor(() => expect(save).toHaveBeenLastCalledWith({ folder: '/demo/project' }, {
    destination: { kind: 'Jira', name: 'Example workspace / ENG' }, rules: {},
  }, { rules: {} }))
  expect(await bridge.connection()).toBeNull()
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
