import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { DOT_QUESTION } from '../../src/renderer/setup/SetupPage'
import { activeTheme, applyAppearance } from '../../src/renderer/theme/core'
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
const colorList = () => screen.findByRole('radiogroup', { name: 'Color' })
const colorChosen = async () => within(await colorList()).getByRole('radio', { checked: true }).textContent

/** A first run's Continue: past the agent, then past the color theme it asks for next. */
async function continueFirstRun() {
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  await colorList()
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
}

// The theme core is the page's: each test starts with no color theme applied.
afterEach(() => applyAppearance({}))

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
    // Each row says what detection found: the radios Found, Gemini Not found.
    expect(screen.getAllByText('Found')).toHaveLength(2)
    expect(screen.getByText('Not found')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Install Claude' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Install Gemini' })).toBeInTheDocument()
    expect(bridge.openExternal).not.toHaveBeenCalled()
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
    await continueFirstRun()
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
    await continueFirstRun()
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
    await continueFirstRun()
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
    await continueFirstRun()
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
    await continueFirstRun()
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
    await continueFirstRun()
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(screen.getByRole('heading', { name: 'Welcome to Orbit' })).toBeInTheDocument()
  })

  it("a first run asks for a color theme after the agent, starting on the one main started it on (the Mac's light)", async () => {
    // What main's startThemes stores on a first run on a light Mac.
    const bridge = bridgeWith(TWO, { appearance: '{"color":"light"}' })
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await colorChosen()).toBe('Light')
    expect(activeTheme('color')?.id).toBe('light')
    expect(screen.getByText(/starts on the one that matches your Mac's appearance/)).toBeInTheDocument()
    // Only the color themes: the text and icon lists stay in Settings.
    expect(screen.queryByRole('radiogroup', { name: 'Text' })).not.toBeInTheDocument()
    // The agent is stored by the theme step's Continue, not before.
    expect(await bridge.settings.get('agent.preferred')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await board()
    expect(JSON.parse((await bridge.settings.get('appearance'))!)).toEqual({ color: 'light' })
    expect(await bridge.settings.get('agent.preferred')).toBe('claude')
    expect(await bridge.settings.get('onboarding.done')).toBe('1')
  })

  it('on a dark Mac it starts on Default dark; a pick is saved and drawn at once; Back keeps the agent picked', async () => {
    const bridge = bridgeWith(TWO)
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('radio', { name: 'ChatGPT' }))
    fireEvent.click(screen.getByRole('radio', { name: 'No' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await colorChosen()).toBe('Default dark')
    fireEvent.click(within(await colorList()).getByRole('radio', { name: 'Slate' }))
    await waitFor(() => expect(activeTheme('color')?.id).toBe('slate'))
    expect(JSON.parse((await bridge.settings.get('appearance'))!)).toEqual({ color: 'slate' })
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('radio', { name: 'ChatGPT' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'No' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await colorChosen()).toBe('Slate')
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await board()
    expect(JSON.parse((await bridge.settings.get('appearance'))!)).toEqual({ color: 'slate' })
    expect(await bridge.settings.get('agent.preferred')).toBe('codex')
  })

  it('setup asking again after the first run (its agent gone) finishes on Continue, without the theme step', async () => {
    const bridge = bridgeWith(TWO, { 'agent.preferred': 'gemini', 'onboarding.done': '1' })
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await board()
    expect(screen.queryByRole('radiogroup', { name: 'Color' })).not.toBeInTheDocument()
    expect(await bridge.settings.get('appearance')).toBeNull()
  })

  it('a stale preferred agent with two installed asks again, naming it', async () => {
    render(<App bridge={bridgeWith(TWO, { 'agent.preferred': 'gemini' })} />)
    await welcome()
    expect(screen.getByText('Gemini, your default agent, is no longer installed.')).toBeInTheDocument()
    expect(screen.getAllByRole('radio')).toHaveLength(2)
  })

  it('an existing install upgrading: Continue lands on the view it had open', async () => {
    render(<App bridge={bridgeWith(TWO, { 'ui.selected': 'agents' })} />)
    await welcome()
    expect(screen.queryByRole('heading', { name: 'Agents' })).not.toBeInTheDocument()
    await continueFirstRun()
    expect(await screen.findByRole('heading', { name: 'Agents' })).toBeInTheDocument()
  })

  it('the tab strip takes no input while setup shows', async () => {
    render(<App bridge={bridgeWith(TWO)} />)
    await welcome()
    expect(screen.getByRole('button', { name: 'Settings' }).closest('[inert]')).not.toBeNull()
    await continueFirstRun()
    await board()
    expect(screen.getByRole('button', { name: 'Settings' }).closest('[inert]')).toBeNull()
  })

  it('none installed: three Install buttons, a line saying Orbit needs one, and Check again re-runs detection', async () => {
    const bridge = bridgeWith(NONE)
    let found: DetectedAgents = NONE
    const detect = vi.fn(async () => ({ detected: found, preferred: null, onboarded: false }))
    bridge.agents.detect = detect
    render(<App bridge={bridge} />)
    await welcome()
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /^Install / }).map((b) => b.getAttribute('aria-label'))).toEqual([
      'Install Claude',
      'Install ChatGPT',
      'Install Gemini',
    ])
    expect(screen.getAllByText('Not found')).toHaveLength(3)
    expect(screen.getByText(/needs at least one/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(detect).toHaveBeenLastCalledWith(true))
    expect(await screen.findByText('Still none found.')).toBeInTheDocument()

    // One found on a first run: setup asks with it as the one choice.
    found = { claude: 'installed', codex: 'missing', gemini: 'missing' }
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByRole('radio', { name: 'Claude' })).toHaveAttribute('aria-checked', 'true')
    await continueFirstRun()
    await board()
    expect(await bridge.settings.get('agent.preferred')).toBe('claude')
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
    const detect = vi.fn(async () => ({ detected: found, preferred: null, onboarded: false }))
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
    await continueFirstRun()
    await board()
    expect(await bridge.settings.get('agent.preferred')).toBe('gemini')
  })

  it('choose: a Check again that finds another agent as one goes (same count) is not "nothing new"', async () => {
    const bridge = bridgeWith(TWO)
    let found: DetectedAgents = TWO
    bridge.agents.detect = vi.fn(async () => ({ detected: found, preferred: null, onboarded: false }))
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
    fireEvent.click(screen.getByRole('tab', { name: 'Sites' }))
    fireEvent.click((await screen.findAllByRole('button', { name: /^More actions for / }))[0]!)
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Change address' }))
    const dialog = await screen.findByRole('dialog', { name: 'Change address' })
    expect(document.body.style.pointerEvents).toBe('none')
    release()
    await welcome()
    expect(dialog).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    // Nothing modal is left over the page: it takes the pointer, and its controls the focus.
    await waitFor(() => expect(document.body.style.pointerEvents).not.toBe('none'))
    const radio = screen.getByRole('radio', { name: 'ChatGPT' })
    radio.focus()
    expect(radio).toHaveFocus()
    // The page's open dialog comes back once setup is done (modal again, so the page under it is hidden).
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByRole('dialog', { name: 'Change address' })).toBeInTheDocument()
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

  it('exactly one installed on a first run: setup still asks, offering it, until Continue', async () => {
    const bridge = bridgeWith({ claude: 'missing', codex: 'installed', gemini: 'missing' })
    render(<App bridge={bridge} />)
    await welcome()
    expect(within(screen.getByRole('radiogroup', { name: 'Default agent' })).getAllByRole('radio').map((r) => r.getAttribute('aria-label'))).toEqual(['ChatGPT'])
    expect(screen.getAllByRole('button', { name: /^Install / }).map((b) => b.getAttribute('aria-label'))).toEqual(['Install Claude', 'Install Gemini'])
    // Detection picked it on its own, as main does; the page stays until Continue all the same.
    expect(await bridge.settings.get('agent.preferred')).toBe('codex')
    expect(await bridge.settings.get('onboarding.done')).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: 'No' }))
    await continueFirstRun()
    await board()
    expect(await bridge.settings.get('agent.preferred')).toBe('codex')
    expect(await bridge.settings.get('onboarding.done')).toBe('1')
  })

  it("quitting a first run's setup after its auto-pick shows setup again on the next launch; Continue clears the pending mark", async () => {
    const first = bridgeWith({ claude: 'installed', codex: 'missing', gemini: 'missing' })
    const { unmount } = render(<App bridge={first} />)
    await welcome()
    expect(await first.settings.get('agent.preferred')).toBe('claude')
    expect(await first.settings.get('onboarding.pending')).toBe('1')
    unmount()

    const kept = { 'agent.preferred': 'claude', 'onboarding.pending': '1' }
    const second = bridgeWith({ claude: 'installed', codex: 'missing', gemini: 'missing' }, kept)
    render(<App bridge={second} />)
    await welcome()
    await continueFirstRun()
    await board()
    expect(await second.settings.get('onboarding.done')).toBe('1')
    expect(await second.settings.get('onboarding.pending')).toBe('0')
  })

  it('Continue stores that setup is finished: a later launch with one agent and nothing else stored opens the board', async () => {
    const first = bridgeWith({ claude: 'installed', codex: 'missing', gemini: 'missing' })
    const { unmount } = render(<App bridge={first} />)
    await welcome()
    await continueFirstRun()
    await board()
    expect(await first.settings.get('onboarding.done')).not.toBeNull()
    unmount()

    render(<App bridge={bridgeWith({ claude: 'installed', codex: 'missing', gemini: 'missing' }, { 'onboarding.done': '1' })} />)
    await board()
    expect(screen.queryByRole('heading', { name: 'Welcome to Orbit' })).not.toBeInTheDocument()
  })

  it("Check again reads Claude's sign-in again: one made outside Orbit flips the row from Not signed in to Found", async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: {}, agents: TWO })
    let auth: 'signed-in' | 'signed-out' = 'signed-out'
    bridge.agents.claudeAuth = vi.fn(async () => auth)
    render(<App bridge={bridge} />)
    await welcome()
    expect(await screen.findByText('Not signed in')).toBeInTheDocument()
    expect(screen.getAllByText('Found')).toHaveLength(1)
    auth = 'signed-in'
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(screen.getAllByText('Found')).toHaveLength(2))
    expect(screen.queryByText('Not signed in')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sign in to Claude' })).not.toBeInTheDocument()
  })

  it('a sign-in that fails says why under its row', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: {}, agents: TWO, claudeAuth: 'signed-out' })
    bridge.agents.claudeSignIn = async () => ({ ok: false, output: 'OAuth error: cancelled\nThe sign-in failed (exit 1).' })
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in to Claude' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not sign in to Claude.')
    expect(alert).toHaveTextContent('OAuth error: cancelled')
    expect(screen.getByRole('button', { name: 'Sign in to Claude' })).toBeEnabled()
  })

  it('exactly one installed with a stored agent gone missing: no setup page, the one found replaces it', async () => {
    const bridge = bridgeWith({ claude: 'missing', codex: 'installed', gemini: 'missing' }, { 'agent.preferred': 'gemini' })
    render(<App bridge={bridge} />)
    await board()
    expect(screen.queryByRole('heading', { name: 'Welcome to Orbit' })).not.toBeInTheDocument()
    expect(await bridge.settings.get('agent.preferred')).toBe('codex')
  })

  it('an agent whose lookup failed: setup offers the one found, says the other could not be checked, and stores nothing', async () => {
    const bridge = bridgeWith({ claude: 'installed', codex: 'unknown', gemini: 'missing' })
    const set = vi.spyOn(bridge.settings, 'set')
    render(<App bridge={bridge} />)
    await welcome()
    expect(screen.getAllByRole('radio', { name: 'Claude' })).toHaveLength(1)
    expect(screen.getByText('Could not check')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Install ChatGPT' })).not.toBeInTheDocument()
    expect(await bridge.settings.get('agent.preferred')).toBeNull()
    expect(set).not.toHaveBeenCalledWith('agent.preferred', expect.anything())
  })

  it('Install installs the agent from Orbit, saying so while it runs, and it becomes a choice', async () => {
    const bridge = bridgeWith(TWO)
    let finish: () => void = () => {}
    const install = bridge.agents.install
    bridge.agents.install = vi.fn(async (p) => {
      await new Promise<void>((resolve) => (finish = resolve))
      return install(p)
    })
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('button', { name: 'Install Gemini' }))
    expect(bridge.agents.install).toHaveBeenCalledWith('gemini')
    expect(await screen.findByRole('button', { name: 'Install Gemini' })).toHaveTextContent('Installing')
    expect(screen.getByRole('button', { name: 'Install Gemini' })).toBeDisabled()
    finish()
    expect(await screen.findByRole('radio', { name: 'Gemini' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Install Gemini' })).not.toBeInTheDocument()
  })

  it('a failed install says why, with the end of its output, and leaves the agent to install', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: {}, agents: NONE, installs: { claude: { ok: false, output: 'curl: (6) Could not resolve host: claude.ai\nThe install failed (exit 6).' } } })
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('button', { name: 'Install Claude' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not install Claude.')
    expect(alert).toHaveTextContent('curl: (6) Could not resolve host: claude.ai')
    expect(screen.getByRole('button', { name: 'Install Claude' })).toHaveTextContent('Install')
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
  })

  it('Claude signed out: its row says so with Sign in, which signs it in', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: {}, agents: TWO, claudeAuth: 'signed-out' })
    const signIn = vi.spyOn(bridge.agents, 'claudeSignIn')
    render(<App bridge={bridge} />)
    await welcome()
    expect(await screen.findByText('Not signed in')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Claude' }))
    expect(signIn).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Sign in to Claude' })).not.toBeInTheDocument())
    expect(screen.getAllByText('Found')).toHaveLength(2)
    // ChatGPT signs in through its own app: never a Sign in here.
    expect(screen.queryByRole('button', { name: 'Sign in to ChatGPT' })).not.toBeInTheDocument()
  })

  it('with Claude installed and Cowork data, brings Cowork plugins and tasks to Claude Code, each with its result', async () => {
    const bridge = bridgeWith(TWO)
    render(<App bridge={bridge} />)
    await welcome()
    const cowork = within(await screen.findByRole('group', { name: 'Cowork' }))
    expect(cowork.getByText('1 plugin and 2 scheduled tasks are not in Claude Code yet.')).toBeInTheDocument()
    fireEvent.click(cowork.getByRole('button', { name: 'Add plugins to Claude Code' }))
    expect(await cowork.findByText('2 scheduled tasks are not in Claude Code yet.')).toBeInTheDocument()
    const results = within(cowork.getByRole('list', { name: 'Cowork results' }))
    expect(results.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'legal@knowledge-work-plugins: Installed',
      'productivity@knowledge-work-plugins: Already in Claude Code',
    ])
    expect(cowork.queryByRole('button', { name: 'Add plugins to Claude Code' })).not.toBeInTheDocument()
    fireEvent.click(cowork.getByRole('button', { name: 'Move scheduled tasks' }))
    expect(await cowork.findByText('Your Cowork plugins and scheduled tasks are in Claude Code.')).toBeInTheDocument()
    expect(within(cowork.getByRole('list', { name: 'Cowork results' })).getAllByRole('listitem')).toHaveLength(4)
  })

  it('moving Cowork tasks while the Claude app runs says to quit it, and moves nothing', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: {}, agents: TWO, claudeAppRunning: true })
    render(<App bridge={bridge} />)
    await welcome()
    const cowork = within(await screen.findByRole('group', { name: 'Cowork' }))
    fireEvent.click(cowork.getByRole('button', { name: 'Move scheduled tasks' }))
    expect(await cowork.findByRole('alert')).toHaveTextContent('Quit the Claude app to move scheduled tasks')
    expect(cowork.getByRole('button', { name: 'Move scheduled tasks' })).toBeEnabled()
  })

  it('says why Cowork could not be read, instead of hiding the block', async () => {
    const bridge = bridgeWith(TWO)
    vi.spyOn(bridge.cowork, 'setup').mockRejectedValue(new Error("Error invoking remote method 'orbit:cowork:setup': Error: Orbit's cowork-moves.json is not valid JSON"))
    render(<App bridge={bridge} />)
    await welcome()
    const cowork = within(await screen.findByRole('group', { name: 'Cowork' }))
    expect(cowork.getByRole('alert')).toHaveTextContent("Cowork could not be read: Orbit's cowork-moves.json is not valid JSON")
    expect(cowork.queryByRole('button')).not.toBeInTheDocument()
  })

  it('lists what Cowork could be read beside each part that could not', async () => {
    const bridge = createFixtureBridge({
      ...sampleSeed(),
      settings: {},
      agents: TWO,
      cowork: { found: true, plugins: [], tasks: [{ id: 'digest', inClaudeCode: false }], errors: ["acct/org: Cowork's installed_plugins.json is not valid JSON"] },
    })
    render(<App bridge={bridge} />)
    await welcome()
    const cowork = within(await screen.findByRole('group', { name: 'Cowork' }))
    expect(cowork.getByText('1 scheduled task is not in Claude Code yet.')).toBeInTheDocument()
    expect(cowork.getByRole('button', { name: 'Move scheduled tasks' })).toBeInTheDocument()
    expect(cowork.getByRole('alert')).toHaveTextContent("acct/org: Cowork's installed_plugins.json is not valid JSON")
  })

  it('claims nothing is left when a part could not be read: only the errors show', async () => {
    const bridge = createFixtureBridge({
      ...sampleSeed(),
      settings: {},
      agents: TWO,
      cowork: { found: true, plugins: [{ id: 'legal@knowledge-work-plugins', inClaudeCode: true }], tasks: [], errors: ["acct/org: Cowork's scheduled-tasks.json is not valid JSON"] },
    })
    render(<App bridge={bridge} />)
    await welcome()
    const cowork = within(await screen.findByRole('group', { name: 'Cowork' }))
    expect(cowork.getByRole('alert')).toHaveTextContent("acct/org: Cowork's scheduled-tasks.json is not valid JSON")
    expect(cowork.queryByText(/are in Claude Code/)).not.toBeInTheDocument()
    expect(cowork.queryByRole('button')).not.toBeInTheDocument()
  })

  it('no Cowork block without Cowork data', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: {}, agents: TWO, cowork: null })
    const read = vi.spyOn(bridge.cowork, 'setup')
    render(<App bridge={bridge} />)
    await welcome()
    await waitFor(() => expect(read).toHaveBeenCalled())
    await act(async () => {
      await read.mock.results[0]!.value
    })
    expect(screen.queryByRole('group', { name: 'Cowork' })).not.toBeInTheDocument()
  })

  it('no Cowork block while Claude is not installed: Cowork is not even read', async () => {
    const bridge = bridgeWith({ claude: 'missing', codex: 'installed', gemini: 'installed' })
    const read = vi.spyOn(bridge.cowork, 'setup')
    render(<App bridge={bridge} />)
    await welcome()
    await screen.findAllByText('Found')
    expect(read).not.toHaveBeenCalled()
    expect(screen.queryByRole('group', { name: 'Cowork' })).not.toBeInTheDocument()
  })

  it('a detection that fails opens the board on the defaults', async () => {
    const bridge = bridgeWith(TWO)
    bridge.agents.detect = async () => Promise.reject(new Error('ipc down'))
    render(<App bridge={bridge} />)
    await board()
    expect(screen.queryByRole('heading', { name: 'Welcome to Orbit' })).not.toBeInTheDocument()
  })
})

describe('Settings > General: Default model', () => {
  const general = () => openSettingsSection('General')
  const modelTrigger = async () => within(await general()).findByRole('button', { name: /^Model: / })
  const effortTrigger = async () => within(await general()).findByRole('button', { name: /^Effort: / })

  it('shows the model and effort new sessions start on; an agent that is not installed shows its models dimmed', async () => {
    render(<App bridge={bridgeWith({ claude: 'installed', codex: 'missing', gemini: 'installed' }, { 'agent.preferred': 'gemini' })} />)
    await board()
    expect(await modelTrigger()).toHaveAccessibleName('Model: Gemini 4 Hydrogen')
    expect(await effortTrigger()).toHaveAccessibleName('Effort: High')
    fireEvent.click(await modelTrigger())
    expect(screen.getByRole('option', { name: /^GPT-6.2 Sol/ })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('option', { name: 'Opus 5.5' })).not.toHaveAttribute('aria-disabled')
  })

  it('a model pick stores it with its effort and speed, and its provider as the preferred agent; an effort pick stores the effort', async () => {
    const bridge = bridgeWith(everyAgent('installed'), { 'agent.preferred': 'claude' })
    render(<App bridge={bridge} />)
    await board()
    fireEvent.click(await modelTrigger())
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Astra' }))
    await waitFor(async () => expect(await bridge.settings.get('agent.preferred')).toBe('codex'))
    expect(JSON.parse((await bridge.settings.get('agent.default'))!)).toEqual({ model: 'gpt-6.2-astra', effort: 'high', fast: false })
    expect(await modelTrigger()).toHaveAccessibleName('Model: GPT-6.2 Astra')
    fireEvent.click(await effortTrigger())
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Ultra' }))
    await waitFor(async () => expect(JSON.parse((await bridge.settings.get('agent.default'))!)).toEqual({ model: 'gpt-6.2-astra', effort: 'ultra', fast: false }))
    expect(await effortTrigger()).toHaveAccessibleName('Effort: Ultra')
  })

  it('a failed write shows the default as it still is, and why', async () => {
    const bridge = bridgeWith(everyAgent('installed'), { 'agent.preferred': 'claude' })
    const set = bridge.settings.set
    bridge.settings.set = async (key, value) => (key === 'agent.preferred' ? Promise.reject(new Error('disk full')) : set(key, value))
    render(<App bridge={bridge} />)
    await board()
    fireEvent.click(await modelTrigger())
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Astra' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(await modelTrigger()).toHaveAccessibleName('Model: Opus 5.5')
    // Both or neither: the default written before the failed write is put back.
    await waitFor(async () => expect(await bridge.settings.get('agent.default')).toBeFalsy())
    expect(await bridge.settings.get('agent.preferred')).toBe('claude')
  })

  it('a failed write puts back the default stored before it', async () => {
    const before = JSON.stringify({ model: 'claude-sonnet-5-5', effort: 'low', fast: false })
    const bridge = bridgeWith(everyAgent('installed'), { 'agent.preferred': 'claude', 'agent.default': before })
    const set = bridge.settings.set
    bridge.settings.set = async (key, value) => (key === 'agent.preferred' ? Promise.reject(new Error('disk full')) : set(key, value))
    render(<App bridge={bridge} />)
    await board()
    expect(await modelTrigger()).toHaveAccessibleName('Model: Sonnet 5.5')
    fireEvent.click(await modelTrigger())
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Astra' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    await waitFor(async () => expect(await bridge.settings.get('agent.default')).toBe(before))
    expect(await modelTrigger()).toHaveAccessibleName('Model: Sonnet 5.5')
  })
})
