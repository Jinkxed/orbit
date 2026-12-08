import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/goals.fixture'
import { DOT_QUESTION } from '../../src/renderer/setup/SetupPage'
import { type DetectedAgents, everyAgent } from '../../src/shared/agents'
import { DOT_ENABLED_KEY } from '../../src/shared/dot'
import { holdDetection } from './renderWithAgents'
import { openSettingsSection } from './settingsPage'

const TWO: DetectedAgents = { claude: 'installed', codex: 'installed', gemini: 'missing' }
const NONE: DetectedAgents = everyAgent('missing')

/** The sample app with these agents found and these settings (no preferred agent unless given). */
function bridgeWith(agents: DetectedAgents, settings: Record<string, string> = {}) {
  const bridge = createFixtureBridge({ ...sampleSeed(), settings, agents })
  bridge.openExternal = vi.fn(async () => {})
  return bridge
}

const welcome = () => screen.findByRole('heading', { name: 'Welcome to Orbit' })
const board = () => screen.findByRole('region', { name: 'Needs you' })

/** bridgeWith, its detection held until `release()`: with a preferred agent stored, the board opens before it answers. */
function gatedBridge(agents: DetectedAgents, settings: Record<string, string> = {}) {
  const bridge = bridgeWith(agents, settings)
  return { bridge, release: holdDetection(bridge) }
}

describe('First-run setup', () => {
  it('two installed and no preferred agent: asks, with the installed ones as radios and the missing one dimmed with Install', async () => {
    const bridge = bridgeWith(TWO)
    render(<App bridge={bridge} />)
    await welcome()
    const group = screen.getByRole('radiogroup', { name: 'Default agent' })
    expect(within(group).getAllByRole('radio').map((r) => r.getAttribute('aria-label'))).toEqual(['Claude', 'ChatGPT'])
    // The first installed one is picked to begin.
    expect(within(group).getByRole('radio', { name: 'Claude' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByRole('radio', { name: 'Gemini' })).not.toBeInTheDocument()
    expect(screen.getByText('Gemini')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Install Claude' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Install Gemini' }))
    expect(bridge.openExternal).toHaveBeenCalledWith('https://antigravity.google/download')
    // The board is not shown under it.
    expect(screen.queryByRole('region', { name: 'Needs you' })).not.toBeInTheDocument()
  })

  it('Continue writes the picked agent and opens the board', async () => {
    const bridge = bridgeWith(TWO)
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('radio', { name: 'ChatGPT' }))
    expect(screen.getByRole('radio', { name: 'ChatGPT' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('radio', { name: 'No' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await board()
    expect(await bridge.settings.get('agent.preferred')).toBe('codex')
    expect(screen.queryByRole('heading', { name: 'Welcome to Orbit' })).not.toBeInTheDocument()
    // The board composer, mounted under setup, starts a new session on the agent just chosen.
    expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: GPT-6.2 Sol')
  })

  it('picking ChatGPT asks whether there is a ChatGPT dot: Continue waits for the answer, and Yes stores the dot on', async () => {
    const bridge = bridgeWith(TWO)
    render(<App bridge={bridge} />)
    await welcome()
    // Not asked with Claude picked.
    expect(screen.queryByRole('radiogroup', { name: DOT_QUESTION })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()
    fireEvent.click(screen.getByRole('radio', { name: 'ChatGPT' }))
    const question = screen.getByRole('radiogroup', { name: DOT_QUESTION })
    expect(screen.getByText(DOT_QUESTION)).toBeInTheDocument()
    expect(within(question).getAllByRole('radio').map((r) => [r.getAttribute('aria-label'), r.getAttribute('aria-checked')])).toEqual([
      ['Yes', 'false'],
      ['No', 'false'],
    ])
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
    fireEvent.click(within(question).getByRole('radio', { name: 'Yes' }))
    expect(within(question).getByRole('radio', { name: 'Yes' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await board()
    expect(await bridge.settings.get(DOT_ENABLED_KEY)).toBe('on')
    expect(await bridge.settings.get('agent.preferred')).toBe('codex')
  })

  it('No stores the dot off', async () => {
    const bridge = bridgeWith(TWO)
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('radio', { name: 'ChatGPT' }))
    fireEvent.click(screen.getByRole('radio', { name: 'No' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await board()
    expect(await bridge.settings.get(DOT_ENABLED_KEY)).toBe('off')
  })

  it('an answer given, then Claude picked: the question goes and Continue stores nothing about the dot', async () => {
    const bridge = bridgeWith(TWO)
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('radio', { name: 'ChatGPT' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Yes' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Claude' }))
    expect(screen.queryByRole('radiogroup', { name: DOT_QUESTION })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await board()
    expect(await bridge.settings.get(DOT_ENABLED_KEY)).toBeNull()
    expect(await bridge.settings.get('agent.preferred')).toBe('claude')
  })

  it("the dot's answer failing to save keeps the page, says why, and stores no preferred agent", async () => {
    const bridge = bridgeWith(TWO)
    const set = bridge.settings.set
    bridge.settings.set = async (key, value) => (key === DOT_ENABLED_KEY ? Promise.reject(new Error('disk full')) : set(key, value))
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('radio', { name: 'ChatGPT' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Yes' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(screen.getByRole('heading', { name: 'Welcome to Orbit' })).toBeInTheDocument()
    expect(await bridge.settings.get('agent.preferred')).toBeNull()
  })

  it('a failed write keeps the page and says why', async () => {
    const bridge = bridgeWith(TWO)
    const set = bridge.settings.set
    bridge.settings.set = async (key, value) => (key === 'agent.preferred' ? Promise.reject(new Error('disk full')) : set(key, value))
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(screen.getByRole('heading', { name: 'Welcome to Orbit' })).toBeInTheDocument()
  })

  it('a stale preferred agent with two installed asks again, naming it', async () => {
    render(<App bridge={bridgeWith(TWO, { 'agent.preferred': 'gemini' })} />)
    await welcome()
    expect(screen.getByText('Gemini, your default agent, is no longer installed.')).toBeInTheDocument()
    expect(screen.getAllByRole('radio')).toHaveLength(2)
  })

  it('an existing install upgrading: Continue lands on the view it had open', async () => {
    render(<App bridge={bridgeWith(TWO, { 'ui.selected': 'vendor' })} />)
    await welcome()
    expect(screen.queryByRole('heading', { name: 'Vendor contract review' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByRole('heading', { name: 'Vendor contract review' })).toBeInTheDocument()
  })

  it('the tab strip takes no input while setup shows', async () => {
    render(<App bridge={bridgeWith(TWO)} />)
    await welcome()
    expect(screen.getByRole('button', { name: 'Settings' }).closest('[inert]')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await board()
    expect(screen.getByRole('button', { name: 'Settings' }).closest('[inert]')).toBeNull()
  })

  it('none installed: three Install links, a line saying Orbit needs one, and Check again re-runs detection', async () => {
    const bridge = bridgeWith(NONE)
    let found: DetectedAgents = NONE
    const detect = vi.fn(async () => ({ detected: found, preferred: null }))
    bridge.agents.detect = detect
    render(<App bridge={bridge} />)
    await welcome()
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /^Install / }).map((b) => b.getAttribute('aria-label'))).toEqual([
      'Install Claude',
      'Install ChatGPT',
      'Install Gemini',
    ])
    fireEvent.click(screen.getByRole('button', { name: 'Install Claude' }))
    expect(bridge.openExternal).toHaveBeenCalledWith('https://claude.com/claude-code')
    fireEvent.click(screen.getByRole('button', { name: 'Install ChatGPT' }))
    expect(bridge.openExternal).toHaveBeenCalledWith('https://openai.com/chatgpt/download')
    expect(screen.getByText(/needs at least one/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(detect).toHaveBeenLastCalledWith(true))
    expect(await screen.findByText('Still none found.')).toBeInTheDocument()

    found = { claude: 'installed', codex: 'missing', gemini: 'missing' }
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await board()
    expect(screen.queryByRole('heading', { name: 'Welcome to Orbit' })).not.toBeInTheDocument()
  })

  it('with a preferred agent stored, the board opens before detection answers; setup covers it if detection then asks', async () => {
    const { bridge, release } = gatedBridge(TWO, { 'agent.preferred': 'gemini' })
    render(<App bridge={bridge} />)
    await board()
    expect(screen.queryByRole('heading', { name: 'Welcome to Orbit' })).not.toBeInTheDocument()
    release()
    await welcome()
    expect(screen.getByText('Gemini, your default agent, is no longer installed.')).toBeInTheDocument()
  })

  it('setup over a board already on screen keeps it mounted: an unsent draft is still there after Continue', async () => {
    const { bridge, release } = gatedBridge(TWO, { 'agent.preferred': 'gemini' })
    render(<App bridge={bridge} />)
    await board()
    const box = await screen.findByRole('combobox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Draft the launch note' } })
    release()
    await welcome()
    // Covered: hidden and out of reach, but the same element, still holding the draft.
    expect(screen.queryByRole('region', { name: 'Needs you' })).not.toBeInTheDocument()
    expect(box).toBeInTheDocument()
    expect(box.closest('[inert]')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await board()
    expect(screen.getByRole('combobox', { name: 'Message' })).toBe(box)
    expect(box).toHaveValue('Draft the launch note')
    expect(box.closest('[inert]')).toBeNull()
  })

  it('choose: Check again finds an agent installed from its Install link, and it becomes a choice', async () => {
    const bridge = bridgeWith(TWO)
    let found: DetectedAgents = TWO
    const detect = vi.fn(async () => ({ detected: found, preferred: null }))
    bridge.agents.detect = detect
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('radio', { name: 'ChatGPT' }))

    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(detect).toHaveBeenLastCalledWith(true))
    expect(await screen.findByText('No other agents found.')).toBeInTheDocument()
    expect(within(screen.getByRole('radiogroup', { name: 'Default agent' })).getAllByRole('radio')).toHaveLength(2)

    found = everyAgent('installed')
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    const gemini = await screen.findByRole('radio', { name: 'Gemini' })
    expect(screen.queryByRole('button', { name: 'Install Gemini' })).not.toBeInTheDocument()
    expect(screen.queryByText('No other agents found.')).not.toBeInTheDocument()
    // The pick made before the check stands; with everything installed there is nothing left to check for.
    expect(screen.getByRole('radio', { name: 'ChatGPT' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument()
    fireEvent.click(gemini)
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await board()
    expect(await bridge.settings.get('agent.preferred')).toBe('gemini')
  })

  it('choose: a Check again that finds another agent as one goes (same count) is not "nothing new"', async () => {
    const bridge = bridgeWith(TWO)
    let found: DetectedAgents = TWO
    bridge.agents.detect = vi.fn(async () => ({ detected: found, preferred: null }))
    render(<App bridge={bridge} />)
    await welcome()
    found = { claude: 'installed', codex: 'missing', gemini: 'installed' }
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await screen.findByRole('radio', { name: 'Gemini' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled())
    expect(screen.queryByRole('radio', { name: 'ChatGPT' })).not.toBeInTheDocument()
    expect(screen.queryByText('No other agents found.')).not.toBeInTheDocument()
  })

  it('a dialog open when setup appears is taken down, so setup keeps the focus and the pointer; it shows again after Continue', async () => {
    const { bridge, release } = gatedBridge(TWO, { 'agent.preferred': 'gemini' })
    render(<App bridge={bridge} />)
    await board()
    fireEvent.contextMenu(screen.getByRole('tab', { name: /Vendor contract review/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit icon and color' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit goal' })
    expect(document.body.style.pointerEvents).toBe('none')
    release()
    await welcome()
    expect(dialog).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Title')).not.toBeInTheDocument()
    // Nothing modal is left over the page: it takes the pointer, and its controls the focus.
    await waitFor(() => expect(document.body.style.pointerEvents).not.toBe('none'))
    const radio = screen.getByRole('radio', { name: 'ChatGPT' })
    radio.focus()
    expect(radio).toHaveFocus()
    // The tab strip's open dialog comes back once setup is done (modal again, so the board under it is hidden).
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByRole('dialog', { name: 'Edit goal' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Welcome to Orbit' })).not.toBeInTheDocument()
  })

  it('every dialog renders through DialogPortal, so none can stay over setup', () => {
    const dir = join(__dirname, '../../src/renderer')
    const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f) && !f.endsWith('DialogPortal.tsx'))
    const sources = files.map((f) => ({ f, src: readFileSync(join(dir, f), 'utf8') }))
    // The scan read the renderer's dialogs, so an empty list below means none bypass DialogPortal.
    expect(sources.some((s) => s.src.includes('<DialogPortal>'))).toBe(true)
    // Only a Radix portal rendered as a tag counts; a comment naming AlertDialog or Dialog.Portal does not.
    expect(sources.filter((s) => /<(Alert)?Dialog\.Portal\b/.test(s.src)).map((s) => s.f)).toEqual([])
  })

  it('Settings open when setup appears is hidden and inert under it, and its Escape stands down until setup is done', async () => {
    const { bridge, release } = gatedBridge(TWO, { 'agent.preferred': 'gemini' })
    render(<App bridge={bridge} />)
    await board()
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    await screen.findByRole('tablist', { name: 'Settings sections' })
    release()
    await welcome()
    // Still mounted, but unseen (no accessible role) and inert.
    const sections = document.querySelector('[role="tablist"][aria-label="Settings sections"]')
    expect(sections).not.toBeNull()
    expect(sections!.closest('[inert]')).not.toBeNull()
    expect(screen.queryByRole('tablist', { name: 'Settings sections' })).not.toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    // Settings is where it was: Escape under setup did not take it away.
    expect(await screen.findByRole('tablist', { name: 'Settings sections' })).toBe(sections)
    expect(sections!.closest('[inert]')).toBeNull()
    expect(screen.getByRole('button', { name: 'Settings' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('choose: a Check again that fails says why and keeps the page', async () => {
    const bridge = bridgeWith(TWO)
    render(<App bridge={bridge} />)
    await welcome()
    bridge.agents.detect = async () => Promise.reject(new Error('shell timed out'))
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not check: shell timed out')
    expect(screen.getAllByRole('radio')).toHaveLength(2)
  })

  it('a fresh install waits for detection before opening anything', async () => {
    const { bridge, release } = gatedBridge(TWO)
    render(<App bridge={bridge} />)
    expect(await screen.findByText('Looking for installed agents')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Needs you' })).not.toBeInTheDocument()
    release()
    await welcome()
  })

  it('exactly one installed: no setup page, and the one found is stored as the preferred agent', async () => {
    const bridge = bridgeWith({ claude: 'missing', codex: 'installed', gemini: 'missing' })
    render(<App bridge={bridge} />)
    await board()
    expect(screen.queryByRole('heading', { name: 'Welcome to Orbit' })).not.toBeInTheDocument()
    expect(await bridge.settings.get('agent.preferred')).toBe('codex')
  })

  it('an agent whose lookup failed never brings up setup: the board opens, and nothing is stored', async () => {
    const bridge = bridgeWith({ claude: 'installed', codex: 'unknown', gemini: 'missing' })
    const set = vi.spyOn(bridge.settings, 'set')
    render(<App bridge={bridge} />)
    await board()
    expect(screen.queryByRole('heading', { name: 'Welcome to Orbit' })).not.toBeInTheDocument()
    // Undecidable while codex is unknown: neither main (the fixture's detect) nor the renderer writes a preferred agent.
    expect(await bridge.settings.get('agent.preferred')).toBeNull()
    expect(set).not.toHaveBeenCalledWith('agent.preferred', expect.anything())
  })

  it('a detection that fails opens the board on the defaults', async () => {
    const bridge = bridgeWith(TWO)
    bridge.agents.detect = async () => Promise.reject(new Error('ipc down'))
    render(<App bridge={bridge} />)
    await board()
    expect(screen.queryByRole('heading', { name: 'Welcome to Orbit' })).not.toBeInTheDocument()
  })
})

describe('Settings > General: Default agent', () => {
  const trigger = async () => within(await openSettingsSection('General')).findByRole('button', { name: /^Default agent:/ })

  it('shows the preferred agent and lists installed agents only', async () => {
    render(<App bridge={bridgeWith({ claude: 'installed', codex: 'missing', gemini: 'installed' }, { 'agent.preferred': 'gemini' })} />)
    await board()
    expect(await trigger()).toHaveAccessibleName('Default agent: Gemini')
    fireEvent.click(await trigger())
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Claude', 'Gemini'])
  })

  it('a pick writes the preferred agent', async () => {
    const bridge = bridgeWith(everyAgent('installed'), { 'agent.preferred': 'claude' })
    render(<App bridge={bridge} />)
    await board()
    fireEvent.click(await trigger())
    fireEvent.click(screen.getByRole('option', { name: 'ChatGPT' }))
    await waitFor(async () => expect(await bridge.settings.get('agent.preferred')).toBe('codex'))
    expect(await trigger()).toHaveAccessibleName('Default agent: ChatGPT')
  })

  it('a failed write shows the agent as it still is, and why', async () => {
    const bridge = bridgeWith(everyAgent('installed'), { 'agent.preferred': 'claude' })
    const set = bridge.settings.set
    bridge.settings.set = async (key, value) => (key === 'agent.preferred' ? Promise.reject(new Error('disk full')) : set(key, value))
    render(<App bridge={bridge} />)
    await board()
    fireEvent.click(await trigger())
    fireEvent.click(screen.getByRole('option', { name: 'Gemini' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(await trigger()).toHaveAccessibleName('Default agent: Claude')
  })
})
