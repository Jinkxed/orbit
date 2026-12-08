import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'

afterEach(() => vi.restoreAllMocks())

/** The sample workspace with main's orbit:// link slot driven by the test; `held` is a link waiting in main before load. */
function setup(selected: string, held: string | null = null) {
  const seed = sampleSeed()
  const bridge = createFixtureBridge({ ...seed, settings: { ...seed.settings, 'ui.selected': selected } })
  let pending = held
  let arrived: (() => void) | null = null
  // As main does: the newest link waits until taken, and taking clears it.
  const take = vi.fn(async () => {
    const key = pending
    pending = null
    return key
  })
  const subscribe = vi.fn((cb: () => void) => {
    arrived = cb
    return () => {
      arrived = null
    }
  })
  bridge.pendingNavigate = take
  bridge.onNavigate = subscribe
  const fire = (key: string) =>
    act(async () => {
      pending = key
      arrived!()
    })
  return { bridge, take, subscribe, fire }
}

describe('orbit:// links in the renderer', () => {
  it("a link opens that session's thread and stores it as the selection", async () => {
    const { bridge, fire } = setup('board')
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Working' })
    await fire('run:l1')
    expect(await screen.findByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
    expect(await bridge.settings.get('ui.selected')).toBe('session:run:l1')
  })

  it('a link held from before the page loaded wins over the stored selection', async () => {
    const { bridge, take, subscribe } = setup('pricing', 'run:l1')
    render(<App bridge={bridge} />)
    expect(await screen.findByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
    // Taken only after the first load applied the stored selection, so that load cannot replace the link's view.
    expect(subscribe).toHaveBeenCalled()
    expect(take).toHaveBeenCalledTimes(1)
    await act(async () => new Promise((r) => setTimeout(r, 20)))
    expect(await bridge.settings.get('ui.selected')).toBe('session:run:l1')
    expect(screen.getByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
  })

  it('a key that names no session is logged and leaves the view as it was', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { bridge, fire } = setup('board')
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Working' })
    await waitFor(() => expect(bridge.onNavigate).toHaveBeenCalled())
    await fire('group:pricing')
    expect(warn).toHaveBeenCalledWith('[orbit] ignored a link to group:pricing: not a session key')
    expect(await bridge.settings.get('ui.selected')).toBe('board')
    expect(screen.getByRole('region', { name: 'Working' })).toBeInTheDocument()
  })
})
