import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { SessionCard } from '../../src/renderer/board/SessionCard'
import { HostBadge, PATHS } from '../../src/renderer/board/brands'
import { ModelPicker } from '../../src/renderer/composer/ModelPicker'
import { EffortPicker, runAgent } from '../../src/renderer/composer/RunSettings'
import { useShownChoice } from '../../src/renderer/composer/send'
import { DefaultModelPicker } from '../../src/renderer/settings/DefaultModelPicker'
import { createFixtureBridge, OPENROUTER_PREVIEW_RUN, sampleSeed, withOpenRouterPreview } from '../../src/renderer/fixtures/orbit.fixture'
import { ModelsSettings } from '../../src/renderer/settings/ModelsSettings'
import { OPENROUTER_NEEDS_CODEX, OpenRouterSettings } from '../../src/renderer/settings/OpenRouterSettings'
import { OpenExternal } from '../../src/renderer/openExternal'
import { ProvidersSettings } from '../../src/renderer/settings/ProvidersSettings'
import { AgentsProvider, useAgents } from '../../src/renderer/state/useAgents'
import { ModelsProvider } from '../../src/renderer/state/useModels'
import { OpenRouterProvider, useOpenRouter } from '../../src/renderer/state/useOpenRouter'
import { CostChip } from '../../src/renderer/usage/CostChip'
import { UsageProvider } from '../../src/renderer/usage/useUsage'
import { AGENT_DEFAULT_KEY, AGENT_PREFERRED_KEY, type DetectedAgents, everyAgent } from '../../src/shared/agents'
import type { SessionCost } from '../../src/shared/cost'
import { choiceForModel, modelRoute, MODELS_SHOWN_KEY } from '../../src/shared/models'
import { NO_OPENROUTER, NOT_AN_OPENROUTER_KEY, OPENROUTER_KEYS_URL, OPENROUTER_ROUTING_URL, OPENROUTER_SHOWN_KEY, type OpenRouterStatus } from '../../src/shared/openrouter'
import type { AgentChoice, ChangeEvent, OrbitBridge, Run } from '../../src/shared/types'
import { outsideRow } from './helpers'
import { tooltipOf } from './tooltip'

const SPEND: OpenRouterStatus = {
  source: 'keychain',
  usage: { label: 'Orbit', total: 12.4, daily: 0.93, weekly: 5.87, monthly: 12.4, limit: 50, remaining: 37.6 },
  error: null,
}
const BILLED: SessionCost = { usd: 0, unpriced: [], partial: false, billedBy: ['OpenRouter'] }

interface Setup {
  agents?: DetectedAgents
  openrouter?: OpenRouterStatus
  settings?: Record<string, string>
}

/** A fixture bridge with OpenRouter seeded, and `ui` under every provider the band and the pickers read. */
function renderWith({ agents = everyAgent('installed'), openrouter, settings = {} }: Setup, ui: ReactNode) {
  const bridge = createFixtureBridge({ agents, settings, ...(openrouter ? { openrouter } : {}) })
  const openExternal = vi.fn()
  render(
    <OpenExternal.Provider value={openExternal}>
      <AgentsProvider bridge={bridge}>
        <OpenRouterProvider bridge={bridge}>
          <ModelsProvider bridge={bridge}>
            <UsageProvider bridge={bridge}>{ui}</UsageProvider>
          </ModelsProvider>
        </OpenRouterProvider>
      </AgentsProvider>
    </OpenExternal.Provider>,
  )
  return { bridge, openExternal }
}

/** Settings > Providers on a fixture bridge, under every provider it reads. */
function renderProviders(setup: Setup = {}) {
  const bridge = createFixtureBridge({ agents: setup.agents ?? everyAgent('installed'), settings: setup.settings ?? {}, ...(setup.openrouter ? { openrouter: setup.openrouter } : {}) })
  const openExternal = vi.fn()
  render(
    <OpenExternal.Provider value={openExternal}>
      <AgentsProvider bridge={bridge}>
        <OpenRouterProvider bridge={bridge}>
          <ModelsProvider bridge={bridge}>
            <UsageProvider bridge={bridge}>
              <ProvidersSettings settings={bridge.settings} chrome={bridge.chrome} remoteControl={bridge} />
            </UsageProvider>
          </ModelsProvider>
        </OpenRouterProvider>
      </AgentsProvider>
    </OpenExternal.Provider>,
  )
  return { bridge, openExternal }
}

const band = () => within(screen.getByRole('group', { name: 'OpenRouter' }))
const keyField = () => band().getByLabelText('OpenRouter key')

describe('Settings > Providers: the OpenRouter band', () => {
  it('follows the CLI bands; with no key it says so, offers a key field and a link to make one, and no Remove', async () => {
    const { openExternal } = renderProviders()
    const groups = within(screen.getByRole('group', { name: 'Providers' }))
    await waitFor(() => expect(band().getByText('No key')).toBeInTheDocument())
    expect(groups.getAllByRole('checkbox', { name: /^Show / }).map((c) => c.getAttribute('aria-label'))).toEqual([
      'Show Claude',
      'Show ChatGPT',
      'Show Gemini',
      'Show Copilot',
      'Show OpenRouter',
    ])
    expect(keyField()).toHaveAttribute('type', 'password')
    expect(band().getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(band().queryByRole('button', { name: /Remove/ })).toBeNull()
    expect(band().queryByText('Key set')).toBeNull()
    expect(band().queryByRole('button', { name: 'Cancel' })).toBeNull()
    expect(band().queryByText('Today')).toBeNull()
    fireEvent.click(band().getByRole('button', { name: 'Get a key' }))
    expect(openExternal).toHaveBeenCalledWith(OPENROUTER_KEYS_URL)
    fireEvent.click(band().getByRole('button', { name: 'Cost tier and allowed models' }))
    expect(openExternal).toHaveBeenCalledWith(OPENROUTER_ROUTING_URL)
    // Auto and Auto Code, named without the OpenRouter the band already says, checked by default.
    const models = band().getByRole('group', { name: 'OpenRouter models' })
    expect(within(models).getAllByRole('checkbox').map((c) => c.textContent)).toEqual(['Auto Code', 'Auto'])
    expect(within(models).getByRole('checkbox', { name: 'Auto Code' })).toHaveAttribute('aria-checked', 'true')
  })

  it("a key saved in the Keychain: its source, the key's spend and what is left of its limit, and Remove", async () => {
    renderProviders({ openrouter: SPEND })
    expect(await band().findByText('Key saved in Keychain')).toBeInTheDocument()
    const spend = (label: string) => band().getByText(label).nextElementSibling?.textContent
    expect(spend('Today')).toBe('$0.93')
    expect(spend('This week')).toBe('$5.87')
    expect(spend('This month')).toBe('$12.40')
    expect(spend('Limit')).toBe('$37.60 of $50.00 left')
    expect(band().getByRole('button', { name: 'Remove the saved OpenRouter key' })).toBeInTheDocument()
  })

  it('reads the spend as the band opens, once, when there is a key; never without one', async () => {
    const withKey = createFixtureBridge({ agents: everyAgent('installed'), settings: {}, openrouter: SPEND })
    const read = vi.spyOn(withKey.openrouter, 'refresh')
    const { unmount } = render(
      <AgentsProvider bridge={withKey}>
        <OpenRouterProvider bridge={withKey}>
          <ModelsProvider bridge={withKey}>
            <OpenRouterSettings />
          </ModelsProvider>
        </OpenRouterProvider>
      </AgentsProvider>,
    )
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1))
    // Its answer is an openrouter change, read again as status: no second spend read.
    expect(await band().findByText('Today')).toBeInTheDocument()
    expect(read).toHaveBeenCalledTimes(1)
    unmount()
    const noKey = createFixtureBridge({ agents: everyAgent('installed'), settings: {} })
    const none = vi.spyOn(noKey.openrouter, 'refresh')
    render(
      <AgentsProvider bridge={noKey}>
        <OpenRouterProvider bridge={noKey}>
          <ModelsProvider bridge={noKey}>
            <OpenRouterSettings />
          </ModelsProvider>
        </OpenRouterProvider>
      </AgentsProvider>,
    )
    expect(await band().findByText('No key')).toBeInTheDocument()
    expect(none).not.toHaveBeenCalled()
  })

  it('spend kept from an earlier read says under it why the last read failed', async () => {
    renderProviders({ openrouter: { ...SPEND, error: 'OpenRouter did not answer' } })
    expect(await band().findByText('Last check failed: OpenRouter did not answer')).toBeInTheDocument()
    expect(band().getByText('Today')).toBeInTheDocument()
  })

  it('no limit on the key: no Limit line', async () => {
    renderProviders({ openrouter: { ...SPEND, usage: { ...SPEND.usage!, limit: null, remaining: null } } })
    expect(await band().findByText('Today')).toBeInTheDocument()
    expect(band().queryByText('Limit')).toBeNull()
  })

  it("the shell's key: says where it comes from, that spend is not read yet, Key set with Edit, and offers no Remove", async () => {
    renderProviders({ openrouter: { source: 'shell', usage: null, error: null } })
    expect(await band().findByText('Using OPENROUTER_API_KEY from your shell')).toBeInTheDocument()
    expect(band().getByText('Spend not read yet')).toBeInTheDocument()
    expect(band().getByText('Key set')).toBeInTheDocument()
    expect(band().getByRole('button', { name: 'Edit the OpenRouter key' })).toBeInTheDocument()
    expect(band().queryByRole('button', { name: /Remove/ })).toBeNull()
  })

  it('a failed spend read says why, in place of the spend', async () => {
    renderProviders({ openrouter: { source: 'shell', usage: null, error: 'This key is not valid' } })
    expect(await band().findByText('This key is not valid')).toBeInTheDocument()
    expect(band().queryByText('Spend not read yet')).toBeNull()
    expect(band().queryByText('Today')).toBeNull()
  })

  it('a refused key says why inline, keeps what was typed and saves nothing; a good one saves and shows Key set, Edit and Remove', async () => {
    const { bridge } = renderProviders()
    await band().findByText('No key')
    fireEvent.change(keyField(), { target: { value: 'not-a-key' } })
    fireEvent.click(band().getByRole('button', { name: 'Save' }))
    expect(await band().findByRole('alert')).toHaveTextContent(NOT_AN_OPENROUTER_KEY)
    expect(keyField()).toHaveValue('not-a-key')
    expect((await bridge.openrouter.status()).source).toBeNull()
    fireEvent.change(keyField(), { target: { value: ' sk-or-v1-0123456789abcdef ' } })
    fireEvent.submit(keyField().closest('form')!)
    expect(await band().findByText('Key saved in Keychain')).toBeInTheDocument()
    expect(band().getByText('Key set')).toBeInTheDocument()
    expect(band().queryByLabelText('OpenRouter key')).toBeNull()
    expect(band().queryByRole('button', { name: 'Get a key' })).toBeNull()
    expect(band().queryByRole('alert')).toBeNull()
    expect(band().getByRole('button', { name: 'Edit the OpenRouter key' })).toBeInTheDocument()
    expect(band().getByRole('button', { name: 'Remove the saved OpenRouter key' })).toBeInTheDocument()
  })

  it('Edit opens an empty field with Cancel in place of Key set; Cancel drops what was typed and closes it', async () => {
    renderProviders({ openrouter: SPEND })
    fireEvent.click(await band().findByRole('button', { name: 'Edit the OpenRouter key' }))
    expect(keyField()).toHaveValue('')
    expect(keyField()).toHaveFocus()
    expect(band().queryByText('Key set')).toBeNull()
    expect(band().queryByRole('button', { name: /Remove/ })).toBeNull()
    fireEvent.change(keyField(), { target: { value: 'sk-or-v1-typed' } })
    fireEvent.click(band().getByRole('button', { name: 'Cancel' }))
    expect(band().getByText('Key set')).toBeInTheDocument()
    expect(band().queryByLabelText('OpenRouter key')).toBeNull()
    fireEvent.click(band().getByRole('button', { name: 'Edit the OpenRouter key' }))
    expect(keyField()).toHaveValue('')
  })

  it('a key removed elsewhere while its field is open ends the edit: a key saved later shows as Key set', async () => {
    const { bridge } = renderProviders({ openrouter: SPEND })
    fireEvent.click(await band().findByRole('button', { name: 'Edit the OpenRouter key' }))
    await act(() => bridge.openrouter.removeKey())
    expect(await band().findByText('No key')).toBeInTheDocument()
    expect(band().queryByRole('button', { name: 'Cancel' })).toBeNull()
    await act(() => bridge.openrouter.saveKey('sk-or-v1-fedcba9876543210'))
    expect(await band().findByText('Key set')).toBeInTheDocument()
    expect(band().queryByLabelText('OpenRouter key')).toBeNull()
  })

  it('Edit then a refused key keeps the field open; a good one closes it', async () => {
    renderProviders({ openrouter: SPEND })
    fireEvent.click(await band().findByRole('button', { name: 'Edit the OpenRouter key' }))
    fireEvent.change(keyField(), { target: { value: 'not-a-key' } })
    fireEvent.submit(keyField().closest('form')!)
    await band().findByRole('alert')
    expect(band().queryByText('Key set')).toBeNull()
    fireEvent.change(keyField(), { target: { value: 'sk-or-v1-fedcba9876543210' } })
    fireEvent.submit(keyField().closest('form')!)
    expect(await band().findByText('Key set')).toBeInTheDocument()
    expect(band().queryByLabelText('OpenRouter key')).toBeNull()
  })

  it('Remove drops the saved key', async () => {
    const { bridge } = renderProviders({ openrouter: SPEND })
    fireEvent.click(await band().findByRole('button', { name: 'Remove the saved OpenRouter key' }))
    expect(await band().findByText('No key')).toBeInTheDocument()
    expect(band().queryByText('Key set')).toBeNull()
    expect(keyField()).toBeInTheDocument()
    expect((await bridge.openrouter.status()).source).toBeNull()
    expect(band().queryByText('Today')).toBeNull()
  })

  it("Show off stores openrouter.shown off and leaves only the band's row; on again shows it all", async () => {
    const { bridge } = renderProviders({ openrouter: SPEND })
    const show = await band().findByRole('checkbox', { name: 'Show OpenRouter' })
    await waitFor(() => expect(show).toHaveAttribute('aria-checked', 'true'))
    fireEvent.click(show)
    await waitFor(async () => expect(await bridge.settings.get(OPENROUTER_SHOWN_KEY)).toBe('off'))
    await waitFor(() => expect(band().getByRole('checkbox', { name: 'Show OpenRouter' })).toHaveAttribute('aria-checked', 'false'))
    expect(band().queryByLabelText('OpenRouter key')).toBeNull()
    expect(band().queryByText('Today')).toBeNull()
    expect(band().queryByRole('group', { name: 'OpenRouter models' })).toBeNull()
    expect(band().getByText('Key saved in Keychain')).toBeInTheDocument()
    fireEvent.click(band().getByRole('checkbox', { name: 'Show OpenRouter' }))
    await waitFor(async () => expect(await bridge.settings.get(OPENROUTER_SHOWN_KEY)).toBe('on'))
    expect(await band().findByText('Today')).toBeInTheDocument()
  })

  it('unchecking Auto writes the shared models.shown checklist', async () => {
    const { bridge } = renderProviders({ openrouter: SPEND })
    const auto = await band().findByRole('checkbox', { name: 'Auto' })
    fireEvent.click(auto)
    await waitFor(async () => expect(JSON.parse((await bridge.settings.get(MODELS_SHOWN_KEY)) ?? '{}')).toEqual({ 'openrouter/auto': false }))
  })

  it("without Codex it says OpenRouter's models need it and offers none; the key can still be saved", async () => {
    renderProviders({ agents: { claude: 'installed', codex: 'missing', gemini: 'installed', copilot: 'missing' }, openrouter: SPEND })
    expect(await band().findByText(OPENROUTER_NEEDS_CODEX)).toBeInTheDocument()
    expect(band().queryByRole('group', { name: 'OpenRouter models' })).toBeNull()
    fireEvent.click(band().getByRole('button', { name: 'Edit the OpenRouter key' }))
    expect(keyField()).toBeInTheDocument()
  })

  it("the ChatGPT band's checklist lists ChatGPT's own models, never OpenRouter's", async () => {
    renderWith({}, <ModelsSettings provider="codex" />)
    const models = screen.getByRole('group', { name: 'ChatGPT models' })
    const labels = within(models).getAllByRole('checkbox').map((c) => c.textContent)
    expect(labels).toContain('GPT-6.2 Sol')
    expect(labels.some((l) => l?.includes('OpenRouter') || l === 'Auto' || l === 'Auto Code')).toBe(false)
  })
})

describe('the model picker and OpenRouter', () => {
  const names = () => screen.getAllByRole('option').map((o) => o.textContent ?? '')
  function openPicker(setup: Setup, choice: AgentChoice = choiceForModel('gpt-6.2-sol'), onChange = vi.fn()) {
    const made = renderWith(setup, <ModelPicker choice={choice} onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    const more = screen.getByRole('option', { name: 'More' })
    if (more.getAttribute('aria-expanded') !== 'true') fireEvent.click(more)
    return { ...made, onChange }
  }

  it('offered: Auto Code and Auto end More, each with OpenRouter\'s mark; picking one is a Codex session with no effort', async () => {
    const { onChange } = openPicker({ openrouter: SPEND })
    // The last model rows, before the Fast row the picked model's speed adds.
    await waitFor(() => expect(names().filter((n) => !n.startsWith('Fast')).slice(-2)).toEqual(['OpenRouter Auto Code', 'OpenRouter Auto']))
    const row = screen.getByRole('option', { name: 'OpenRouter Auto Code' })
    expect(row.querySelector('path')!.getAttribute('d')).toBe(PATHS.openrouter)
    fireEvent.click(row)
    expect(onChange).toHaveBeenCalledWith({ provider: 'codex', model: 'openrouter/auto-code', effort: null, fast: false })
  })

  it('no key: no OpenRouter rows', async () => {
    openPicker({})
    await waitFor(() => expect(names()).toContain('More'))
    expect(names().some((n) => n.includes('OpenRouter'))).toBe(false)
  })

  it('hidden: no OpenRouter rows, even with a key', async () => {
    openPicker({ openrouter: SPEND, settings: { [OPENROUTER_SHOWN_KEY]: 'off' } })
    await waitFor(() => expect(names()).toContain('More'))
    expect(names().some((n) => n.includes('OpenRouter'))).toBe(false)
  })

  it('a model unchecked in the band is left out', async () => {
    openPicker({ openrouter: SPEND, settings: { [MODELS_SHOWN_KEY]: '{"openrouter/auto":false}' } })
    await waitFor(() => expect(names()).toContain('OpenRouter Auto Code'))
    expect(names()).not.toContain('OpenRouter Auto')
  })

  it('without Codex its rows are dimmed Not installed and cannot be picked', async () => {
    const { onChange } = openPicker({ agents: { claude: 'installed', codex: 'missing', gemini: 'installed', copilot: 'missing' }, openrouter: SPEND }, choiceForModel('claude-opus-5-5'))
    const row = await screen.findByRole('option', { name: /OpenRouter Auto Code/ })
    expect(row).toHaveAttribute('aria-disabled', 'true')
    expect(row).toHaveTextContent('Not installed')
    fireEvent.click(row)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('a routed pick stays listed when OpenRouter is no longer offered, dimmed with why', async () => {
    openPicker({}, choiceForModel('openrouter/auto-code'))
    const row = await screen.findByRole('option', { name: /OpenRouter Auto Code/ })
    expect(row).toHaveAttribute('aria-selected', 'true')
    expect(row).toHaveAttribute('aria-disabled', 'true')
    expect(row).toHaveAttribute('aria-description', 'Add an OpenRouter key in Settings > Providers')
    expect(names()).not.toContain('OpenRouter Auto')
  })

  it('Settings > Providers: an OpenRouter model can be the default, stored as a Codex default with no effort, and no Effort picker shows', async () => {
    const { bridge } = renderWith({ openrouter: SPEND, settings: { [AGENT_PREFERRED_KEY]: 'claude' } }, <DefaultModelPicker />)
    fireEvent.click(await screen.findByRole('button', { name: /^Model: / }))
    const more = screen.getByRole('option', { name: 'More' })
    if (more.getAttribute('aria-expanded') !== 'true') fireEvent.click(more)
    fireEvent.click(await screen.findByRole('option', { name: 'OpenRouter Auto Code' }))
    await waitFor(async () => expect(JSON.parse((await bridge.settings.get(AGENT_DEFAULT_KEY)) ?? 'null')).toEqual({ model: 'openrouter/auto-code', effort: null, fast: false }))
    expect(await bridge.settings.get(AGENT_PREFERRED_KEY)).toBe('codex')
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: OpenRouter Auto Code'))
    expect(screen.queryByRole('button', { name: /^Effort: / })).toBeNull()
  })

  it('a routed model takes no effort: no Effort picker beside it', () => {
    const { container } = render(<EffortPicker model="openrouter/auto-code" provider="codex" effort={null} onPick={() => {}} />)
    expect(container).toBeEmptyDOMElement()
    expect(choiceForModel('openrouter/auto', false, { effort: 'high' }).effort).toBeNull()
  })
})

describe('a running session stays on its route', () => {
  const run = (model: string): Run => ({
    id: 'r1', provider: 'codex', model, effort: null, fast: false, permissionProfile: 'auto', folder: '/tmp', extraFolders: [], extraFoldersSet: false,
    nativeRef: 'thread-1', origin: 'orbit', status: 'idle', error: null, startedAt: '2026-12-10T10:00:00.000Z', lastEventAt: null, endedAt: null,
    hasOutput: false, outputSeenAt: null, title: 'x', generatedTitle: null, sessionTitle: null, sessionSync: null, waitsOnYou: false, outside: null,
  })
  const changes = { setFast: vi.fn(), setEffort: vi.fn(), setModel: vi.fn() }

  it("a routed run switches only between OpenRouter's models; a ChatGPT run never to one", () => {
    expect(runAgent(run('openrouter/auto-code'), changes)!.models).toEqual(['openrouter/auto-code', 'openrouter/auto'])
    expect(runAgent(run('openrouter/auto-code'), changes, { 'openrouter/auto': false })!.models).toEqual(['openrouter/auto-code'])
    const codex = runAgent(run('gpt-6.2-sol'), changes)!.models
    expect(codex).toContain('gpt-6.2-sol')
    expect(codex.some((m) => m.startsWith('openrouter/'))).toBe(false)
  })
})

describe("a routed session's mark and cost", () => {
  it("a thread's mark: a routed model takes its route's (OpenRouter's), anything else its provider's", () => {
    expect(modelRoute('openrouter/auto-code', 'codex') ?? 'codex').toBe('openrouter')
    expect(modelRoute('gpt-6.2-sol', 'codex') ?? 'codex').toBe('codex')
    expect(modelRoute(undefined, 'claude') ?? 'claude').toBe('claude')
  })

  it('HostBadge draws OpenRouter\'s mark and names it for screen readers', () => {
    const { container } = render(<HostBadge provider="openrouter" />)
    expect(container.querySelector('path')!.getAttribute('d')).toBe(PATHS.openrouter)
    expect(screen.getByText('OpenRouter')).toBeInTheDocument()
  })

  it("a card on OpenRouter's route carries its mark, says Hosted by OpenRouter, and its cost line says Billed by OpenRouter", () => {
    const row = outsideRow({ id: 'r1', kind: 'run', provider: 'codex', route: 'openrouter', title: 'Tidy the script', opensIn: 'codex', cost: BILLED })
    const { container } = render(
      <ul>
        <SessionCard row={row} column="recent" background={0} unseen={false} done={false} now={Date.now()} onView={() => {}} onOpen={async () => {}} onSetDone={async () => {}} />
      </ul>,
    )
    const host = container.querySelector<HTMLElement>('[data-host]')!
    expect(host).toHaveAttribute('data-host', 'openrouter')
    expect(host.querySelector('path')!.getAttribute('d')).toBe(PATHS.openrouter)
    expect(tooltipOf(host)).toBe('Hosted by OpenRouterBilled by OpenRouter')
  })

  it('the composer cost chip says Billed by OpenRouter, on its face and on hover', () => {
    render(<CostChip own={BILLED} />)
    const chip = screen.getByRole('group', { name: /^Session cost/ })
    expect(chip).toHaveTextContent(/^Billed by OpenRouter$/)
    expect(chip).toHaveAccessibleName('Session cost: Billed by OpenRouter')
  })

  it('a mixed session shows its priced dollars on the chip, and both the price and Billed by OpenRouter on hover', () => {
    const { rerender } = render(<CostChip own={{ usd: 4.12, unpriced: [], partial: false, billedBy: ['OpenRouter'] }} />)
    const chip = () => screen.getByRole('group', { name: /^Session cost/ })
    expect(chip()).toHaveTextContent(/^\$4\.12$/)
    expect(chip()).toHaveAccessibleName('Session cost: $4.12 at API prices. Billed by OpenRouter')
    expect(tooltipOf(chip())).toBe('$4.12 at API pricesBilled by OpenRouter')
    // A routed side session under a priced one: its host is named, its dollars are not in the total.
    rerender(<CostChip own={{ usd: 3, unpriced: [], partial: false }} sides={[BILLED]} />)
    expect(chip()).toHaveTextContent(/^\$3\.00$/)
    expect(chip()).toHaveAccessibleName('Session cost: $3.00 at API prices. Billed by OpenRouter')
    // Nothing priced and an unpriced model beside the routed work: n/a on its face, both lines on hover.
    rerender(<CostChip own={{ usd: 0, unpriced: ['gpt-5.5-codex-mini'], partial: false, billedBy: ['OpenRouter'] }} />)
    expect(chip()).toHaveTextContent(/^Cost n\/a$/)
    expect(tooltipOf(chip())).toBe('Cost not known for gpt-5.5-codex-miniBilled by OpenRouter')
  })
})

describe('a new session on a routed model while OpenRouter is not offered', () => {
  const ROUTED = choiceForModel('openrouter/auto-code')
  const CODEX_DEFAULT: AgentChoice = { provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', fast: false }

  /** useShownChoice on Auto Code, beside OpenRouter's state and detection, under every provider it reads. */
  function shown(bridge: ReturnType<typeof createFixtureBridge>) {
    return renderHook(() => ({ choice: useShownChoice(ROUTED), openRouter: useOpenRouter(), detected: useAgents().detected }), {
      wrapper: ({ children }) => (
        <AgentsProvider bridge={bridge}>
          <OpenRouterProvider bridge={bridge}>
            <ModelsProvider bridge={bridge}>{children}</ModelsProvider>
          </OpenRouterProvider>
        </AgentsProvider>
      ),
    })
  }

  it('keeps the routed model while OpenRouter\'s status is not read yet', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), settings: {} })
    const read = vi.fn(() => new Promise<OpenRouterStatus>(() => {}))
    bridge.openrouter.status = read
    const { result } = shown(bridge)
    await waitFor(() => expect(result.current.detected).not.toBeNull())
    expect(read).toHaveBeenCalled()
    expect(result.current.openRouter.status).toBeNull()
    expect(result.current.choice).toEqual(ROUTED)
  })

  it("no key: gives way to Codex's available default once the status is read", async () => {
    const { result } = shown(createFixtureBridge({ agents: everyAgent('installed'), settings: {} }))
    await waitFor(() => expect(result.current.openRouter.status).toEqual(NO_OPENROUTER))
    expect(result.current.choice).toEqual(CODEX_DEFAULT)
  })

  it("hidden: gives way to Codex's available default, even with a key", async () => {
    const { result } = shown(createFixtureBridge({ agents: everyAgent('installed'), settings: { [OPENROUTER_SHOWN_KEY]: 'off' }, openrouter: SPEND }))
    await waitFor(() => expect(result.current.openRouter.hidden).toBe(true))
    await waitFor(() => expect(result.current.openRouter.status).not.toBeNull())
    expect(result.current.choice).toEqual(CODEX_DEFAULT)
  })

  it('offered: keeps the routed model, and gives way once the key is removed', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), settings: {}, openrouter: SPEND })
    const { result } = shown(bridge)
    await waitFor(() => expect(result.current.openRouter.offered).toBe(true))
    expect(result.current.choice).toEqual(ROUTED)
    await act(() => bridge.openrouter.removeKey())
    await waitFor(() => expect(result.current.choice).toEqual(CODEX_DEFAULT))
  })
})

describe('OpenRouterProvider', () => {
  it("reads the status again on main's openrouter change, and not on another", async () => {
    let current: OpenRouterStatus = NO_OPENROUTER
    const status = vi.fn(async () => current)
    const listeners = new Set<(e: ChangeEvent) => void>()
    const bridge = {
      openrouter: { status, refresh: status, saveKey: vi.fn(), removeKey: vi.fn() },
      settings: { get: vi.fn(async () => null), set: vi.fn(async () => {}) },
      onChange: (cb: (e: ChangeEvent) => void) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      },
    } as unknown as Pick<OrbitBridge, 'openrouter' | 'settings' | 'onChange'>
    const emit = (e: ChangeEvent) => act(() => listeners.forEach((cb) => cb(e)))
    const { result } = renderHook(() => useOpenRouter(), { wrapper: ({ children }) => <OpenRouterProvider bridge={bridge}>{children}</OpenRouterProvider> })
    await waitFor(() => expect(result.current.status).toEqual(NO_OPENROUTER))
    expect(result.current.offered).toBe(false)
    expect(status).toHaveBeenCalledTimes(1)
    // Main saved a key: the next read finds it, but only the openrouter change reads it.
    current = SPEND
    emit({ kind: 'usage' })
    expect(status).toHaveBeenCalledTimes(1)
    expect(result.current.status).toEqual(NO_OPENROUTER)
    emit({ kind: 'openrouter' })
    await waitFor(() => expect(result.current.status).toEqual(SPEND))
    expect(status).toHaveBeenCalledTimes(2)
    expect(result.current.offered).toBe(true)
  })
})

describe('the fixture preview', () => {
  it('?openrouter=key seeds a saved key with spend and an Auto Code session billed by OpenRouter; ?openrouter=shell the shell key', async () => {
    const seed = withOpenRouterPreview(sampleSeed(), 'key')
    expect(seed.openrouter).toEqual(SPEND)
    expect(seed.runs!.find((r) => r.id === OPENROUTER_PREVIEW_RUN)).toMatchObject({ provider: 'codex', model: 'openrouter/auto-code' })
    const rows = await createFixtureBridge(seed).sessions.list()
    expect(rows.find((r) => r.id === OPENROUTER_PREVIEW_RUN)?.cost).toEqual(BILLED)
    expect(withOpenRouterPreview(sampleSeed(), 'shell').openrouter).toEqual({ source: 'shell', usage: null, error: null })
    const plain = sampleSeed()
    expect(withOpenRouterPreview(plain, null)).toBe(plain)
  })
})
