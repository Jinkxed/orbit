import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { UpdateSettings } from '../../src/renderer/settings/UpdateSettings'
import { createFixtureBridge, FIXTURE_VERSION } from '../../src/renderer/fixtures/orbit.fixture'

const noInstall = () => Promise.resolve()
const checkButton = () => screen.getByRole('button', { name: 'Check for updates' })

describe('UpdateSettings', () => {
  it('shows the running version, and says nothing about updates until Chad checks', async () => {
    render(<UpdateSettings bridge={createFixtureBridge()} onInstall={noInstall} />)
    expect(await screen.findByText(`Version ${FIXTURE_VERSION}`)).toBeInTheDocument()
    expect(checkButton()).toBeEnabled()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('says Orbit is up to date when a check finds nothing newer', async () => {
    render(<UpdateSettings bridge={createFixtureBridge()} onInstall={noInstall} />)
    fireEvent.click(checkButton())
    expect(await screen.findByRole('status')).toHaveTextContent('Orbit is up to date.')
  })

  it('starts downloading the newest release a check finds, then offers the restart once it is downloaded', async () => {
    const bridge = createFixtureBridge({ newestRelease: '0.1.19' })
    const install = vi.fn(noInstall)
    render(<UpdateSettings bridge={bridge} onInstall={install} />)
    fireEvent.click(checkButton())
    expect(await screen.findByRole('status')).toHaveTextContent('Downloading Orbit 0.1.19.')
    act(() => bridge.setUpdate('0.1.19'))
    expect(screen.getByRole('status')).toHaveTextContent('Orbit 0.1.19 is ready. Restart checks for a newer version before installing.')
    fireEvent.click(screen.getByRole('button', { name: 'Restart to update' }))
    expect(install).toHaveBeenCalledTimes(1)
  })

  it('offers the restart for an update downloaded before Settings opened', async () => {
    render(<UpdateSettings bridge={createFixtureBridge({ update: '0.2.0' })} onInstall={noInstall} />)
    expect(await screen.findByRole('button', { name: 'Restart to update' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Orbit 0.2.0 is ready.')
    expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull()
  })

  it('says why a check failed, and the button works again', async () => {
    const bridge = createFixtureBridge()
    vi.spyOn(bridge.updates, 'check').mockRejectedValueOnce(new Error('Updates come only with the packaged app'))
    render(<UpdateSettings bridge={bridge} onInstall={noInstall} />)
    fireEvent.click(checkButton())
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not check for updates: Updates come only with the packaged app')
    expect(checkButton()).toBeEnabled()
  })

  it('says why a download failed after the check, and never that Orbit is up to date', async () => {
    const bridge = createFixtureBridge({ newestRelease: '0.1.20' })
    render(<UpdateSettings bridge={bridge} onInstall={noInstall} />)
    fireEvent.click(checkButton())
    expect(await screen.findByRole('status')).toHaveTextContent('Downloading Orbit 0.1.20.')
    act(() => bridge.failDownload('Orbit 0.1.20 did not download: net::ERR_CONNECTION_RESET'))
    expect(screen.getByRole('alert')).toHaveTextContent('Orbit 0.1.20 did not download: net::ERR_CONNECTION_RESET')
    expect(screen.queryByText('Orbit is up to date.')).toBeNull()
  })

  it('says both when an update is ready and a newer one downloads', async () => {
    const bridge = createFixtureBridge({ update: '0.1.19', newestRelease: '0.1.20' })
    render(<UpdateSettings bridge={bridge} onInstall={noInstall} />)
    await screen.findByRole('button', { name: 'Restart to update' })
    await act(async () => void (await bridge.updates.check()))
    expect(screen.getByRole('status')).toHaveTextContent('Orbit 0.1.19 is ready. Restart checks for a newer version before installing. Downloading Orbit 0.1.20.')
  })

  it('a check that fails after one that answered no longer says Orbit is up to date', async () => {
    const bridge = createFixtureBridge()
    render(<UpdateSettings bridge={bridge} onInstall={noInstall} />)
    fireEvent.click(checkButton())
    expect(await screen.findByRole('status')).toHaveTextContent('Orbit is up to date.')
    vi.spyOn(bridge.updates, 'check').mockRejectedValueOnce(new Error('net::ERR_INTERNET_DISCONNECTED'))
    fireEvent.click(checkButton())
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not check for updates: net::ERR_INTERNET_DISCONNECTED')
    expect(screen.queryByText('Orbit is up to date.')).toBeNull()
  })

  it('holds the button while a check is on its way', async () => {
    const bridge = createFixtureBridge()
    let answer: () => void = () => {}
    vi.spyOn(bridge.updates, 'check').mockReturnValueOnce(
      new Promise((resolve) => (answer = () => resolve({ ready: null, downloading: null, failed: null }))),
    )
    render(<UpdateSettings bridge={bridge} onInstall={noInstall} />)
    fireEvent.click(checkButton())
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled()
    await act(async () => answer())
    expect(checkButton()).toBeEnabled()
  })
})
