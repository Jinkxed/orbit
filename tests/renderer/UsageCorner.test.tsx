import { act, fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { AgentsProvider, useAgents } from '../../src/renderer/state/useAgents'
import { setTerminalHeight } from '../../src/renderer/usage/terminalHeight'
import { UsageCorner } from '../../src/renderer/usage/UsageCorner'
import { UsageProvider } from '../../src/renderer/usage/useUsage'
import { everyAgent, HIDDEN_KEY } from '../../src/shared/agents'
import { defaultSchedule, SCHEDULE_KEY } from '../../src/shared/schedule'
import type { ProviderUsage, UsageSnapshot } from '../../src/shared/usage'
import { pollUntil, tooltipOf } from './tooltip'

const NOW = Date.now()
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()

/** A provider whose only window is its headline. */
function ok(provider: ProviderUsage['provider'], kind: 'weekly' | 'monthly' | 'session', percentUsed: number, label = 'Weekly'): ProviderUsage {
  const window = { label, kind, percentUsed, resetsAt: null }
  return { provider, state: 'ok', headline: window, windows: [window], checkedAt: ago(2) }
}

const THREE: UsageSnapshot = {
  gemini: ok('gemini', 'weekly', 40, 'Gemini Models weekly'),
  claude: ok('claude', 'monthly', 25, 'Monthly credits'),
  codex: ok('codex', 'weekly', 78),
}

/** Renders its children once detection has answered, as the shell does. */
function Detected({ children }: { children: ReactNode }) {
  return useAgents().detected ? <>{children}</> : null
}

function renderCorner(usage: UsageSnapshot, settings: Record<string, string> = {}) {
  const bridge = createFixtureBridge({ settings, agents: everyAgent('installed'), usage })
  render(
    <AgentsProvider bridge={bridge}>
      <UsageProvider bridge={bridge}>
        <Detected>
          <UsageCorner />
        </Detected>
      </UsageProvider>
    </AgentsProvider>,
  )
  return bridge
}

const corner = () => screen.getByRole('group', { name: 'Usage' })
const items = () => within(corner()).getAllByRole('group')
/** The foreground token an item's figure is tinted with. */
const tint = (item: HTMLElement) => (item.querySelector('[aria-hidden]:not(svg)') as HTMLElement).style.getPropertyValue('--text-color')

describe('UsageCorner', () => {
  it('warns for Copilot and omits unavailable balances without implying unlimited use', async () => {
    const reading = ok('copilot', 'monthly', 91.5, 'Plan')
    reading.windows[0]!.showRemaining = true
    const bridge = renderCorner({ ...THREE, copilot: reading })
    await pollUntil(() => expect(items()).toHaveLength(4))
    const item = within(corner()).getByRole('group', { name: 'Copilot: 92% of Plan used' })
    expect(tint(item)).toBe('var(--fg-system-destructive)')
    expect(tooltipOf(item)).toContain('Plan · 92% used · 8% left')
    act(() => bridge.setUsage({ ...THREE, copilot: { ...reading, state: 'unavailable', headline: null, windows: [] } }))
    await pollUntil(() => expect(items()).toHaveLength(3))
    expect(corner()).not.toHaveTextContent('∞')
  })

  it('applies a terminal already open and later resizes only to the floating figures', async () => {
    setTerminalHeight(222)
    try {
      renderCorner(THREE)
      await pollUntil(() => expect(items()).toHaveLength(3))
      const height = (el: HTMLElement) => el.style.getPropertyValue('--terminal-panel-height')
      expect(height(corner())).toBe('222px')
      setTerminalHeight(333)
      expect(height(corner())).toBe('333px')
      expect(height(document.body)).toBe('')
      setTerminalHeight(null)
      expect(height(corner())).toBe('')
    } finally {
      setTerminalHeight(null)
    }
  })

  it('sizes the composer band to the floating rows and clears it when usage takes its own space', async () => {
    const resize = new Map<Element, () => void>()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private notify: () => void) {}
      observe(target: Element) { resize.set(target, this.notify) }
      disconnect() { resize.clear() }
    })
    try {
      const bridge = renderCorner(THREE)
      await pollUntil(() => expect(items()).toHaveLength(3))
      const row = corner()
      const frame = row.parentElement!
      const area = frame.parentElement!
      const band = () => area.style.getPropertyValue('--usage-height')
      const setHeight = (element: Element, value: number) => {
        Object.defineProperty(element, 'offsetHeight', { configurable: true, value })
        resize.get(element)!()
      }
      setHeight(row, 48)
      expect(band()).toBe('48px')
      setHeight(row, 76)
      expect(band()).toBe('76px')
      setHeight(frame, 76)
      expect(band()).toBe('0px')
      act(() => bridge.setUsage({}))
      await pollUntil(() => expect(band()).toBe(''))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shows every provider in PROVIDERS order, its mark and its headline percent rounded', async () => {
    renderCorner(THREE)
    await pollUntil(() => expect(items()).toHaveLength(3))
    expect(items().map((i) => i.getAttribute('aria-label'))).toEqual([
      'Claude: 25% of monthly credits used',
      'ChatGPT: 78% of weekly limit used',
      'Gemini: 40% of weekly limit used',
    ])
    expect(items().map((i) => i.textContent)).toEqual(['25%', '78%', '40%'])
    expect(items().every((i) => i.querySelector('svg'))).toBe(true)
  })

  it('tints the percent by severity: normal, warning from 75%, critical from 90%', async () => {
    renderCorner({ claude: ok('claude', 'session', 40), codex: ok('codex', 'weekly', 78), gemini: ok('gemini', 'weekly', 93) })
    await pollUntil(() => expect(items()).toHaveLength(3))
    expect(items().map(tint)).toEqual(['var(--fg-secondary)', 'var(--fg-system-warning)', 'var(--fg-system-destructive)'])
    expect(items()[0]).toHaveAccessibleName('Claude: 40% of session limit used')
  })

  it('leaves out a hidden provider, which main leaves out of its snapshot, and brings it back when shown', async () => {
    const bridge = renderCorner(THREE, { [HIDDEN_KEY]: '["codex"]' })
    await pollUntil(() => expect(items()).toHaveLength(2))
    expect(items().map((i) => i.getAttribute('aria-label'))).toEqual(['Claude: 25% of monthly credits used', 'Gemini: 40% of weekly limit used'])
    await act(() => bridge.settings.set(HIDDEN_KEY, '[]'))
    await pollUntil(() => expect(items()).toHaveLength(3))
  })

  it('reads usage once per broadcast, however many read it', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), usage: THREE })
    const get = vi.spyOn(bridge.usage, 'get')
    render(
      <UsageProvider bridge={bridge}>
        <UsageCorner />
        <UsageCorner />
      </UsageProvider>,
    )
    await pollUntil(() => expect(screen.getAllByRole('group', { name: 'Usage' })).toHaveLength(2))
    expect(get).toHaveBeenCalledTimes(1)
    act(() => bridge.setUsage({ claude: THREE.claude! }))
    await pollUntil(() => expect(screen.getAllByRole('group', { name: 'Usage' }).map((c) => within(c).getAllByRole('group').length)).toEqual([1, 1]))
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('shows nothing outside a UsageProvider', () => {
    render(<UsageCorner />)
    expect(screen.queryByRole('group', { name: 'Usage' })).toBeNull()
  })

  it('a provider with no usage read yet has no item, and none at all shows nothing', async () => {
    const bridge = renderCorner({})
    await act(async () => {})
    expect(screen.queryByRole('group', { name: 'Usage' })).toBeNull()
    act(() => bridge.setUsage({ gemini: THREE.gemini! }))
    await pollUntil(() => expect(items()).toHaveLength(1))
  })

  it('an error shows the mark with "!" and the reason in the tooltip; no limits (pay as you go) shows "\u221E"', async () => {
    renderCorner({
      claude: { provider: 'claude', state: 'unavailable', reason: 'Claude reports no plan limits for this sign-in.', headline: null, windows: [], checkedAt: ago(1) },
      codex: { provider: 'codex', state: 'error', reason: 'ChatGPT did not answer in time.', headline: null, windows: [], checkedAt: ago(1) },
    })
    await pollUntil(() => expect(items()).toHaveLength(2))
    const [claude, codex] = items()
    expect(claude).toHaveTextContent('\u221E')
    expect(claude).toHaveAccessibleName('Claude: no usage limits')
    expect(codex).toHaveTextContent('!')
    expect(tint(claude!)).toBe('var(--fg-tertiary)')
    expect(codex).toHaveAccessibleName('ChatGPT: usage could not be read')
    expect(codex!.querySelector('svg')).not.toBeNull()
    expect(tooltipOf(codex!)).toContain('ChatGPT did not answer in time.')
    expect(tooltipOf(claude!)).toContain('Claude reports no plan limits for this sign-in.')
  })

  it('the tooltip lists every window with its reset, and when it was checked', async () => {
    // Three days on at 4:00 PM, named by its weekday.
    const reset = new Date(NOW)
    reset.setDate(reset.getDate() + 3)
    reset.setHours(16, 0, 0, 0)
    const resetsAt = reset.toISOString()
    const weekday = reset.toLocaleDateString('en-US', { weekday: 'short' })
    renderCorner({
      codex: {
        provider: 'codex',
        state: 'ok',
        headline: { label: 'Weekly', kind: 'weekly', percentUsed: 64.2, resetsAt },
        windows: [
          { label: 'Session', kind: 'session', percentUsed: 18, resetsAt: null },
          { label: 'Weekly', kind: 'weekly', percentUsed: 64.2, resetsAt },
        ],
        checkedAt: ago(2),
      },
    })
    await pollUntil(() => expect(items()).toHaveLength(1))
    const tip = tooltipOf(items()[0]!)!
    expect(tip).toContain('Session · 18% used')
    expect(tip).toContain(`Weekly · 64% used · resets ${weekday} 4:00 PM`)
    expect(tip).toContain('Checked 2m ago')
  })

  it('keeps the figure of the last good check when a later one failed, and says why in the tooltip under the windows', async () => {
    renderCorner({ codex: { ...ok('codex', 'weekly', 64), error: 'ChatGPT did not answer within 30 seconds.' } })
    await pollUntil(() => expect(items()).toHaveLength(1))
    const [codex] = items()
    expect(codex).toHaveTextContent('64%')
    expect(codex).toHaveAccessibleName('ChatGPT: 64% of weekly limit used')
    const tip = tooltipOf(codex!)!
    expect(tip).toContain('Weekly · 64% used')
    expect(tip).toContain('Last check failed: ChatGPT did not answer within 30 seconds.')
    expect(tip.indexOf('Last check failed')).toBeGreaterThan(tip.indexOf('Weekly · 64% used'))
    expect(tip).toContain('Checked 2m ago')
  })

  it('follows a usage change', async () => {
    const bridge = renderCorner(THREE)
    await pollUntil(() => expect(items()).toHaveLength(3))
    act(() => bridge.setUsage({ ...THREE, codex: ok('codex', 'weekly', 91) }))
    await pollUntil(() => expect(items()[1]).toHaveAccessibleName('ChatGPT: 91% of weekly limit used'))
    expect(tint(items()[1]!)).toBe('var(--fg-system-destructive)')
  })
})

describe('UsageCorner in the shell', () => {
  it('opens Work schedule directly from the unset icon and accepts the suggested week', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: { 'agent.preferred': 'claude' } })
    render(<App bridge={bridge} />)
    const button = await screen.findByRole('button', { name: /Set your work schedule/ })
    expect(corner()).toContainElement(button)
    fireEvent.click(button)
    expect(await screen.findByRole('heading', { name: 'Work schedule' })).toHaveFocus()
    expect(await bridge.settings.get(SCHEDULE_KEY)).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: 'Use this schedule' }))
    await screen.findByText(/Last week · .*40h scheduled/)
    expect(JSON.parse((await bridge.settings.get(SCHEDULE_KEY))!)).toEqual(defaultSchedule())
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(within(corner()).getByRole('group', { name: /Last week · .*40h scheduled/ })).toBeInTheDocument()
  })

  it('leads with the hours ratio before Claude and keeps it when Claude is hidden', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), usage: THREE, settings: { 'agent.preferred': 'codex', [SCHEDULE_KEY]: JSON.stringify(defaultSchedule()) } })
    render(<App bridge={bridge} />)
    await pollUntil(() => expect(items()).toHaveLength(4))
    expect(items()[0]).toHaveAccessibleName(/^This week .*Last week/)
    expect(items()[1]).toHaveAccessibleName(/^Claude:/)
    await act(() => bridge.settings.set(HIDDEN_KEY, '["claude"]'))
    await pollUntil(() => expect(items()).toHaveLength(3))
    expect(items()[0]).toHaveAccessibleName(/^This week .*Last week/)
    expect(items()[1]).toHaveAccessibleName(/^ChatGPT:/)
  })

  it('sits in the content area after the view, and is gone while Settings covers it', async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: { 'agent.preferred': 'claude' } })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    const main = screen.getByRole('main')
    await pollUntil(() => expect(within(main).getByRole('group', { name: 'Usage' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(within(main).queryByRole('group', { name: 'Usage' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(within(main).getByRole('group', { name: 'Usage' })).toBeInTheDocument()
  })

  it('floats in the corner beside a composer, and takes its own row under a page that has none, after the view', async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: { 'agent.preferred': 'claude' } })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    const main = screen.getByRole('main')
    const frame = async () => (await within(main).findByRole('group', { name: 'Usage' })).parentElement!
    expect((await frame()).className).toMatch(/frame/)
    // Tasks keeps a prompt box like Home's: the figures float beside it.
    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    await screen.findByRole('heading', { name: 'Tasks' })
    await pollUntil(async () => expect((await frame()).className).toMatch(/frame/))
    fireEvent.click(screen.getByRole('tab', { name: /^Agents/ }))
    await screen.findByRole('heading', { name: 'Agents' })
    await pollUntil(async () => expect((await frame()).className).toMatch(/frame/))
    fireEvent.click(screen.getByRole('tab', { name: 'Sites' }))
    await pollUntil(async () => expect((await frame()).className).toMatch(/footer/))
    // The row comes after the view's scroller, so the view ends above it rather than under it.
    expect((await frame()).previousElementSibling).toBe(main.firstElementChild)
    fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
    await pollUntil(async () => expect((await frame()).className).toMatch(/frame/))
  })
})
