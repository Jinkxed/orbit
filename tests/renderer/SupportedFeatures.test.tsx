import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createFixtureBridge, sampleModels } from '../../src/renderer/fixtures/orbit.fixture'
import { ClaudeVersionProvider } from '../../src/renderer/composer/claudeVersion'
import { ModelsProvider, useModels } from '../../src/renderer/state/useModels'
import { AgentsProvider } from '../../src/renderer/state/useAgents'
import { FeatureFinder } from '../../src/renderer/settings/FeatureFinder'
import { EXPERIMENTAL, NOT_SUPPORTED, supportedFeatures, SupportedFeatures } from '../../src/renderer/settings/SupportedFeatures'
import { AGENT_PREFERRED_KEY, everyAgent, HIDDEN_KEY } from '../../src/shared/agents'
import { findModel, MODELS_SHOWN_KEY, setDiscovered } from '../../src/shared/models'
import * as capabilities from '../../src/shared/capabilities'
import * as featureFacts from '../../src/shared/providerFeatures'

/** The feature table's rows, header row first, each as its cells' text. */
function rows(): string[][] {
  render(<SupportedFeatures />)
  return within(screen.getByRole('table', { name: 'Supported features' }))
    .getAllByRole('row')
    .map((row) => [...row.querySelectorAll('th, td')].map((c) => c.textContent ?? ''))
}

describe('Supported features', () => {
  it('lists every feature with its Claude, ChatGPT and Gemini support under a Feature, Claude, ChatGPT, Gemini header', () => {
    const [header, ...body] = rows()
    expect(header).toEqual(['Feature', 'Claude', 'ChatGPT', 'Gemini'])
    expect(body).toEqual(supportedFeatures().map((f) => [f.name, f.support.claude, f.support.codex, f.support.gemini]))
  })

  it('skips rendering the comparison when its parent updates', () => {
    const facts = vi.spyOn(featureFacts, 'providerFeatures')
    onTestFinished(() => facts.mockRestore())
    const page = (status: string) => (
      <>
        <output>{status}</output>
        <SupportedFeatures />
      </>
    )
    const { rerender } = render(page('Idle'))
    expect(facts).toHaveBeenCalledTimes(1)

    rerender(page('Working'))

    expect(screen.getByText('Working')).toBeInTheDocument()
    expect(facts).toHaveBeenCalledTimes(1)
  })

  it('shows read-only Orbit capability discovery on all three CLIs with session tools connected', () => {
    const connected = 'Yes, when session tools are connected'
    expect(rows()).toContainEqual(['Read-only Orbit capability discovery', connected, connected, connected])
  })

  // Pinned: what the Gemini provider does and does not do in v1, as verified on this branch.
  it('says what Gemini supports and what it does not', () => {
    const gemini = new Map(rows().map((r) => [r[0], r[3]]))
    expect(gemini.get('Start and resume sessions')).toBe('Yes')
    expect(gemini.get('Answer approvals and questions')).toBe('Approvals, Allow or Deny only')
    expect(gemini.get('! shell commands')).toBe('Yes')
    expect(gemini.get('Sessions from other apps on the board')).toBe('No')
    expect(gemini.get('Child sessions (fresh or fork)')).toBe('Yes')
    expect(NOT_SUPPORTED.join('\n')).not.toMatch(/fork/i)
    expect(gemini.get('Housekeeping (titles, waiting checks)')).toBe('Yes; Linear ticket checks run on Claude')
    expect(gemini.get('Tasks')).toBe('Yes')
    expect(NOT_SUPPORTED.join('\n')).not.toMatch(/Tasks|housekeeping/)
  })

  // Pinned: a shift item runs as an ordinary session on whichever model it is given, so every provider runs
  // shifts; and since shifts make worktrees and branches, Not supported no longer says Orbit makes none.
  it('shifts run on every provider, and only shifts make worktrees', () => {
    expect(rows()).toContainEqual(['Shifts: work run while you are away, on a schedule or by hand', 'Yes', 'Yes', 'Yes'])
    expect(NOT_SUPPORTED).toContain('Creating worktrees or branches for the sessions you start (only shifts make their own)')
  })

  // Pinned: OpenRouter's routers run as Codex sessions, which Codex still needs a ChatGPT sign-in for, and the
  // ChatGPT app cannot open them, since their provider exists only in what Orbit sends Codex.
  it("OpenRouter's models run on ChatGPT's Codex only, and its sessions do not open in Codex", () => {
    const table = rows()
    expect(table).toContainEqual(["OpenRouter's Auto and Auto Code models", 'No', 'Yes; with an OpenRouter key, still on a ChatGPT sign-in', 'No'])
    expect(table).toContainEqual(['Open in Claude, Open in Codex', 'Yes; the Claude app adds one Orbit started', 'Yes, except sessions on OpenRouter', 'No'])
  })

  // Pinned on purpose: Chad confirmed computer use works on both providers, and the table must keep saying so.
  it('computer use works with both Claude and ChatGPT', () => {
    expect(rows()).toContainEqual(['Computer use', 'Yes', 'Yes', 'No'])
  })

  // Pinned: PDFs attach on every provider; Claude reads them inline, the others from the saved path. Any other file
  // attaches too, read from its saved path everywhere.
  it('PDFs and files of any other type attach on every provider', () => {
    const table = rows()
    expect(table).toContainEqual(['PDF attachments', "Yes; only a path into another app's session", 'Yes; read from its saved path', 'Yes; read from its saved path'])
    expect(table).toContainEqual(['Other file attachments (any type)', 'Yes; read from its saved path', 'Yes; read from its saved path', 'Yes; read from its saved path'])
    expect(NOT_SUPPORTED.join('\n')).not.toMatch(/Attachments other/)
  })

  it('fast mode lists the Claude models that offer it, is Yes for ChatGPT, where every model does, and No for Gemini', () => {
    expect(rows()).toContainEqual(['Fast mode (in the model menu)', 'Opus 5.5, Fable 5.2 (Claude Code 2.1.321+)', 'Yes', 'No'])
  })

  it("fast mode reads the provider's current discovered models, whatever Chad's checklist shows", async () => {
    const bridge = createFixtureBridge({
      agents: everyAgent('installed'),
      models: sampleModels(),
      settings: { [MODELS_SHOWN_KEY]: '{"claude-opus-4-8":true,"claude-opus-5-5":false}' },
    })
    function Checklist() {
      return <output aria-label="checklist">{JSON.stringify(useModels().shown)}</output>
    }
    render(
      <ModelsProvider bridge={bridge}>
        <Checklist />
        <SupportedFeatures />
      </ModelsProvider>,
    )
    await waitFor(() => expect(screen.getByLabelText('checklist')).toHaveTextContent('claude-opus-4-8'))
    await waitFor(() => expect(findModel('claude-opus-4-8')).toBeDefined())
    // Discovered: this Claude Code lists Fable 5.2 without fast mode; with no version known here, the row names the one
    // it needs (the seed's fastSince). Opus 4.8 is older, checked or not, and Opus 5.5 current, unchecked or not.
    const fast = () => screen.getAllByRole('row').map((row) => [...row.querySelectorAll('th, td')].map((c) => c.textContent ?? '')).find((r) => r[0]!.startsWith('Fast mode'))
    expect(fast()).toEqual(['Fast mode (in the model menu)', 'Opus 5.5, Fable 5.2 (Claude Code 2.1.321+)', 'Yes', 'No'])
    // A newly discovered fast model shows with nothing else changing.
    const helium = { id: 'gemini-5-helium', provider: 'gemini' as const, label: 'Gemini 5 Helium', fast: true as const }
    act(() => bridge.setModels({ ...sampleModels(), gemini: [...sampleModels().gemini!, helium] }))
    await waitFor(() => expect(fast()).toEqual(['Fast mode (in the model menu)', 'Opus 5.5, Fable 5.2 (Claude Code 2.1.321+)', 'Yes', 'Gemini 5 Helium']))
  })

  it("a model listed without fast mode shows the Claude Code it needs while this Mac's is older, and drops once it is not", async () => {
    // Discovered as an older Claude Code lists it: Fable 5.2 without fast mode.
    setDiscovered({
      claude: [
        { id: 'claude-opus-5-5', provider: 'claude', label: 'Opus 5.5', fast: true, current: true },
        { id: 'claude-fable-5-2', provider: 'claude', label: 'Fable 5.2', current: true },
      ],
    })
    const fast = () => screen.getAllByRole('row').map((row) => [...row.querySelectorAll('th, td')].map((c) => c.textContent ?? '')).find((r) => r[0]!.startsWith('Fast mode'))![1]
    const view = render(
      <ClaudeVersionProvider read={async () => '2.1.319'}>
        <SupportedFeatures />
      </ClaudeVersionProvider>,
    )
    await act(async () => {})
    expect(fast()).toBe('Opus 5.5, Fable 5.2 (Claude Code 2.1.321+)')
    view.unmount()
    // A Claude Code at that version still listing none: Fable 5.2 has no fast mode, and the table says so.
    render(
      <ClaudeVersionProvider read={async () => '2.1.321'}>
        <SupportedFeatures />
      </ClaudeVersionProvider>,
    )
    await waitFor(() => expect(fast()).toBe('Opus 5.5'))
  })

  it('fast mode is No for a provider with no current model', () => {
    setDiscovered({ gemini: [] })
    expect(supportedFeatures().find((f) => f.name.startsWith('Fast mode'))!.support.gemini).toBe('No')
  })

  // Pinned: slash commands and skills work on every provider, anywhere in a message, and @ file mentions in
  // every composer.
  it('slash commands are supported on every provider', () => {
    const shown = rows()
    expect(shown).toContainEqual(['Slash commands and skills from every provider', 'Yes', 'Yes', 'Yes'])
    expect(shown).toContainEqual(['Skills anywhere in a message, not just first', 'Yes', 'Yes', 'Not yet tried'])
    expect(shown).toContainEqual(['@ file mentions in the composer', 'Yes', 'Yes', 'Yes'])
    expect(NOT_SUPPORTED.join('\n')).not.toMatch(/@ mention/i)
    expect(NOT_SUPPORTED.join('\n')).not.toMatch(/slash/i)
  })

  it('does not list session notifications as unsupported', () => {
    expect(NOT_SUPPORTED.join('\n')).not.toMatch(/^Notifications\b/im)
  })

  it("effort lists each provider's range, lowest to highest", () => {
    expect(rows()).toContainEqual(['Effort', 'Low to Max', 'Low to Ultra', 'Low to Extra high'])
  })

  // Pinned: the ChatGPT dot is experimental; Claude Cowork and chat, and ChatGPT chat, stay unsupported, each
  // pointing to the surface that is, first in the list.
  it('lists the ChatGPT dot under Experimental, and still not ChatGPT chat', () => {
    render(<SupportedFeatures />)
    expect(screen.getByRole('heading', { name: 'Experimental' })).toBeInTheDocument()
    const items = within(screen.getByRole('list', { name: 'Experimental' })).getAllByRole('listitem')
    expect(items.map((li) => li.textContent)).toEqual(EXPERIMENTAL)
    expect(EXPERIMENTAL).toHaveLength(1)
    expect(EXPERIMENTAL[0]).toMatch(/^ChatGPT dot: /)
    expect(NOT_SUPPORTED.slice(0, 2)).toEqual(['Claude Cowork and chat sessions (Claude Code only supported)', 'ChatGPT Chat/Work sessions (ChatGPT Codex only supported)'])
    expect(supportedFeatures().map((f) => f.name).join('\n')).not.toMatch(/dot/i)
  })

  // Pinned: Cowork is not supported (2026-12-09), and each agent installs from Orbit.
  it('lists installing the agents as supported, and Cowork only as not supported', () => {
    const shown = rows()
    expect(shown).toContainEqual(['Install the agent from Orbit', 'Yes', 'Yes; installs the ChatGPT app', 'Yes'])
    expect(shown.flat().join('\n')).not.toMatch(/cowork/i)
  })

  it('lists what Orbit does not support under its own heading, and no longer an effort picker', () => {
    render(<SupportedFeatures />)
    expect(screen.getByRole('heading', { name: 'Not supported' })).toBeInTheDocument()
    const items = within(screen.getByRole('list', { name: 'Not supported' })).getAllByRole('listitem')
    expect(items.map((li) => li.textContent)).toEqual(NOT_SUPPORTED)
    expect(NOT_SUPPORTED.join('\n')).not.toMatch(/effort/i)
  })
})

it('uses local provider visibility for setup and ignores unchanged evidence', async () => {
  const resolve = vi.spyOn(capabilities, 'resolveCapability')
  onTestFinished(() => resolve.mockRestore())
  const bridge = createFixtureBridge({
    agents: everyAgent('installed'),
    settings: { [AGENT_PREFERRED_KEY]: 'claude', [HIDDEN_KEY]: '["codex"]' },
  })
  const detect = vi.spyOn(bridge.agents, 'detect')
  const setup = vi.fn()
  render(<AgentsProvider bridge={bridge}><FeatureFinder onSetup={setup} /></AgentsProvider>)
  await act(async () => {})
  expect(detect).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'Feature provider: Claude' }))
  fireEvent.click(screen.getByRole('option', { name: 'ChatGPT' }))
  fireEvent.change(screen.getByRole('searchbox', { name: 'Find a feature' }), { target: { value: 'Chrome' } })
  expect(screen.getByRole('list', { name: 'Matching features' })).toHaveTextContent('Setup required')
  expect(screen.getByText('Turn on Show for this provider in Settings.')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Provider setup' }))
  expect(setup).toHaveBeenCalledExactlyOnceWith('providers')
  resolve.mockClear()
  await act(async () => { await bridge.settings.set(HIDDEN_KEY, '["codex"]') })
  expect(resolve).not.toHaveBeenCalled()
  expect(detect).toHaveBeenCalledTimes(1)
})
