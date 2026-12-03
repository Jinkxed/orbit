import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { UpdateBanner } from '../../src/renderer/UpdateBanner'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/goals.fixture'

const restart = (version: string) => screen.queryByRole('button', { name: `Restart to update to ${version}` })

describe('UpdateBanner', () => {
  it('shows nothing until an update is downloaded, then Restart to update with its version', async () => {
    const bridge = createFixtureBridge()
    const { container } = render(<UpdateBanner bridge={bridge} />)
    await act(async () => {})
    expect(container).toBeEmptyDOMElement()
    act(() => bridge.setUpdate('0.2.0'))
    expect(restart('0.2.0')).toHaveTextContent('Restart to update')
  })

  it('hides again when main drops the update (it failed after downloading)', async () => {
    const bridge = createFixtureBridge({ update: '0.2.0' })
    const { container } = render(<UpdateBanner bridge={bridge} />)
    expect(await screen.findByRole('button', { name: 'Restart to update to 0.2.0' })).toBeInTheDocument()
    act(() => bridge.setUpdate(null))
    expect(container).toBeEmptyDOMElement()
  })

  it('ignores a first read that answers after a newer change: an update dropped meanwhile stays hidden', async () => {
    const bridge = createFixtureBridge({ update: '0.2.0' })
    let answer: (v: string | null) => void = () => {}
    vi.spyOn(bridge.updates, 'ready').mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const { container } = render(<UpdateBanner bridge={bridge} />)
    // The read began while 0.2.0 was ready; then main dropped it (its restart abandoned), and only then did the read answer.
    act(() => bridge.setUpdate(null))
    await act(async () => answer('0.2.0'))
    expect(container).toBeEmptyDOMElement()
  })

  it.each([
    ['icons', true],
    ['text', false],
  ] as const)('in the left rail with %s tab labels, the restart button is an icon only: %s', async (labels, icon) => {
    const bridge = createFixtureBridge({ ...sampleSeed(), update: '0.2.0', settings: { 'ui.layout': 'left', 'ui.navLabels': labels } })
    render(<App bridge={bridge} />)
    const button = await screen.findByRole('button', { name: 'Restart to update to 0.2.0' })
    // Its name stays either way; icon only, the words are screen-reader text beside a restart icon.
    expect(button.querySelector('svg') !== null).toBe(icon)
  })

  it('in the icon rail a failed restart says why in its tooltip and to screen readers, not as text in the narrow column', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), update: '0.2.0', settings: { 'ui.layout': 'left', 'ui.navLabels': 'icons' } })
    vi.spyOn(bridge.updates, 'install').mockRejectedValueOnce(new Error('No update is downloaded yet'))
    render(<App bridge={bridge} />)
    const button = await screen.findByRole('button', { name: 'Restart to update to 0.2.0' })
    fireEvent.click(button)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('No update is downloaded yet')
    expect(alert.className).toMatch(/hidden/)
    fireEvent.mouseEnter(button.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('No update is downloaded yet')
  })

  it('in the top strip the restart button keeps its words whatever the tab labels', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), update: '0.2.0', settings: { 'ui.layout': 'top', 'ui.navLabels': 'icons' } })
    render(<App bridge={bridge} />)
    expect((await screen.findByRole('button', { name: 'Restart to update to 0.2.0' })).querySelector('svg')).toBeNull()
  })

  it('shows an update downloaded before it mounted', async () => {
    render(<UpdateBanner bridge={createFixtureBridge({ update: '0.3.1' })} />)
    expect(await screen.findByRole('button', { name: 'Restart to update to 0.3.1' })).toBeInTheDocument()
  })

  it('restarts through main, and says why when that fails', async () => {
    const bridge = createFixtureBridge({ update: '0.2.0' })
    const install = vi.spyOn(bridge.updates, 'install').mockRejectedValueOnce(new Error('No update is downloaded yet'))
    render(<UpdateBanner bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Restart to update to 0.2.0' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('No update is downloaded yet')
    fireEvent.click(restart('0.2.0')!)
    expect(install).toHaveBeenCalledTimes(2)
  })

  it('sits beside Settings in the app’s top bar', async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), update: '0.2.0' })} />)
    const button = await screen.findByRole('button', { name: 'Restart to update to 0.2.0' })
    expect(screen.getByRole('button', { name: 'Settings' }).parentElement).toContainElement(button)
  })
})
