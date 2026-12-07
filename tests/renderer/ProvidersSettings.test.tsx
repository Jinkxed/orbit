import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createFixtureBridge } from '../../src/renderer/fixtures/goals.fixture'
import { CHROME_MISSING } from '../../src/renderer/ChromeSettings'
import { ProvidersSettings } from '../../src/renderer/ProvidersSettings'
import { HostFilter } from '../../src/renderer/board/HostFilter'
import { AgentsProvider } from '../../src/renderer/state/useAgents'
import { UsageProvider } from '../../src/renderer/usage/useUsage'
import { type DetectedAgents, everyAgent, HIDDEN_KEY } from '../../src/shared/agents'
import type { UsageSnapshot } from '../../src/shared/usage'

/** Three days out, so it reads by weekday and time in this machine's local time ("resets Sun 4:00 PM"). */
const RESETS = new Date(Date.now() + 3 * 86_400_000).toISOString()
const resetsLine = new RegExp(`^resets ${new Date(RESETS).toLocaleDateString('en-US', { weekday: 'short' })} \\d{1,2}:\\d{2}\\s(AM|PM)$`)

const USAGE: UsageSnapshot = {
  claude: {
    provider: 'claude',
    state: 'unavailable',
    reason: 'Claude reports no plan limits for this sign-in.',
    headline: null,
    windows: [],
    checkedAt: '2026-12-03T17:00:00.000Z',
  },
  codex: {
    provider: 'codex',
    state: 'ok',
    headline: { label: 'Weekly', kind: 'weekly', percentUsed: 78.4, resetsAt: RESETS },
    windows: [
      { label: 'Session', kind: 'session', percentUsed: 18, resetsAt: null },
      { label: 'Weekly', kind: 'weekly', percentUsed: 78.4, resetsAt: RESETS },
    ],
    checkedAt: '2026-12-03T17:00:00.000Z',
  },
  gemini: {
    provider: 'gemini',
    state: 'error',
    reason: 'Antigravity did not answer within 30 seconds.',
    headline: null,
    windows: [],
    checkedAt: '2026-12-03T17:00:00.000Z',
  },
}

function setup(agents: DetectedAgents = everyAgent('installed'), settings: Record<string, string> = {}, usage: UsageSnapshot = USAGE, chromeInstalled = true) {
  const bridge = createFixtureBridge({ agents, settings, usage, chromeInstalled })
  render(
    <AgentsProvider bridge={bridge}>
      <UsageProvider bridge={bridge}>
        <HostFilter host={null} onChange={() => {}} />
        <ProvidersSettings settings={bridge.settings} chrome={bridge.chrome} remoteControl={bridge} />
      </UsageProvider>
    </AgentsProvider>,
  )
  return bridge
}

const group = () => within(screen.getByRole('group', { name: 'Providers' }))
/** A provider's block: its row and the usage lines under it. */
const block = (name: string) => within(screen.getByRole('group', { name }))

describe('ProvidersSettings', () => {
  it('lists every provider in order with its presence and its usage, or the reason it has none', async () => {
    setup({ claude: 'installed', codex: 'installed', gemini: 'missing' })
    await waitFor(() => expect(block('ChatGPT').getByText('78% used')).toBeInTheDocument())
    expect(group().getAllByRole('checkbox', { name: /^Show / }).map((c) => c.getAttribute('aria-label'))).toEqual(['Show Claude', 'Show ChatGPT', 'Show Gemini'])
    expect(block('Claude').getByText('Installed')).toBeInTheDocument()
    expect(block('Gemini').getByText('Not found')).toBeInTheDocument()
    // Every window, with its reset in local time when it has one.
    expect(block('ChatGPT').getByText('Session')).toBeInTheDocument()
    expect(block('ChatGPT').getByText('18% used')).toBeInTheDocument()
    expect(block('ChatGPT').getByText(resetsLine)).toBeInTheDocument()
    // An unavailable provider says why.
    expect(block('Claude').getByText('Claude reports no plan limits for this sign-in.')).toBeInTheDocument()
    // A provider that is not installed shows no usage, even one the snapshot still holds.
    expect(block('Gemini').queryByText(/30 seconds/)).not.toBeInTheDocument()
  })

  it('a shown installed provider has a Models list; a hidden or missing one has none', async () => {
    setup({ claude: 'installed', codex: 'installed', gemini: 'missing' }, { [HIDDEN_KEY]: '["codex"]' })
    await waitFor(() => expect(block('Claude').getByRole('group', { name: 'Claude models' })).toBeInTheDocument())
    expect(block('Claude').getByRole('checkbox', { name: 'Opus 5.5' })).toHaveAttribute('aria-checked', 'true')
    expect(block('ChatGPT').queryByRole('group', { name: 'ChatGPT models' })).not.toBeInTheDocument()
    expect(block('Gemini').queryByRole('group', { name: 'Gemini models' })).not.toBeInTheDocument()
  })

  it('shows an error reason for a provider whose check failed', async () => {
    setup()
    expect(await block('Gemini').findByText('Antigravity did not answer within 30 seconds.')).toBeInTheDocument()
  })

  it('turning Show off writes the hidden set and drops its usage; on again writes it back', async () => {
    const bridge = setup()
    const show = await group().findByRole('checkbox', { name: 'Show ChatGPT' })
    await waitFor(() => expect(show).toHaveAttribute('aria-checked', 'true'))
    await block('ChatGPT').findByText('78% used')
    const get = vi.spyOn(bridge.usage, 'get')
    fireEvent.click(show)
    // Every surface that reads the hidden set follows at once, before the write lands.
    expect(group().getByRole('checkbox', { name: 'Show ChatGPT' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.queryByRole('button', { name: 'OpenAI only' })).toBeNull()
    await waitFor(async () => expect(await bridge.settings.get(HIDDEN_KEY)).toBe('["codex"]'))
    await waitFor(() => expect(group().getByRole('checkbox', { name: 'Show ChatGPT' })).toHaveAttribute('aria-checked', 'false'))
    expect(block('ChatGPT').queryByText('78% used')).not.toBeInTheDocument()
    // Still listed as found: hiding is not uninstalling.
    expect(block('ChatGPT').getByText('Installed')).toBeInTheDocument()
    fireEvent.click(group().getByRole('checkbox', { name: 'Show Claude' }))
    await waitFor(async () => expect(await bridge.settings.get(HIDDEN_KEY)).toBe('["claude","codex"]'))
    fireEvent.click(group().getByRole('checkbox', { name: 'Show ChatGPT' }))
    await waitFor(async () => expect(await bridge.settings.get(HIDDEN_KEY)).toBe('["claude"]'))
    expect(await block('ChatGPT').findByText('78% used')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'OpenAI only' })).toBeInTheDocument()
    // Main reads usage again itself when the hidden set changes, and says so; the tab only reads what it says.
    expect(get).toHaveBeenCalled()
  })

  it('never hides the last installed provider still shown', async () => {
    const bridge = setup({ claude: 'installed', codex: 'missing', gemini: 'installed' }, { [HIDDEN_KEY]: '["gemini"]' })
    const claude = await group().findByRole('checkbox', { name: 'Show Claude' })
    await waitFor(() => expect(claude).toHaveAttribute('aria-disabled', 'true'))
    // Shown, so it reads as checked: it is only locked on.
    expect(claude).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(claude)
    expect(await bridge.settings.get(HIDDEN_KEY)).toBe('["gemini"]')
    // Showing Gemini again frees Claude.
    fireEvent.click(group().getByRole('checkbox', { name: 'Show Gemini' }))
    await waitFor(() => expect(group().getByRole('checkbox', { name: 'Show Claude' })).toHaveAttribute('aria-disabled', 'false'))
    expect(group().getByRole('checkbox', { name: 'Show Claude' })).toHaveAttribute('aria-checked', 'true')
  })

  it('shows every installed provider when the stored set would hide them all, as pickers and the host filter do', async () => {
    // Stored while Gemini was installed; with it gone, hiding both others would leave nothing, so none is hidden.
    const bridge = setup({ claude: 'installed', codex: 'installed', gemini: 'missing' }, { [HIDDEN_KEY]: '["claude","codex"]' })
    const claude = await group().findByRole('checkbox', { name: 'Show Claude' })
    await waitFor(() => expect(claude).toHaveAttribute('aria-checked', 'true'))
    expect(group().getByRole('checkbox', { name: 'Show ChatGPT' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('button', { name: 'Anthropic only' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'OpenAI only' })).toBeInTheDocument()
    expect(await block('ChatGPT').findByText('78% used')).toBeInTheDocument()
    // Hiding one from there hides just that one.
    fireEvent.click(group().getByRole('checkbox', { name: 'Show ChatGPT' }))
    await waitFor(async () => expect(await bridge.settings.get(HIDDEN_KEY)).toBe('["codex"]'))
    expect(group().getByRole('checkbox', { name: 'Show Claude' })).toHaveAttribute('aria-checked', 'true')
  })

  it("toggling a provider while every installed one is shown by the fallback keeps the stored choices", async () => {
    // Claude and ChatGPT are stored hidden; with Gemini missing that would hide every installed one, so both show.
    const bridge = setup({ claude: 'installed', codex: 'installed', gemini: 'missing' }, { [HIDDEN_KEY]: '["claude","codex"]' })
    const gemini = await group().findByRole('checkbox', { name: 'Show Gemini' })
    await waitFor(() => expect(gemini).toHaveAttribute('aria-checked', 'true'))
    fireEvent.click(gemini)
    await waitFor(async () => expect(await bridge.settings.get(HIDDEN_KEY)).toBe('["claude","codex","gemini"]'))
  })

  it('hiding one installed provider from the fallback keeps a stored choice for one not installed', async () => {
    const bridge = setup({ claude: 'installed', codex: 'installed', gemini: 'missing' }, { [HIDDEN_KEY]: '["claude","codex","gemini"]' })
    const chatgpt = await group().findByRole('checkbox', { name: 'Show ChatGPT' })
    await waitFor(() => expect(chatgpt).toHaveAttribute('aria-checked', 'true'))
    fireEvent.click(chatgpt)
    // Claude is shown, since hiding ChatGPT is the newer choice; Gemini stays hidden as stored.
    await waitFor(async () => expect(await bridge.settings.get(HIDDEN_KEY)).toBe('["codex","gemini"]'))
    expect(group().getByRole('checkbox', { name: 'Show Claude' })).toHaveAttribute('aria-checked', 'true')
    expect(group().getByRole('checkbox', { name: 'Show ChatGPT' })).toHaveAttribute('aria-checked', 'false')
  })

  it('keeps the last good windows when a later check failed, and says why under them', async () => {
    setup(everyAgent('installed'), {}, { ...USAGE, codex: { ...USAGE.codex!, error: 'ChatGPT did not answer within 30 seconds.' } })
    expect(await block('ChatGPT').findByText('78% used')).toBeInTheDocument()
    expect(block('ChatGPT').getByText('Last check failed: ChatGPT did not answer within 30 seconds.')).toBeInTheDocument()
    expect(block('Claude').queryByText(/Last check failed/)).not.toBeInTheDocument()
  })

  it('a failed write says it was not saved and puts the switch back as stored', async () => {
    const bridge = setup()
    const show = await group().findByRole('checkbox', { name: 'Show Gemini' })
    await waitFor(() => expect(show).toHaveAttribute('aria-checked', 'true'))
    bridge.settings.set = vi.fn(async () => Promise.reject(new Error('disk full')))
    fireEvent.click(show)
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(group().getByRole('checkbox', { name: 'Show Gemini' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('button', { name: 'Google only' })).toBeInTheDocument()
  })

  it('re-reads usage when main says it changed', async () => {
    const bridge = setup()
    await block('ChatGPT').findByText('78% used')
    act(() =>
      bridge.setUsage({ ...USAGE, codex: { ...USAGE.codex!, windows: [{ label: 'Weekly', kind: 'weekly', percentUsed: 91, resetsAt: RESETS }] } }),
    )
    expect(await block('ChatGPT').findByText('91% used')).toBeInTheDocument()
    expect(block('ChatGPT').queryByText('78% used')).not.toBeInTheDocument()
  })

  it('Check again runs detection afresh, and shows the usage main reads after it', async () => {
    const bridge = setup()
    await block('ChatGPT').findByText('78% used')
    const detect = vi.spyOn(bridge.agents, 'detect')
    const get = vi.spyOn(bridge.usage, 'get')
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled())
    expect(detect).toHaveBeenCalledWith(true)
    // Main reads usage again after a fresh detection and broadcasts it; the tab only reads what it broadcast.
    await waitFor(() => expect(get).toHaveBeenCalled())
  })

  it('Check again that fails says why', async () => {
    const bridge = setup()
    await block('ChatGPT').findByText('78% used')
    bridge.agents.detect = vi.fn(async () => Promise.reject(new Error('no PATH')))
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not check: no PATH')
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled()
  })
})

describe('ProvidersSettings Chrome', () => {
  const toggle = (provider: 'Claude' | 'ChatGPT') => screen.getByRole('button', { name: new RegExp(`^Chrome in ${provider} sessions:`) })
  const pick = (provider: 'Claude' | 'ChatGPT', label: string) => {
    fireEvent.click(toggle(provider))
    fireEvent.click(screen.getByRole('option', { name: label }))
  }

  it("is On for Claude and ChatGPT by default, under each provider's own row, with no note while Chrome is installed", async () => {
    setup()
    await waitFor(() => expect(toggle('Claude')).toHaveAccessibleName('Chrome in Claude sessions: On'))
    expect(toggle('ChatGPT')).toHaveAccessibleName('Chrome in ChatGPT sessions: On')
    expect(block('Claude').getByRole('button', { name: /^Chrome in Claude sessions/ })).toBeInTheDocument()
    expect(block('ChatGPT').getByRole('button', { name: /^Chrome in ChatGPT sessions/ })).toBeInTheDocument()
    expect(block('Gemini').queryByText('Chrome')).toBeNull()
    expect(screen.queryByText(CHROME_MISSING)).toBeNull()
  })

  it('shows what each provider has stored, and turning one off writes only its own setting', async () => {
    const bridge = setup(everyAgent('installed'), { 'codex.chrome': 'off' })
    await waitFor(() => expect(toggle('ChatGPT')).toHaveAccessibleName('Chrome in ChatGPT sessions: Off'))
    pick('Claude', 'Off')
    await waitFor(async () => expect(await bridge.settings.get('claude.chrome')).toBe('off'))
    expect(toggle('Claude')).toHaveAccessibleName('Chrome in Claude sessions: Off')
    pick('ChatGPT', 'On')
    await waitFor(async () => expect(await bridge.settings.get('codex.chrome')).toBe('on'))
    expect(await bridge.settings.get('claude.chrome')).toBe('off')
  })

  it('a provider that is not installed or hidden has no Chrome line', async () => {
    setup({ claude: 'installed', codex: 'missing', gemini: 'installed' }, { [HIDDEN_KEY]: JSON.stringify(['claude']) })
    await waitFor(() => expect(block('Gemini').getByText('Installed')).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /^Chrome in / })).toBeNull()
  })

  it('says under each Chrome line when Google Chrome is not installed', async () => {
    setup(everyAgent('installed'), {}, USAGE, false)
    await waitFor(() => expect(block('Claude').getByText(CHROME_MISSING)).toBeInTheDocument())
    expect(block('ChatGPT').getByText(CHROME_MISSING)).toBeInTheDocument()
  })

  it('says when it could not check for Google Chrome, and Check again says so too', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), settings: {}, usage: USAGE })
    const chrome = { installed: async () => Promise.reject(new Error('no access')) }
    render(
      <AgentsProvider bridge={bridge}>
        <UsageProvider bridge={bridge}>
          <ProvidersSettings settings={bridge.settings} chrome={chrome} remoteControl={bridge} />
        </UsageProvider>
      </AgentsProvider>,
    )
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not check for Google Chrome: no access'))
    expect(screen.queryByText(CHROME_MISSING)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not check: no access'))
  })

  it('a failed save shows the choice as it still is, and why', async () => {
    const bridge = setup()
    bridge.settings.set = async () => Promise.reject(new Error('read-only disk'))
    await waitFor(() => expect(toggle('Claude')).toHaveAccessibleName('Chrome in Claude sessions: On'))
    pick('Claude', 'Off')
    await waitFor(() => expect(block('Claude').getByRole('alert')).toHaveTextContent('Not saved: read-only disk'))
    expect(toggle('Claude')).toHaveAccessibleName('Chrome in Claude sessions: On')
  })
})
