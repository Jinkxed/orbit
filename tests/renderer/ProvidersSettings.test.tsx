import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { CHROME_MISSING } from '../../src/renderer/settings/ChromeSettings'
import { ProvidersSettings } from '../../src/renderer/settings/ProvidersSettings'
import { HostFilter } from '../../src/renderer/board/HostFilter'
import { AgentsProvider } from '../../src/renderer/state/useAgents'
import { UsageProvider } from '../../src/renderer/usage/useUsage'
import { type AgentActionResult, type DetectedAgents, everyAgent, HIDDEN_KEY } from '../../src/shared/agents'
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
  it('shows the Copilot CLI allowance and its reset alongside native sign-in instructions', async () => {
    const window = { label: 'Plan', kind: 'monthly' as const, percentUsed: 76, showRemaining: true, resetsAt: RESETS }
    setup(everyAgent('installed'), {}, { copilot: { provider: 'copilot', state: 'ok', windows: [window], headline: window, checkedAt: RESETS } })
    const row = block('Copilot')
    expect(await row.findByText('76% used · 24% left')).toBeInTheDocument()
    expect(row.getByText(resetsLine)).toBeInTheDocument()
    expect(row.getByText('copilot login')).toBeInTheDocument()
  })

  it('lists every provider in order with its presence and its usage, or the reason it has none', async () => {
    setup({ claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' })
    await waitFor(() => expect(block('ChatGPT').getByText('78% used')).toBeInTheDocument())
    // The agent CLIs in order, then OpenRouter's band (OpenRouter.test.tsx).
    expect(group().getAllByRole('checkbox', { name: /^Show / }).map((c) => c.getAttribute('aria-label'))).toEqual(['Show Claude', 'Show ChatGPT', 'Show Gemini', 'Show Copilot', 'Show OpenRouter'])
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
    setup({ claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' }, { [HIDDEN_KEY]: '["codex"]' })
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
    const bridge = setup({ claude: 'installed', codex: 'missing', gemini: 'installed', copilot: 'missing' }, { [HIDDEN_KEY]: '["gemini"]' })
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
    const bridge = setup({ claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' }, { [HIDDEN_KEY]: '["claude","codex"]' })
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
    const bridge = setup({ claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' }, { [HIDDEN_KEY]: '["claude","codex"]' })
    const gemini = await group().findByRole('checkbox', { name: 'Show Gemini' })
    await waitFor(() => expect(gemini).toHaveAttribute('aria-checked', 'true'))
    fireEvent.click(gemini)
    await waitFor(async () => expect(await bridge.settings.get(HIDDEN_KEY)).toBe('["claude","codex","gemini"]'))
  })

  it('hiding one installed provider from the fallback keeps a stored choice for one not installed', async () => {
    const bridge = setup({ claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' }, { [HIDDEN_KEY]: '["claude","codex","gemini"]' })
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

describe('ProvidersSettings install and sign-in', () => {
  it('installs Copilot through the agent bridge and points sign-in to Terminal', async () => {
    const bridge = setup({ ...everyAgent('installed'), copilot: 'missing' })
    const install = vi.spyOn(bridge.agents, 'install')
    const copilot = block('Copilot')
    fireEvent.click(await copilot.findByRole('button', { name: 'Install Copilot' }))
    expect(install).toHaveBeenCalledWith('copilot')
    expect(await copilot.findByText('Installed')).toBeInTheDocument()
    expect(copilot.getByText('copilot login')).toBeInTheDocument()
    expect(copilot.getByRole('group', { name: 'Copilot models' })).toBeInTheDocument()
    expect(copilot.queryByRole('button', { name: /Sign in/ })).not.toBeInTheDocument()
    expect(copilot.queryByText('Usage not read yet')).not.toBeInTheDocument()
  })

  it('a missing provider has Install, which installs it from Orbit and shows it installed', async () => {
    const bridge = setup({ claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' })
    const install = vi.spyOn(bridge.agents, 'install')
    await waitFor(() => expect(block('Gemini').getByText('Not found')).toBeInTheDocument())
    expect(block('Claude').queryByRole('button', { name: 'Install Claude' })).not.toBeInTheDocument()
    fireEvent.click(block('Gemini').getByRole('button', { name: 'Install Gemini' }))
    expect(install).toHaveBeenCalledWith('gemini')
    await waitFor(() => expect(block('Gemini').getByText('Installed')).toBeInTheDocument())
    expect(block('Gemini').queryByRole('button', { name: 'Install Gemini' })).not.toBeInTheDocument()
    expect(await block('Gemini').findByRole('group', { name: 'Gemini models' })).toBeInTheDocument()
  })

  it('a failed install says why under its row, with the output', async () => {
    const bridge = createFixtureBridge({ agents: { claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' }, usage: USAGE, installs: { codex: { ok: false, output: 'ditto: /Applications/ChatGPT.app: Permission denied' } } })
    render(
      <AgentsProvider bridge={bridge}>
        <UsageProvider bridge={bridge}>
          <ProvidersSettings settings={bridge.settings} chrome={bridge.chrome} remoteControl={bridge} />
        </UsageProvider>
      </AgentsProvider>,
    )
    fireEvent.click(await block('ChatGPT').findByRole('button', { name: 'Install ChatGPT' }))
    const alert = await block('ChatGPT').findByRole('alert')
    expect(alert).toHaveTextContent('Could not install ChatGPT.')
    expect(alert).toHaveTextContent('Permission denied')
    expect(block('ChatGPT').getByText('Not found')).toBeInTheDocument()
  })

  it('Claude signed out says so with Sign in; signed in, neither', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), usage: USAGE, claudeAuth: 'signed-out' })
    render(
      <AgentsProvider bridge={bridge}>
        <UsageProvider bridge={bridge}>
          <ProvidersSettings settings={bridge.settings} chrome={bridge.chrome} remoteControl={bridge} />
        </UsageProvider>
      </AgentsProvider>,
    )
    expect(await block('Claude').findByText('Not signed in')).toBeInTheDocument()
    fireEvent.click(block('Claude').getByRole('button', { name: 'Sign in to Claude' }))
    await waitFor(() => expect(block('Claude').getByText('Installed')).toBeInTheDocument())
    expect(block('Claude').queryByRole('button', { name: 'Sign in to Claude' })).not.toBeInTheDocument()
    expect(block('ChatGPT').queryByRole('button', { name: /^Sign in/ })).not.toBeInTheDocument()
  })

  it("installing another agent reads Claude's sign-in again (main forgot it): one made outside Orbit flips the row to Installed", async () => {
    const bridge = createFixtureBridge({ agents: { ...everyAgent('installed'), codex: 'missing' }, usage: USAGE })
    let auth: 'signed-in' | 'signed-out' = 'signed-out'
    bridge.agents.claudeAuth = vi.fn(async () => auth)
    render(
      <AgentsProvider bridge={bridge}>
        <UsageProvider bridge={bridge}>
          <ProvidersSettings settings={bridge.settings} chrome={bridge.chrome} remoteControl={bridge} />
        </UsageProvider>
      </AgentsProvider>,
    )
    expect(await block('Claude').findByText('Not signed in')).toBeInTheDocument()
    auth = 'signed-in'
    fireEvent.click(block('ChatGPT').getByRole('button', { name: 'Install ChatGPT' }))
    await waitFor(() => expect(block('Claude').getByText('Installed')).toBeInTheDocument())
    expect(block('Claude').queryByText('Not signed in')).not.toBeInTheDocument()
    expect(block('Claude').queryByRole('button', { name: 'Sign in to Claude' })).not.toBeInTheDocument()
  })

  it('an install under way has a Stop beside it: Stop ends it, with no failure shown, and Install comes back', async () => {
    const bridge = createFixtureBridge({ agents: { ...everyAgent('installed'), codex: 'missing' }, usage: USAGE })
    let end: (r: AgentActionResult) => void = () => {}
    bridge.agents.install = vi.fn(() => new Promise<AgentActionResult>((resolve) => (end = resolve)))
    bridge.agents.stop = vi.fn(async () => end({ ok: false, output: 'Downloading...\nStopped' }))
    render(
      <AgentsProvider bridge={bridge}>
        <UsageProvider bridge={bridge}>
          <ProvidersSettings settings={bridge.settings} chrome={bridge.chrome} remoteControl={bridge} />
        </UsageProvider>
      </AgentsProvider>,
    )
    expect(block('ChatGPT').queryByRole('button', { name: 'Stop installing ChatGPT' })).not.toBeInTheDocument()
    fireEvent.click(await block('ChatGPT').findByRole('button', { name: 'Install ChatGPT' }))
    expect(await block('ChatGPT').findByRole('button', { name: 'Install ChatGPT' })).toHaveTextContent('Installing')
    fireEvent.click(block('ChatGPT').getByRole('button', { name: 'Stop installing ChatGPT' }))
    expect(bridge.agents.stop).toHaveBeenCalledWith('codex')
    await waitFor(() => expect(block('ChatGPT').getByRole('button', { name: 'Install ChatGPT' })).toHaveTextContent(/^Install$/))
    expect(block('ChatGPT').queryByRole('button', { name: 'Stop installing ChatGPT' })).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('a sign-in under way has a Stop beside it too', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), usage: USAGE, claudeAuth: 'signed-out' })
    let end: (r: AgentActionResult) => void = () => {}
    bridge.agents.claudeSignIn = vi.fn(() => new Promise<AgentActionResult>((resolve) => (end = resolve)))
    bridge.agents.stop = vi.fn(async () => end({ ok: false, output: 'Stopped' }))
    render(
      <AgentsProvider bridge={bridge}>
        <UsageProvider bridge={bridge}>
          <ProvidersSettings settings={bridge.settings} chrome={bridge.chrome} remoteControl={bridge} />
        </UsageProvider>
      </AgentsProvider>,
    )
    fireEvent.click(await block('Claude').findByRole('button', { name: 'Sign in to Claude' }))
    fireEvent.click(await block('Claude').findByRole('button', { name: 'Stop signing in to Claude' }))
    expect(bridge.agents.stop).toHaveBeenCalledWith('claude')
    await waitFor(() => expect(block('Claude').getByRole('button', { name: 'Sign in to Claude' })).toHaveTextContent(/^Sign in$/))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

})

describe('ProvidersSettings Update', () => {
  function renderWith(bridge: ReturnType<typeof createFixtureBridge>) {
    render(
      <AgentsProvider bridge={bridge}>
        <UsageProvider bridge={bridge}>
          <ProvidersSettings settings={bridge.settings} chrome={bridge.chrome} remoteControl={bridge} />
        </UsageProvider>
      </AgentsProvider>,
    )
  }

  it('Claude and Gemini installed each have Update; ChatGPT (updated by its app) and a missing CLI have none', async () => {
    setup({ claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' })
    expect(await block('Claude').findByRole('button', { name: 'Update Claude' })).toHaveTextContent(/^Update$/)
    expect(block('ChatGPT').queryByRole('button', { name: /^Update/ })).not.toBeInTheDocument()
    expect(block('Gemini').queryByRole('button', { name: /^Update/ })).not.toBeInTheDocument()
    expect(block('Gemini').getByRole('button', { name: 'Install Gemini' })).toBeInTheDocument()
  })

  it('Update runs that CLI\'s update and says what it answered last under the row', async () => {
    const bridge = createFixtureBridge({
      agents: everyAgent('installed'),
      usage: USAGE,
      updates: { gemini: { ok: true, output: 'Checking for updates...\nUpdated agy 1.4.0 -> 1.5.0\n' } },
    })
    const update = vi.spyOn(bridge.agents, 'update')
    renderWith(bridge)
    fireEvent.click(await block('Gemini').findByRole('button', { name: 'Update Gemini' }))
    expect(await block('Gemini').findByRole('status')).toHaveTextContent(/^Updated agy 1\.4\.0 -> 1\.5\.0$/)
    expect(update).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledWith('gemini')
    // Only that row: Claude's says nothing.
    expect(block('Claude').queryByRole('status')).not.toBeInTheDocument()
    expect(block('Gemini').getByRole('button', { name: 'Update Gemini' })).toHaveTextContent(/^Update$/)
  })

  it('an update that printed nothing says the CLI is up to date', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), usage: USAGE, updates: { claude: { ok: true, output: '  \n' } } })
    renderWith(bridge)
    fireEvent.click(await block('Claude').findByRole('button', { name: 'Update Claude' }))
    expect(await block('Claude').findByRole('status')).toHaveTextContent('Claude is up to date.')
  })

  it('a failed update says why under its row, with the output, and a later one that works clears it', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), usage: USAGE })
    bridge.agents.update = vi
      .fn<(p: string) => Promise<AgentActionResult>>()
      .mockResolvedValueOnce({ ok: false, output: 'Error: EACCES writing ~/.local/share/claude\nThe update failed (exit 1).' })
      .mockResolvedValueOnce({ ok: true, output: 'Claude Code is up to date (2.1.340)' })
    renderWith(bridge)
    fireEvent.click(await block('Claude').findByRole('button', { name: 'Update Claude' }))
    const alert = await block('Claude').findByRole('alert')
    expect(alert).toHaveTextContent('Could not update Claude.')
    expect(alert).toHaveTextContent('EACCES')
    expect(alert).toHaveTextContent('The update failed (exit 1).')
    expect(block('Claude').queryByRole('status')).not.toBeInTheDocument()
    fireEvent.click(block('Claude').getByRole('button', { name: 'Update Claude' }))
    expect(await block('Claude').findByRole('status')).toHaveTextContent('Claude Code is up to date (2.1.340)')
    expect(block('Claude').queryByRole('alert')).not.toBeInTheDocument()
  })

  it('an update under way says Updating with a Stop: Stop ends it with no failure shown, and Update comes back', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), usage: USAGE })
    let end: (r: AgentActionResult) => void = () => {}
    bridge.agents.update = vi.fn(() => new Promise<AgentActionResult>((resolve) => (end = resolve)))
    bridge.agents.stop = vi.fn(async () => end({ ok: false, output: 'Checking for updates...\nStopped' }))
    renderWith(bridge)
    fireEvent.click(await block('Claude').findByRole('button', { name: 'Update Claude' }))
    expect(await block('Claude').findByRole('button', { name: 'Update Claude' })).toHaveTextContent('Updating')
    expect(block('Claude').getByRole('button', { name: 'Update Claude' })).toBeDisabled()
    fireEvent.click(block('Claude').getByRole('button', { name: 'Stop updating Claude' }))
    expect(bridge.agents.stop).toHaveBeenCalledWith('claude')
    await waitFor(() => expect(block('Claude').getByRole('button', { name: 'Update Claude' })).toHaveTextContent(/^Update$/))
    expect(block('Claude').queryByRole('button', { name: 'Stop updating Claude' })).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('Claude signed out shows Sign in, not Update', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), usage: USAGE, claudeAuth: 'signed-out' })
    renderWith(bridge)
    expect(await block('Claude').findByRole('button', { name: 'Sign in to Claude' })).toBeInTheDocument()
    expect(block('Claude').queryByRole('button', { name: 'Update Claude' })).not.toBeInTheDocument()
  })

  it('an update clicked before the sign-in status answers stays the row\'s action while it runs, even if it says signed out', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), usage: USAGE })
    let answerAuth: (a: 'signed-out') => void = () => {}
    bridge.agents.claudeAuth = vi.fn(() => new Promise<'signed-out'>((resolve) => (answerAuth = resolve)))
    let end: (r: AgentActionResult) => void = () => {}
    bridge.agents.update = vi.fn(() => new Promise<AgentActionResult>((resolve) => (end = resolve)))
    renderWith(bridge)
    fireEvent.click(await block('Claude').findByRole('button', { name: 'Update Claude' }))
    await act(async () => answerAuth('signed-out'))
    expect(block('Claude').getByRole('button', { name: 'Update Claude' })).toHaveTextContent('Updating')
    expect(block('Claude').getByRole('button', { name: 'Stop updating Claude' })).toBeInTheDocument()
    expect(block('Claude').queryByRole('button', { name: 'Sign in to Claude' })).not.toBeInTheDocument()
    await act(async () => end({ ok: true, output: 'Updated to 2.1.341' }))
    expect(await block('Claude').findByRole('status')).toHaveTextContent('Updated to 2.1.341')
    // Once it ended, the row offers what now applies: Sign in.
    expect(block('Claude').getByRole('button', { name: 'Sign in to Claude' })).toBeInTheDocument()
  })

  it("Check again's fresh detection clears what the last update said", async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), usage: USAGE })
    renderWith(bridge)
    fireEvent.click(await block('Claude').findByRole('button', { name: 'Update Claude' }))
    expect(await block('Claude').findByRole('status')).toHaveTextContent('Already up to date.')
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(block('Claude').queryByRole('status')).not.toBeInTheDocument())
    expect(await block('Claude').findByRole('button', { name: 'Update Claude' })).toHaveTextContent(/^Update$/)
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
    setup({ claude: 'installed', codex: 'missing', gemini: 'installed', copilot: 'missing' }, { [HIDDEN_KEY]: JSON.stringify(['claude']) })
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
