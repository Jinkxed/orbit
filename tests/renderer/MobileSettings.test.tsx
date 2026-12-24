import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { MobileSettings } from '../../src/renderer/settings/MobileSettings'

const button = (name: string) => screen.findByRole('button', { name })

it('keeps a saved pairing available after cancelling a reconnect', async () => {
  const bridge = createFixtureBridge({ mobile: 'offline' })
  render(<MobileSettings bridge={bridge} />)
  fireEvent.click(await button('Reconnect'))
  fireEvent.click(await button('Cancel connection'))
  expect(await button('Reconnect')).toBeEnabled()
  fireEvent.click(await button('Revoke access'))
  expect(await button('Pair iPhone')).toBeEnabled()
})

it.each(['session', 'home'] as const)('shows the paired scope and handles revocation failures for %s', async mobile => {
  const bridge = createFixtureBridge({ mobile })
  vi.spyOn(bridge.mobile, 'act').mockRejectedValueOnce(new Error('Could not revoke access'))
  render(<MobileSettings bridge={bridge} />)
  fireEvent.click(await button('Revoke access'))
  expect(await screen.findByText('Could not revoke access')).toBeInTheDocument()
  expect(screen.getByRole('status')).toHaveTextContent(mobile === 'session' ? 'one session' : 'Orbit Home')
  expect(await button('Revoke access')).toBeEnabled()
})

it('points to Orbit by name when pairing an iPhone', async () => {
  render(<MobileSettings bridge={createFixtureBridge({ mobile: 'off' })} />)
  expect(await button('Pair iPhone')).toBeEnabled()
  expect(screen.getByText(/Open Orbit on your iPhone/)).toBeInTheDocument()
})

it('explains a build without helpers and offers no inoperative buttons', async () => {
  render(<MobileSettings bridge={createFixtureBridge({ mobile: 'unavailable' })} />)
  expect(await screen.findByText('Pairing unavailable')).toBeInTheDocument()
  expect(screen.queryByRole('button')).toBeNull()
})

it('offers expanded controls only for Home and lets the user turn them back off', async () => {
  const view = render(<MobileSettings bridge={createFixtureBridge({ mobile: 'session' })} />)
  await button('Revoke access')
  expect(screen.queryByRole('button', { name: 'Enable controls' })).toBeNull()
  view.unmount()
  render(<MobileSettings bridge={createFixtureBridge({ mobile: 'home' })} />)
  expect(await screen.findByText(/Manage tasks, review shifts and run agents/)).toBeInTheDocument()
  fireEvent.click(await button('Enable controls'))
  fireEvent.click(await button('Disable controls'))
  expect(await button('Enable controls')).toBeEnabled()
})

it('offers Work separately to a phone with earlier controls', async () => {
  const bridge = createFixtureBridge({ mobile: 'home' })
  vi.spyOn(bridge.mobile, 'status').mockResolvedValue({ state: 'home', revision: 3, interactive: true, workEnabled: false })
  const act = vi.spyOn(bridge.mobile, 'act').mockResolvedValue(undefined)
  render(<MobileSettings bridge={bridge} />)
  expect(await button('Disable controls')).toBeEnabled()
  fireEvent.click(await button('Enable Work'))
  expect(act).toHaveBeenCalledWith('enableControls', 3)
})

it('shows a pending automatic retry as reconnecting with Reconnect and Cancel', async () => {
  const bridge = createFixtureBridge({ mobile: 'restoring' })
  vi.spyOn(bridge.mobile, 'status').mockResolvedValue({ state: 'restoring', revision: 4, retrying: true })
  const act = vi.spyOn(bridge.mobile, 'act').mockResolvedValue(undefined)
  render(<MobileSettings bridge={bridge} />)
  expect(await screen.findByText('Reconnecting to your iPhone…')).toBeInTheDocument()
  expect(await button('Cancel connection')).toBeEnabled()
  fireEvent.click(await button('Reconnect'))
  expect(act).toHaveBeenCalledWith('reconnect', 4)
})

it('offers no Reconnect while a reconnect is already under way', async () => {
  render(<MobileSettings bridge={createFixtureBridge({ mobile: 'restoring' })} />)
  expect(await button('Cancel connection')).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull()
})
