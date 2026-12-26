import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFixtureBridge, type FixtureSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { ProvidersSettings } from '../../src/renderer/settings/ProvidersSettings'
import { PHONE_DISCLOSURE, phoneStatusLine, worksFor } from '../../src/renderer/settings/RemoteControlSettings'
import { AgentsProvider } from '../../src/renderer/state/useAgents'
import { UsageProvider } from '../../src/renderer/usage/useUsage'
import { everyAgent, HIDDEN_KEY } from '../../src/shared/agents'
import { REMOTE_CONTROL_KEYS, type RemoteControlStatus } from '../../src/shared/remoteControl'
import type { ChangeEvent, OrbitBridge } from '../../src/shared/types'

const CLAUDE_ON = 'New and running sessions connect. Open Code in the Claude app on your phone.'
const CODEX_IN_USE = "Your phone reaches Codex through the ChatGPT app. Turn off Control this Mac in its Settings > Connections to use Orbit's."
const CODEX_CONNECTED = 'Connected. Open Codex in the ChatGPT app on your phone.'
const ON = { [REMOTE_CONTROL_KEYS.claude]: 'on', [REMOTE_CONTROL_KEYS.codex]: 'on' }

type Phone = Pick<OrbitBridge, 'remoteControl' | 'onChange'>

function setup(seed: FixtureSeed = {}, phone?: (bridge: OrbitBridge) => Phone) {
  const bridge = createFixtureBridge({ agents: everyAgent('installed'), usage: {}, ...seed })
  render(
    <AgentsProvider bridge={bridge}>
      <UsageProvider bridge={bridge}>
        <ProvidersSettings settings={bridge.settings} chrome={bridge.chrome} remoteControl={phone ? phone(bridge) : bridge} />
      </UsageProvider>
    </AgentsProvider>,
  )
  return bridge
}

const block = (name: string) => within(screen.getByRole('group', { name }))
const toggle = (provider: 'Claude' | 'ChatGPT') => screen.getByRole('button', { name: new RegExp(`^${provider} sessions on your phone:`) })
const pick = (provider: 'Claude' | 'ChatGPT', label: string) => {
  fireEvent.click(toggle(provider))
  fireEvent.click(screen.getByRole('option', { name: label }))
}
const pairButton = () => screen.queryByRole('button', { name: 'Pair a phone' })

/** Change events a test sends itself, beside the fixture's own: `fire` tells every subscriber, as main's broadcast does. */
function testEvents() {
  const listeners = new Set<(e: ChangeEvent) => void>()
  const onChange = (bridge: OrbitBridge) => (cb: (e: ChangeEvent) => void) => {
    const off = bridge.onChange(cb)
    listeners.add(cb)
    return () => {
      off()
      listeners.delete(cb)
    }
  }
  const fire = (e: ChangeEvent) => act(() => listeners.forEach((l) => l(e)))
  return { onChange, fire }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('Phone lines in Settings > Providers', () => {
  it("is Off for Claude and ChatGPT by default, under each provider's own row, always saying what is kept where", async () => {
    setup()
    await waitFor(() => expect(toggle('Claude')).toHaveAccessibleName('Claude sessions on your phone: Off'))
    expect(toggle('ChatGPT')).toHaveAccessibleName('ChatGPT sessions on your phone: Off')
    expect(block('Claude').getByText(PHONE_DISCLOSURE.claude)).toBeInTheDocument()
    expect(block('ChatGPT').getByText(PHONE_DISCLOSURE.codex)).toBeInTheDocument()
    expect(block('Claude').getByRole('button', { name: /^Claude sessions on your phone/ })).toBeInTheDocument()
    // Off says nothing more: no status, no pairing.
    expect(screen.queryByRole('status')).toBeNull()
    expect(pairButton()).toBeNull()
    // Gemini has no phone line.
    expect(block('Gemini').queryByText('Phone')).toBeNull()
    expect(block('Gemini').queryByText(/keeps these sessions/)).toBeNull()
  })

  it("turning Claude on writes only Claude's setting and shows where it stands once main says so", async () => {
    const bridge = setup()
    await waitFor(() => expect(toggle('Claude')).toHaveAccessibleName('Claude sessions on your phone: Off'))
    pick('Claude', 'On')
    await waitFor(async () => expect(await bridge.settings.get(REMOTE_CONTROL_KEYS.claude)).toBe('on'))
    expect(await bridge.settings.get(REMOTE_CONTROL_KEYS.codex)).toBeNull()
    await waitFor(() => expect(block('Claude').getByRole('status')).toHaveTextContent(CLAUDE_ON))
    expect(block('ChatGPT').queryByRole('status')).toBeNull()
    // And off again: the status goes, the disclosure stays.
    pick('Claude', 'Off')
    await waitFor(async () => expect(await bridge.settings.get(REMOTE_CONTROL_KEYS.claude)).toBe('off'))
    await waitFor(() => expect(block('Claude').queryByRole('status')).toBeNull())
    expect(block('Claude').getByText(PHONE_DISCLOSURE.claude)).toBeInTheDocument()
  })

  it('says when the ChatGPT app holds the Codex connection', async () => {
    setup({ settings: ON, remoteControl: { codex: { state: 'in-use' } } })
    await waitFor(() => expect(block('ChatGPT').getByRole('status')).toHaveTextContent(CODEX_IN_USE))
    expect(toggle('ChatGPT')).toHaveAccessibleName('ChatGPT sessions on your phone: On')
    expect(block('Claude').getByRole('status')).toHaveTextContent(CLAUDE_ON)
  })

  it("says why when the account or the CLI cannot, and what stopped it on an error", async () => {
    setup({
      settings: ON,
      remoteControl: { claude: { state: 'unavailable', reason: 'This account cannot use Remote Control.' }, codex: { state: 'error', reason: 'The Codex server stopped.' } },
    })
    await waitFor(() => expect(block('Claude').getByRole('status')).toHaveTextContent('This account cannot use Remote Control.'))
    expect(block('ChatGPT').getByRole('status')).toHaveTextContent('The Codex server stopped.')
  })

  it("reads the status again on the provider's own remoteControl change, not another's", async () => {
    const events = testEvents()
    let codex: RemoteControlStatus = { state: 'connecting' }
    const status = vi.fn(async (provider: 'claude' | 'codex'): Promise<RemoteControlStatus> => (provider === 'codex' ? codex : { state: 'on' }))
    setup({ settings: ON }, (bridge) => ({ remoteControl: { ...bridge.remoteControl, status }, onChange: events.onChange(bridge) }))
    await waitFor(() => expect(block('ChatGPT').getByRole('status')).toHaveTextContent('Connecting.'))
    codex = { state: 'connected' }
    const codexReads = () => status.mock.calls.filter(([p]) => p === 'codex').length
    const before = codexReads()
    events.fire({ kind: 'remoteControl', provider: 'claude' })
    await waitFor(() => expect(status.mock.calls.length).toBeGreaterThan(before))
    expect(codexReads()).toBe(before)
    expect(block('ChatGPT').getByRole('status')).toHaveTextContent('Connecting.')
    events.fire({ kind: 'remoteControl', provider: 'codex' })
    await waitFor(() => expect(block('ChatGPT').getByRole('status')).toHaveTextContent(CODEX_CONNECTED))
  })

  it('a provider that is not installed or hidden has no phone line', async () => {
    setup({ agents: { claude: 'installed', codex: 'missing', gemini: 'installed', copilot: 'missing' }, settings: { [HIDDEN_KEY]: JSON.stringify(['claude']) } })
    await waitFor(() => expect(block('Gemini').getByText('Installed')).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /sessions on your phone/ })).toBeNull()
    expect(screen.queryByText(/keeps these sessions/)).toBeNull()
  })

  it('a failed save shows the choice as it still is, and why', async () => {
    const bridge = setup()
    bridge.settings.set = async () => Promise.reject(new Error('read-only disk'))
    await waitFor(() => expect(toggle('Claude')).toHaveAccessibleName('Claude sessions on your phone: Off'))
    pick('Claude', 'On')
    await waitFor(() => expect(block('Claude').getByRole('alert')).toHaveTextContent('Not saved: read-only disk'))
    expect(toggle('Claude')).toHaveAccessibleName('Claude sessions on your phone: Off')
    expect(block('Claude').queryByRole('status')).toBeNull()
  })
})

describe('Codex pairing', () => {
  it('with no phone paired, Pair a phone shows a code and how long it works', async () => {
    setup({ settings: ON, remoteControl: { codex: { state: 'connected' } }, remoteControlDevices: { paired: 0 } })
    await waitFor(() => expect(pairButton()).toBeInTheDocument())
    // Only under ChatGPT.
    expect(block('Claude').queryByRole('button', { name: 'Pair a phone' })).toBeNull()
    fireEvent.click(pairButton()!)
    const code = await block('ChatGPT').findByText(/enter this code/)
    expect(code).toHaveTextContent('In the ChatGPT app on your phone, open Codex and enter this code: K7QM-4XPD')
    expect(block('ChatGPT').getByText('Works for 10 minutes')).toBeInTheDocument()
    expect(pairButton()).toBeNull()
  })

  it('once the code expires, the button comes back', async () => {
    setup({ settings: ON, remoteControlDevices: { paired: 0 } })
    const button = await screen.findByRole('button', { name: 'Pair a phone' })
    // Faked before the code shows, so its clock (useNow's interval) runs on the fake one.
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    fireEvent.click(button)
    await act(async () => {})
    expect(screen.getByText('Works for 10 minutes')).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(9 * 60_000 + 30_000))
    expect(screen.getByText('Works for 1 minute')).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(31_000))
    expect(screen.queryByText(/enter this code/)).toBeNull()
    expect(pairButton()).toBeInTheDocument()
  })

  it('a rejected pairing says why, and the button stays', async () => {
    setup({ settings: ON, remoteControlDevices: { paired: 0 }, remoteControlPairError: 'Codex is signed out.' })
    fireEvent.click(await screen.findByRole('button', { name: 'Pair a phone' }))
    await waitFor(() => expect(block('ChatGPT').getByRole('alert')).toHaveTextContent('Could not pair: Codex is signed out.'))
    expect(pairButton()).toBeEnabled()
  })

  it('offers no pairing with a phone paired', async () => {
    setup({ settings: ON, remoteControlDevices: { paired: 1 } })
    await waitFor(() => expect(block('ChatGPT').getByRole('status')).toHaveTextContent(CODEX_IN_USE))
    expect(pairButton()).toBeNull()
  })

  it('offers no pairing when Codex cannot say how many phones are paired', async () => {
    setup({ settings: ON, remoteControlDevices: null })
    await waitFor(() => expect(block('ChatGPT').getByRole('status')).toHaveTextContent(CODEX_IN_USE))
    expect(pairButton()).toBeNull()
  })

  it('offers no pairing while Codex remote control is off, and offers it once turned on', async () => {
    setup({ remoteControlDevices: { paired: 0 } })
    await waitFor(() => expect(toggle('ChatGPT')).toHaveAccessibleName('ChatGPT sessions on your phone: Off'))
    expect(pairButton()).toBeNull()
    pick('ChatGPT', 'On')
    await waitFor(() => expect(pairButton()).toBeInTheDocument())
  })

  it('the code goes once a phone pairs and main says so', async () => {
    let paired = 0
    const events = testEvents()
    setup({ settings: ON }, (bridge) => ({ remoteControl: { ...bridge.remoteControl, devices: async () => ({ paired }) }, onChange: events.onChange(bridge) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Pair a phone' }))
    await screen.findByText(/enter this code/)
    paired = 1
    events.fire({ kind: 'remoteControl', provider: 'codex' })
    await waitFor(() => expect(screen.queryByText(/enter this code/)).toBeNull())
    expect(pairButton()).toBeNull()
    // That phone unpaired later: the claimed code is gone for good, and the button offers a new one.
    paired = 0
    events.fire({ kind: 'remoteControl', provider: 'codex' })
    await waitFor(() => expect(pairButton()).toBeInTheDocument())
    expect(screen.queryByText(/enter this code/)).toBeNull()
  })
})

describe('phone wording', () => {
  it.each<[RemoteControlStatus, 'claude' | 'codex', string | null]>([
    [{ state: 'off' }, 'claude', null],
    [{ state: 'on' }, 'claude', CLAUDE_ON],
    [{ state: 'connecting' }, 'codex', 'Connecting.'],
    [{ state: 'connected' }, 'codex', CODEX_CONNECTED],
    [{ state: 'in-use' }, 'codex', CODEX_IN_USE],
    [{ state: 'unavailable', reason: 'Codex is not installed.' }, 'codex', 'Codex is not installed.'],
    [{ state: 'error', reason: 'It stopped.' }, 'claude', 'It stopped.'],
  ])('%j for %s', (status, provider, line) => {
    expect(phoneStatusLine(provider, status)).toBe(line)
  })

  it('says how long a code works, to the minute rounded up, and nothing once it has expired', () => {
    const now = Date.parse('2026-12-07T12:00:00.000Z')
    const at = (ms: number) => new Date(now + ms).toISOString()
    expect(worksFor(at(10 * 60_000), now)).toBe('Works for 10 minutes')
    expect(worksFor(at(9 * 60_000 + 1), now)).toBe('Works for 10 minutes')
    expect(worksFor(at(30_000), now)).toBe('Works for 1 minute')
    expect(worksFor(at(0), now)).toBeNull()
    expect(worksFor(at(-60_000), now)).toBeNull()
    expect(worksFor('not a time', now)).toBeNull()
  })
})
