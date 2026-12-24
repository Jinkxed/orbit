import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { DOT_DISCLOSURE, DOT_UPDATES_NOTE, dotStatusLine, ExperimentalSettings } from '../../src/renderer/settings/ExperimentalSettings'
import { createFixtureBridge, DOT_PREVIEWS } from '../../src/renderer/fixtures/orbit.fixture'
import { DotProvider } from '../../src/renderer/state/useDot'
import { DOT_ENABLED_KEY, DOT_UPDATES_KEY, type DotStatus } from '../../src/shared/dot'
import type { ChangeEvent } from '../../src/shared/types'

/** A fixture bridge with the dot in `dot`, whose change events the test can also send (`emit`). */
function bridgeWith(dot: DotStatus, settings: Record<string, string> = {}) {
  const bridge = createFixtureBridge({ settings, dot })
  const listeners = new Set<(e: ChangeEvent) => void>()
  const onChange = bridge.onChange
  bridge.onChange = (cb) => {
    listeners.add(cb)
    const off = onChange(cb)
    return () => {
      listeners.delete(cb)
      off()
    }
  }
  const emit = (e: ChangeEvent) => act(() => listeners.forEach((cb) => cb(e)))
  return { bridge, emit }
}

function show(bridge: ReturnType<typeof bridgeWith>['bridge']) {
  render(
    <DotProvider bridge={bridge}>
      <ExperimentalSettings settings={bridge.settings} />
    </DotProvider>,
  )
  return screen.getByRole('group', { name: 'Experimental' })
}

const dotSwitch = () => screen.findByRole('button', { name: /^ChatGPT dot:/ })
const pickIn = async (name: RegExp, option: string) => {
  fireEvent.click(await screen.findByRole('button', { name }))
  fireEvent.click(await screen.findByRole('option', { name: option }))
}

describe('Settings > Experimental', () => {
  it('unset reads On: connected to the dot by name, the disclosure, and Updates to your dot on by default', async () => {
    const { bridge } = bridgeWith(DOT_PREVIEWS.ready!)
    const group = show(bridge)
    expect(await dotSwitch()).toHaveAccessibleName('ChatGPT dot: On')
    expect(await within(group).findByRole('status')).toHaveTextContent('Connected to Pip')
    expect(within(group).getByText(DOT_DISCLOSURE)).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /^Updates to your dot:/ })).toHaveAccessibleName('Updates to your dot: On')
    expect(within(group).getByText(DOT_UPDATES_NOTE)).toBeInTheDocument()
    expect(within(group).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
  })

  it('connected, says under its state what failed in its tasks or its updates; nothing when nothing did', async () => {
    const warning = 'Orbit could not send your dot an update: POST messaging/rooms/{room}/messages: HTTP 500'
    const { bridge } = bridgeWith({ ...(DOT_PREVIEWS.ready as Extract<DotStatus, { state: 'ready' }>), warning })
    const group = show(bridge)
    expect(await within(group).findByRole('status')).toHaveTextContent('Connected to Pip')
    expect(within(group).getByRole('alert')).toHaveTextContent(warning)
  })

  it('says when it is polling, with no dot, while looking, and when Codex is not signed in', () => {
    expect(dotStatusLine(DOT_PREVIEWS.polling!)).toBe('Connected to Pip, checking for messages every minute')
    expect(dotStatusLine({ state: 'none' })).toBe('No dot on this ChatGPT account')
    expect(dotStatusLine({ state: 'looking' })).toBe('Looking for your dot')
    expect(dotStatusLine({ state: 'off' })).toBe('Sign in to Codex in the ChatGPT app to find your dot')
    expect(dotStatusLine({ state: 'error', error: 'Codex is not signed in' })).toBe('Codex is not signed in')
  })

  it('a failure shows its reason with Try again, which looks again and shows what it found', async () => {
    const { bridge, emit } = bridgeWith(DOT_PREVIEWS.error!)
    const group = show(bridge)
    expect(await within(group).findByRole('status')).toHaveTextContent("ChatGPT didn't answer (HTTP 503)")
    // Like main: the look settles on a status and announces it (a dot change event), then answers it.
    bridge.dot.refresh = vi.fn(async (): Promise<DotStatus> => {
      bridge.dot.status = async () => DOT_PREVIEWS.ready!
      void emit({ kind: 'dot' })
      return DOT_PREVIEWS.ready!
    })
    fireEvent.click(within(group).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(within(group).getByRole('status')).toHaveTextContent('Connected to Pip'))
    expect(bridge.dot.refresh).toHaveBeenCalledOnce()
    expect(within(group).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
  })

  it('a Try again that fails says so and keeps the failure showing', async () => {
    const { bridge } = bridgeWith(DOT_PREVIEWS.error!)
    const group = show(bridge)
    await within(group).findByRole('status')
    bridge.dot.refresh = async () => Promise.reject(new Error('main is busy'))
    fireEvent.click(within(group).getByRole('button', { name: 'Try again' }))
    expect(await within(group).findByRole('alert')).toHaveTextContent('Could not look again: main is busy')
    expect(within(group).getByRole('status')).toHaveTextContent('HTTP 503')
  })

  it("follows the dot's change events", async () => {
    let status: DotStatus = { state: 'looking' }
    const { bridge, emit } = bridgeWith(status)
    bridge.dot.status = async () => status
    const group = show(bridge)
    expect(await within(group).findByRole('status')).toHaveTextContent('Looking for your dot')
    status = { state: 'none' }
    await emit({ kind: 'dot' })
    await waitFor(() => expect(within(group).getByRole('status')).toHaveTextContent('No dot on this ChatGPT account'))
  })

  it('turned off: stored off, no state line and no Updates row, the disclosure still there', async () => {
    const { bridge } = bridgeWith(DOT_PREVIEWS.ready!)
    const group = show(bridge)
    await within(group).findByRole('status')
    await pickIn(/^ChatGPT dot:/, 'Off')
    await waitFor(() => expect(within(group).queryByRole('status')).not.toBeInTheDocument())
    expect(await bridge.settings.get(DOT_ENABLED_KEY)).toBe('off')
    expect(screen.queryByRole('button', { name: /^Updates to your dot:/ })).not.toBeInTheDocument()
    expect(within(group).getByText(DOT_DISCLOSURE)).toBeInTheDocument()
  })

  it('stored off shows Off; turning it on stores on and shows where the dot stands', async () => {
    const { bridge } = bridgeWith(DOT_PREVIEWS.ready!, { [DOT_ENABLED_KEY]: 'off' })
    const group = show(bridge)
    expect(await dotSwitch()).toHaveAccessibleName('ChatGPT dot: Off')
    expect(within(group).queryByRole('status')).not.toBeInTheDocument()
    await pickIn(/^ChatGPT dot:/, 'On')
    expect(await within(group).findByRole('status')).toHaveTextContent('Connected to Pip')
    expect(await bridge.settings.get(DOT_ENABLED_KEY)).toBe('on')
  })

  it('Updates to your dot turned off is stored off', async () => {
    const { bridge } = bridgeWith(DOT_PREVIEWS.ready!)
    show(bridge)
    await pickIn(/^Updates to your dot:/, 'Off')
    await waitFor(async () => expect(await bridge.settings.get(DOT_UPDATES_KEY)).toBe('off'))
    expect(screen.getByRole('button', { name: /^Updates to your dot:/ })).toHaveAccessibleName('Updates to your dot: Off')
  })

  it('a switch that cannot be saved says so and shows what is stored', async () => {
    const { bridge } = bridgeWith(DOT_PREVIEWS.ready!)
    const set = bridge.settings.set
    bridge.settings.set = async (key, value) => (key === DOT_ENABLED_KEY ? Promise.reject(new Error('disk full')) : set(key, value))
    const group = show(bridge)
    await pickIn(/^ChatGPT dot:/, 'Off')
    expect(await within(group).findByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(await dotSwitch()).toHaveAccessibleName('ChatGPT dot: On')
  })
})
