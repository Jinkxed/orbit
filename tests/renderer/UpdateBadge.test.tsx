import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { UpdateBadge } from '../../src/renderer/UpdateBadge'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/goals.fixture'
import type { UpdateState } from '../../src/shared/types'

const restart = (version: string) => screen.queryByRole('button', { name: `Restart to update to ${version}` })
const noInstall = () => Promise.resolve()

describe('UpdateBadge', () => {
  it('shows nothing until an update is downloaded, then an icon naming its version', async () => {
    const bridge = createFixtureBridge()
    const { container } = render(<UpdateBadge bridge={bridge} onInstall={noInstall} />)
    await act(async () => {})
    expect(container).toBeEmptyDOMElement()
    act(() => bridge.setUpdate('0.2.0'))
    expect(restart('0.2.0')).toBeInTheDocument()
    // Icon only: the version lives in its accessible name (and tooltip), not in visible text.
    expect(restart('0.2.0')).not.toHaveTextContent('Restart')
  })

  it('hides again when main drops the update (it failed after downloading)', async () => {
    const bridge = createFixtureBridge({ update: '0.2.0' })
    const { container } = render(<UpdateBadge bridge={bridge} onInstall={noInstall} />)
    expect(await screen.findByRole('button', { name: 'Restart to update to 0.2.0' })).toBeInTheDocument()
    act(() => bridge.setUpdate(null))
    expect(container).toBeEmptyDOMElement()
  })

  it('ignores a first read that answers after a newer change: an update dropped meanwhile stays hidden', async () => {
    const bridge = createFixtureBridge({ update: '0.2.0' })
    let answer: (s: UpdateState) => void = () => {}
    vi.spyOn(bridge.updates, 'state').mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const { container } = render(<UpdateBadge bridge={bridge} onInstall={noInstall} />)
    // The read began while 0.2.0 was ready; then main dropped it (its restart abandoned), and only then did the read answer.
    act(() => bridge.setUpdate(null))
    await act(async () => answer({ ready: '0.2.0', downloading: null, failed: null }))
    expect(container).toBeEmptyDOMElement()
  })

  it('shows an update downloaded before it mounted', async () => {
    render(<UpdateBadge bridge={createFixtureBridge({ update: '0.3.1' })} onInstall={noInstall} />)
    expect(await screen.findByRole('button', { name: 'Restart to update to 0.3.1' })).toBeInTheDocument()
  })

  it("restarts through main, and a failure shows on the shell's error line, not beside the plus", async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), update: '0.2.0' })
    const install = vi.spyOn(bridge.updates, 'install').mockRejectedValueOnce(new Error('No update is downloaded yet'))
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Restart to update to 0.2.0' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('No update is downloaded yet')
    expect(alert.closest('[class*="noDrag"], [class*="railHead"]')).toBeNull()
    fireEvent.click(restart('0.2.0')!)
    expect(install).toHaveBeenCalledTimes(2)
  })

  // The badge sits where it cannot push the plus: before it at the strip's end, after it at the rail's head.
  it.each([
    ['top', Node.DOCUMENT_POSITION_PRECEDING],
    ['left', Node.DOCUMENT_POSITION_FOLLOWING],
  ] as const)('sits beside the plus in the %s layout', async (layout, position) => {
    const seed = sampleSeed()
    render(<App bridge={createFixtureBridge({ ...seed, settings: { ...seed.settings, 'ui.layout': layout, 'ui.navLabels': 'text' } })} />)
    // The layout setting loads after the first render, so wait for the chosen layout before looking.
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'Goal navigation' }) !== null).toBe(layout === 'left'))
    const badge = await screen.findByRole('button', { name: 'Restart to update to 0.2.0' })
    const plus = screen.getByRole('button', { name: 'New' })
    // Same row as the plus: their nearest shared ancestor holds nothing else that is a button.
    let row = plus.parentElement!
    while (!row.contains(badge)) row = row.parentElement!
    expect(row.querySelectorAll('button')).toHaveLength(2)
    expect(plus.compareDocumentPosition(badge) & position).toBeTruthy()
  })

  it('in the one-button-wide icon rail it heads the foot, after the tabs, so appearing pushes no tab down', async () => {
    const seed = sampleSeed()
    render(<App bridge={createFixtureBridge({ ...seed, settings: { ...seed.settings, 'ui.layout': 'left', 'ui.navLabels': 'icons' } })} />)
    const rail = await screen.findByRole('navigation', { name: 'Goal navigation' })
    const badge = await screen.findByRole('button', { name: 'Restart to update to 0.2.0' })
    const tabs = within(rail).getByRole('tablist')
    expect(tabs.compareDocumentPosition(badge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // First in the foot, above Settings.
    expect(badge.compareDocumentPosition(screen.getByRole('button', { name: 'Settings' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})
