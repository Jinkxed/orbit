import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed, sampleSites } from '../../src/renderer/fixtures/orbit.fixture'
import { DOT_QUESTION } from '../../src/renderer/setup/SetupPage'
import { activeTheme, applyAppearance } from '../../src/renderer/theme/core'
import { AGENT_DEFAULT_KEY, type DetectedAgents, everyAgent, HIDDEN_KEY } from '../../src/shared/agents'
import { DOT_ENABLED_KEY } from '../../src/shared/dot'
import { defaultSchedule, SCHEDULE_KEY } from '../../src/shared/schedule'
import { DEFAULT_SHIFT_SETTINGS, SHIFT_SETTINGS_KEY } from '../../src/shared/shifts'
import { deferred } from '../deferred'
import { holdDetection } from './renderWithAgents'
import { openSettingsSection } from './settingsPage'

const TWO: DetectedAgents = { claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' }
const NONE: DetectedAgents = everyAgent('missing')

/** First run has no session history. The dialog test opens a sample site during detection. */
function bridgeWith(agents: DetectedAgents, settings: Record<string, string> = {}) {
  const bridge = createFixtureBridge({ sites: sampleSites(), settings, agents })
  bridge.openExternal = vi.fn(async () => {})
  return bridge
}

const agentsTitle = /^(Your agents|Welcome to Orbit)$/
const welcome = () => screen.findByRole('heading', { name: agentsTitle })
const board = () => screen.findByRole('region', { name: 'Needs you' })
const colorList = () => screen.findByRole('radiogroup', { name: 'Color' })
const colorChosen = async () => within(await colorList()).getByRole('radio', { checked: true }).textContent

const continueButton = () => screen.getByRole('button', { name: 'Continue' })
const next = () => fireEvent.click(continueButton())
const back = () => fireEvent.click(screen.getByRole('button', { name: 'Back' }))
const defaults = () => screen.findByRole('heading', { name: 'How Orbit works' })
const workSchedule = () => screen.findByRole('heading', { name: 'Your schedule' })
const workspace = () => screen.findByRole('heading', { name: 'Your workspace' })

// Flush the fixture's settings promises before querying the next step. Otherwise
// each transition searches and formats the outgoing page while React is still saving.
async function goToSchedule() {
  await act(async () => { next() })
  await defaults()
  await act(async () => { next() })
  await workSchedule()
}

async function continueFromSchedule() {
  const button = continueButton()
  await waitFor(() => expect(button).toBeEnabled())
  await act(async () => { fireEvent.click(button) })
  await workspace()
  await colorList()
}

async function goToTheme() {
  await goToSchedule()
  await continueFromSchedule()
}

async function continueFirstRun() {
  await goToTheme()
  await act(async () => { next() })
}

// The theme core is the page's: each test starts with no color theme applied.
afterEach(() => applyAppearance({}))

/** bridgeWith, its detection held until `release()`: with a preferred agent stored, the board opens before it answers. */
function gatedBridge(agents: DetectedAgents, settings: Record<string, string> = {}) {
  const bridge = bridgeWith(agents, settings)
  return { bridge, release: holdDetection(bridge) }
}

describe('First-run setup', () => {
  it('offers installed agents as defaults and missing agents for installation', async () => {
    const bridge = bridgeWith(TWO)
    render(<App bridge={bridge} />)
    expect(await welcome()).toHaveTextContent('Your agents')
    const group = screen.getByRole('radiogroup', { name: 'Default agent' })
    expect(within(group).getAllByRole('radio').map((r) => r.getAttribute('aria-label'))).toEqual(['Claude', 'ChatGPT'])
    // The first installed one is picked to begin.
    expect(within(group).getByRole('radio', { name: 'Claude' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByRole('radio', { name: 'Gemini' })).not.toBeInTheDocument()
    expect(screen.getByText('Gemini')).toBeInTheDocument()
    // Each row says what detection found.
    expect(screen.getAllByText('Found')).toHaveLength(2)
    expect(screen.getAllByText('Not found')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Install Claude' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Install Gemini' })).toBeInTheDocument()
    expect(bridge.openExternal).not.toHaveBeenCalled()
    // The board is not shown under it.
    expect(screen.queryByRole('region', { name: 'Needs you' })).not.toBeInTheDocument()
  })

  it('only confirms installation for a first run from Applications', async () => {
    const { unmount } = render(<App bridge={bridgeWith(TWO)} />)
    await welcome()
    expect(screen.getByText('Orbit installed')).toBeInTheDocument()
    unmount()
    render(<App bridge={{ ...bridgeWith(TWO), inApplications: false }} />)
    await welcome()
    expect(screen.queryByText('Orbit installed')).not.toBeInTheDocument()
  })

  it('chooses a set of agents separately from the default and keeps at least one selected', async () => {
    const bridge = bridgeWith({ ...everyAgent('installed'), copilot: 'missing' })
    render(<App bridge={bridge} />)
    await welcome()
    const use = (name: string) => screen.getByRole('checkbox', { name })
    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(3)
    fireEvent.click(use('Claude'))
    expect(screen.queryByRole('radio', { name: 'Claude' })).not.toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'ChatGPT', checked: true })).toBeInTheDocument()
    fireEvent.click(use('ChatGPT'))
    expect(use('Gemini')).toHaveAttribute('aria-disabled', 'true')
    expect(screen.queryByText(DOT_QUESTION)).not.toBeInTheDocument()
    fireEvent.click(use('Claude'))
    expect(screen.getByRole('radio', { name: 'Gemini', checked: true })).toBeInTheDocument()
    next()
    await defaults()
    expect(await bridge.settings.get(HIDDEN_KEY)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Provider:/ }))
    const list = within(screen.getByRole('listbox', { name: 'Provider' }))
    expect(list.queryByRole('option', { name: 'ChatGPT' })).not.toBeInTheDocument()
    fireEvent.click(list.getByRole('option', { name: 'Gemini' }))
    back()
    await welcome()
    expect(use('ChatGPT')).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(use('ChatGPT'))
    fireEvent.click(use('Claude'))
    await continueFirstRun()
    await board()
    expect(await bridge.settings.get(HIDDEN_KEY)).toBe('["claude"]')
    expect(await bridge.settings.get('agent.preferred')).toBe('gemini')
  })

  it('a check started before setup finished cannot undo the saved agents or reopen setup', async () => {
    const bridge = bridgeWith(TWO)
    const result = deferred<Awaited<ReturnType<typeof bridge.agents.detect>>>()
    const detect = bridge.agents.detect
    bridge.agents.detect = (fresh) => fresh ? result.promise : detect()
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Claude' }))
    fireEvent.click(screen.getByRole('radio', { name: 'No' }))
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await continueFirstRun()
    await board()
    await act(async () => result.resolve({ detected: TWO, preferred: null, onboarded: false }))
    expect(screen.queryByRole('heading', { name: agentsTitle })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: GPT-6.2 Sol')
    expect(await bridge.settings.get(HIDDEN_KEY)).toBe('["claude"]')
  })

  it('keeps agent selections editable if saving visibility fails', async () => {
    const bridge = bridgeWith(TWO)
    const set = bridge.settings.set
    bridge.settings.set = async (key, value) => key === HIDDEN_KEY ? Promise.reject(new Error('disk full')) : set(key, value)
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('checkbox', { name: 'ChatGPT' }))
    await continueFirstRun()
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    back()
    await workSchedule()
    back()
    await defaults()
    back()
    await welcome()
    expect(screen.getByRole('checkbox', { name: 'ChatGPT', checked: false })).toBeInTheDocument()
    expect(await bridge.settings.get('onboarding.done')).toBeNull()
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
    expect(screen.queryByRole('heading', { name: agentsTitle })).not.toBeInTheDocument()
    // The board composer, mounted under setup, starts a new session on the agent just chosen.
    expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: GPT-6.2 Sol')
    expect(await bridge.settings.get(AGENT_DEFAULT_KEY)).toBeNull()
  })

  it('offers models for the selected agent and starts new sessions with the chosen model and effort', async () => {
    const bridge = bridgeWith(TWO)
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('radio', { name: 'ChatGPT' }))
    fireEvent.click(screen.getByRole('radio', { name: 'No' }))
    fireEvent.click(screen.getByRole('button', { name: 'Model: GPT-6.2 Sol' }))
    const models = within(screen.getByRole('listbox', { name: 'Model' }))
    expect(models.queryByRole('option', { name: 'Opus 5.5' })).not.toBeInTheDocument()
    fireEvent.click(models.getByRole('option', { name: 'GPT-6.2 Astra' }))
    fireEvent.click(screen.getByRole('button', { name: /^Effort: / }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Ultra' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Claude' }))
    expect(screen.getByRole('button', { name: 'Model: Opus 5.5' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'ChatGPT' }))
    next()
    await defaults()
    back()
    await welcome()
    expect(screen.getByRole('button', { name: 'Model: GPT-6.2 Astra' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Effort: Ultra' })).toBeInTheDocument()
    expect(await bridge.settings.get(AGENT_DEFAULT_KEY)).toBeNull()

    await continueFirstRun()
    await board()
    expect(await bridge.settings.get('agent.preferred')).toBe('codex')
    expect(JSON.parse((await bridge.settings.get(AGENT_DEFAULT_KEY))!)).toEqual({ model: 'gpt-6.2-astra', effort: 'ultra', fast: false })
    expect(screen.getByRole('button', { name: 'Model: GPT-6.2 Astra' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Effort: Ultra' })).toBeInTheDocument()
  })

  it('restores the saved model if finishing setup cannot save the preferred agent', async () => {
    const before = JSON.stringify({ model: 'claude-sonnet-5-5', effort: 'low', fast: false })
    const bridge = bridgeWith(TWO, { [AGENT_DEFAULT_KEY]: before })
    const set = bridge.settings.set
    bridge.settings.set = (key, value) => key === 'agent.preferred' ? Promise.reject(new Error('disk full')) : set(key, value)
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('radio', { name: 'ChatGPT' }))
    fireEvent.click(screen.getByRole('radio', { name: 'No' }))
    fireEvent.click(screen.getByRole('button', { name: 'Model: GPT-6.2 Sol' }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Astra' }))
    await continueFirstRun()
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(await bridge.settings.get(AGENT_DEFAULT_KEY)).toBe(before)
    expect(await bridge.settings.get('onboarding.done')).toBeNull()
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
    expect(screen.getByRole('heading', { name: 'Choose a color theme' })).toBeInTheDocument()
    expect(await bridge.settings.get('agent.preferred')).toBeNull()
  })

  it('restores the previous visible agents if the default fails to save', async () => {
    const bridge = bridgeWith(everyAgent('installed'), { [HIDDEN_KEY]: '["gemini"]' })
    const set = bridge.settings.set
    bridge.settings.set = async (key, value) => key === 'agent.preferred' ? Promise.reject(new Error('disk full')) : set(key, value)
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('checkbox', { name: 'ChatGPT' }))
    await continueFirstRun()
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(await bridge.settings.get(HIDDEN_KEY)).toBe('["gemini"]')
    expect(await bridge.settings.get('onboarding.done')).toBeNull()
  })

  it('a failed write keeps the page and says why', async () => {
    const bridge = bridgeWith(TWO)
    const set = bridge.settings.set
    bridge.settings.set = async (key, value) => (key === 'agent.preferred' ? Promise.reject(new Error('disk full')) : set(key, value))
    render(<App bridge={bridge} />)
    await welcome()
    await continueFirstRun()
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(screen.getByRole('heading', { name: 'Choose a color theme' })).toBeInTheDocument()
  })

  it('saves the selected agent’s behavior and workspace choices across Back', async () => {
    const bridge = bridgeWith(TWO)
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('radio', { name: 'ChatGPT' }))
    fireEvent.click(screen.getByRole('radio', { name: 'No' }))
    next()
    await defaults()
    expect(screen.queryByRole('group', { name: 'Navigation and sessions' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cross-provider delegation: Off' })).toBeInTheDocument()
    const housekeeping = within(screen.getByRole('group', { name: 'Housekeeping' }))
    const tasks = within(screen.getByRole('group', { name: 'Tasks' }))
    expect(housekeeping.getByRole('button', { name: /^Housekeeping:/ })).toHaveTextContent('Terra')
    expect(tasks.getByRole('button', { name: /^Provider:/ })).toHaveTextContent('ChatGPT')
    fireEvent.click(housekeeping.getByRole('button', { name: /^Housekeeping:/ }))
    fireEvent.click(within(screen.getByRole('listbox', { name: 'Housekeeping' })).getByRole('option', { name: 'Off' }))
    fireEvent.click(tasks.getByRole('button', { name: /^Mode:/ }))
    fireEvent.click(within(screen.getByRole('listbox', { name: 'Mode' })).getByRole('option', { name: 'Suggests only' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled())
    next()
    await workSchedule()
    await continueFromSchedule()
    const navigation = screen.getByRole('group', { name: 'Navigation and sessions' })
    expect(navigation.compareDocumentPosition(await colorList()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(within(navigation).getByRole('radio', { name: 'Left' }))
    fireEvent.click(within(navigation).getByRole('radio', { name: 'Icons' }))
    fireEvent.click(within(navigation).getByRole('radio', { name: 'Wide' }))
    fireEvent.click(within(navigation).getByRole('button', { name: /^New sessions:/ }))
    fireEvent.click(within(screen.getByRole('listbox', { name: 'New sessions' })).getByRole('option', { name: 'Run in background' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled())
    back()
    await workSchedule()
    back()
    await defaults()
    expect(screen.getByRole('button', { name: /^Housekeeping:/ })).toHaveTextContent('Off')
    expect(screen.getByRole('button', { name: /^Mode:/ })).toHaveTextContent('Suggests only')
    next()
    await workSchedule()
    await continueFromSchedule()
    expect(screen.getByRole('button', { name: /^New sessions:/ })).toHaveTextContent('Run in background')
    next()
    await board()
    expect(await bridge.settings.get('ui.layout')).toBe('left')
    expect(await bridge.settings.get('ui.railLabels')).toBe('icons')
    expect(await bridge.settings.get('ui.threadWidth')).toBe('wide')
    expect(await bridge.settings.get('agent.preferred')).toBe('codex')
  })

  it('returns to the agent question if a recheck replaces the provider during setup', async () => {
    const bridge = bridgeWith({ claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' })
    const detection = deferred<Awaited<ReturnType<typeof bridge.agents.detect>>>()
    const detect = bridge.agents.detect
    bridge.agents.detect = (fresh) => fresh ? detection.promise : detect()
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    next()
    await defaults()
    await act(async () => detection.resolve({
      detected: { claude: 'missing', codex: 'installed', gemini: 'missing', copilot: 'missing' },
      preferred: 'codex',
      onboarded: false,
    }))
    await welcome()
    expect(screen.getByRole('radio', { name: 'ChatGPT', checked: true })).toBeInTheDocument()
    expect(screen.getByRole('radiogroup', { name: DOT_QUESTION })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  it('waits for the schedule read and saves unchanged suggested hours with shifts off before Workspace', async () => {
    const bridge = bridgeWith(TWO)
    const read = deferred<string | null>()
    const get = bridge.settings.get
    bridge.settings.get = (key) => key === SCHEDULE_KEY ? read.promise : get(key)
    const set = vi.spyOn(bridge.shifts, 'saveSchedule')
    render(<App bridge={bridge} />)
    await welcome()
    await goToSchedule()
    const progress = within(screen.getByRole('list', { name: 'Setup progress' })).getAllByRole('listitem')
    expect(progress.map((step) => step.textContent?.replace(/^\d/, ''))).toEqual(['Agents', 'Behavior', 'Schedule', 'Workspace'])
    expect(progress[2]).toHaveAttribute('aria-current', 'step')
    expect(continueButton()).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled()
    expect(set).not.toHaveBeenCalled()
    await act(async () => read.resolve(null))
    expect(screen.getByRole('checkbox', { name: 'Enable Night shift' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('checkbox', { name: 'Keep awake during shifts' })).toHaveAttribute('aria-checked', 'false')
    await continueFromSchedule()
    expect(await get(SCHEDULE_KEY)).toBe(JSON.stringify(defaultSchedule()))
    expect(JSON.parse((await get(SHIFT_SETTINGS_KEY))!)).toEqual({ ...DEFAULT_SHIFT_SETTINGS, nightDays: [], keepAwake: false })
    expect(await bridge.settings.get('onboarding.done')).toBeNull()
  })

  it('retries a failed shift save, retaining the opt-ins and saved shift time and model', async () => {
    const shifts = { nightTime: '22:30', nightDays: [], model: 'gpt-6.2-astra', effort: 'high', keepAwake: false }
    const bridge = bridgeWith(TWO, { [SHIFT_SETTINGS_KEY]: JSON.stringify(shifts) })
    const set = bridge.shifts.saveSchedule
    let failing = true
    bridge.shifts.saveSchedule = (schedule, shifts) => failing ? Promise.reject(new Error('disk full')) : set(schedule, shifts)
    render(<App bridge={bridge} />)
    await welcome()
    await goToSchedule()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Enable Night shift' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Keep awake during shifts' }))
    expect(JSON.parse((await bridge.settings.get(SHIFT_SETTINGS_KEY))!)).toEqual(shifts)
    next()
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(screen.getByRole('checkbox', { name: 'Enable Night shift', checked: true })).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Keep awake during shifts', checked: true })).toBeInTheDocument()
    failing = false
    await continueFromSchedule()
    expect(JSON.parse((await bridge.settings.get(SHIFT_SETTINGS_KEY))!)).toEqual({ ...shifts, nightDays: DEFAULT_SHIFT_SETTINGS.nightDays, keepAwake: true })
    back()
    expect(await screen.findByRole('checkbox', { name: 'Enable Night shift', checked: true })).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Keep awake during shifts', checked: true })).toBeInTheDocument()
  })

  it('loads the stored schedule and blocks empty days and invalid hours while allowing Back', async () => {
    const saved = { days: [6], start: '07:30', end: '12:00', timeZone: 'Asia/Tokyo' }
    const bridge = bridgeWith(TWO, { [SCHEDULE_KEY]: JSON.stringify(saved) })
    const set = vi.spyOn(bridge.shifts, 'saveSchedule')
    render(<App bridge={bridge} />)
    await welcome()
    await goToSchedule()
    const end = await screen.findByLabelText('End')
    const saturday = screen.getByRole('button', { name: 'Sat', pressed: true })
    expect(screen.getByLabelText('Start')).toHaveValue(saved.start)
    expect(end).toHaveValue(saved.end)
    expect(screen.getByRole('button', { name: 'Time zone: Asia/Tokyo' })).toBeInTheDocument()
    fireEvent.click(saturday)
    expect(screen.getByRole('alert')).toHaveTextContent(/at least one work day/i)
    expect(continueButton()).toBeDisabled()
    fireEvent.click(saturday)
    fireEvent.change(end, { target: { value: '07:00' } })
    expect(screen.getByRole('alert')).toHaveTextContent('End must be after start')
    expect(end).toHaveValue('07:00')
    expect(continueButton()).toBeDisabled()
    fireEvent.change(end, { target: { value: '19:00' } })
    for (const name of ['Mon', 'Tue', 'Wed']) fireEvent.click(screen.getByRole('button', { name }))
    expect(screen.getByRole('alert')).toHaveTextContent('40 hours')
    expect(continueButton()).toBeDisabled()
    expect(set).not.toHaveBeenCalled()
    back()
    await defaults()
    next()
    expect(await screen.findByLabelText('End')).toHaveValue(saved.end)
  })

  it('blocks Continue after a schedule read fails and reloads when revisiting the step', async () => {
    const bridge = bridgeWith(TWO)
    const get = bridge.settings.get
    const read = deferred<string | null>()
    bridge.settings.get = (key) => key === SCHEDULE_KEY ? read.promise : get(key)
    render(<App bridge={bridge} />)
    await welcome()
    await goToSchedule()
    await act(async () => read.reject(new Error('read failed')))
    expect(screen.getByRole('alert')).toHaveTextContent('Could not read: read failed')
    expect(continueButton()).toBeDisabled()
    back()
    await defaults()
    bridge.settings.get = get
    next()
    await workSchedule()
    await continueFromSchedule()
    expect(await get(SCHEDULE_KEY)).toBe(JSON.stringify(defaultSchedule()))
  })

  it('locks the schedule while saving and keeps edits for retry if the write fails', async () => {
    const bridge = bridgeWith(TWO)
    const write = deferred()
    const set = bridge.shifts.saveSchedule
    let shouldFail = true
    const save = vi.spyOn(bridge.shifts, 'saveSchedule').mockImplementation((schedule, shifts) =>
      shouldFail ? write.promise : set(schedule, shifts))
    render(<App bridge={bridge} />)
    await welcome()
    await goToSchedule()
    const end = await screen.findByLabelText('End')
    fireEvent.change(end, { target: { value: '18:00' } })
    expect(await bridge.settings.get(SCHEDULE_KEY)).toBeNull()
    next()
    expect(continueButton()).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled()
    expect(end).toBeDisabled()
    next()
    back()
    expect(save).toHaveBeenCalledOnce()
    expect(screen.queryByRole('radiogroup', { name: 'Color' })).not.toBeInTheDocument()
    await act(async () => write.reject(new Error('disk full')))
    expect(screen.getByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(end).toHaveValue('18:00')
    expect(end).toBeEnabled()
    expect(await bridge.settings.get(SCHEDULE_KEY)).toBeNull()
    shouldFail = false
    await continueFromSchedule()
    expect(await bridge.settings.get(SCHEDULE_KEY)).toBe(JSON.stringify({ ...defaultSchedule(), end: '18:00' }))
    back()
    await workSchedule()
    expect(await screen.findByLabelText('End')).toHaveValue('18:00')
  })

  it('stays on Agents if a recheck replaces the provider while the schedule is saving', async () => {
    const bridge = bridgeWith(TWO)
    const detection = deferred<Awaited<ReturnType<typeof bridge.agents.detect>>>()
    const write = deferred()
    const detect = bridge.agents.detect
    const set = bridge.shifts.saveSchedule
    bridge.agents.detect = (fresh) => fresh ? detection.promise : detect()
    bridge.shifts.saveSchedule = (schedule, shifts) => write.promise.then(() => set(schedule, shifts))
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await goToSchedule()
    await waitFor(() => expect(continueButton()).toBeEnabled())
    next()
    await act(async () => detection.resolve({
      detected: { claude: 'missing', codex: 'installed', gemini: 'missing', copilot: 'missing' },
      preferred: 'codex',
      onboarded: false,
    }))
    await welcome()
    fireEvent.click(screen.getByRole('radio', { name: 'No' }))
    expect(continueButton()).toBeDisabled()
    await act(async () => write.resolve())
    expect(screen.getByRole('heading', { name: agentsTitle })).toBeInTheDocument()
    expect(continueButton()).toBeEnabled()
    next()
    await defaults()
  })

  it('keeps the model paired with its provider if clearing the pending marker fails after completion', async () => {
    const bridge = bridgeWith(TWO)
    const set = bridge.settings.set
    bridge.settings.set = (key, value) => key === 'onboarding.pending' && value === '0'
      ? Promise.reject(new Error('disk full')) : set(key, value)
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('radio', { name: 'ChatGPT' }))
    fireEvent.click(screen.getByRole('radio', { name: 'No' }))
    fireEvent.click(screen.getByRole('button', { name: 'Model: GPT-6.2 Sol' }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Astra' }))
    await continueFirstRun()
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(await bridge.settings.get('onboarding.done')).toBe('1')
    expect(await bridge.settings.get('agent.preferred')).toBe('codex')
    expect(JSON.parse((await bridge.settings.get(AGENT_DEFAULT_KEY))!)).toMatchObject({ model: 'gpt-6.2-astra' })
  })

  it('a failed completion still shows setup on the next launch with the chosen provider', async () => {
    const bridge = bridgeWith(TWO)
    const set = bridge.settings.set
    bridge.settings.set = (key, value) => key === 'onboarding.done' ? Promise.reject(new Error('disk full')) : set(key, value)
    const { unmount } = render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('radio', { name: 'ChatGPT' }))
    fireEvent.click(screen.getByRole('radio', { name: 'No' }))
    await continueFirstRun()
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    const preferred = await bridge.settings.get('agent.preferred')
    const pending = await bridge.settings.get('onboarding.pending')
    expect(preferred).toBe('codex')
    expect(pending).toBe('1')
    unmount()

    render(<App bridge={bridgeWith(TWO, { 'agent.preferred': preferred!, 'onboarding.pending': pending! })} />)
    await welcome()
    expect(screen.getByRole('radio', { name: 'ChatGPT', checked: true })).toBeInTheDocument()
  })

  it("asks for a color theme after the schedule, starting on the one main started it on (the Mac's light)", async () => {
    // What main's startThemes stores on a first run on a light Mac.
    const bridge = bridgeWith(TWO, { appearance: '{"color":"light"}' })
    render(<App bridge={bridge} />)
    await welcome()
    await goToTheme()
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
    await goToTheme()
    expect(await colorChosen()).toBe('Default dark')
    fireEvent.click(within(await colorList()).getByRole('radio', { name: 'Slate' }))
    await waitFor(() => expect(activeTheme('color')?.id).toBe('slate'))
    expect(JSON.parse((await bridge.settings.get('appearance'))!)).toEqual({ color: 'slate' })
    // The settings broadcast can apply Slate before the write unlocks navigation.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled())
    back()
    await workSchedule()
    back()
    await defaults()
    back()
    expect(screen.getByRole('radio', { name: 'ChatGPT' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'No' })).toHaveAttribute('aria-checked', 'true')
    await goToTheme()
    expect(await colorChosen()).toBe('Slate')
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await board()
    expect(JSON.parse((await bridge.settings.get('appearance'))!)).toEqual({ color: 'slate' })
    expect(await bridge.settings.get('agent.preferred')).toBe('codex')
  })

  it('Continue and Back wait for a theme pick still saving; a failed save keeps the step open and says why', async () => {
    const bridge = bridgeWith(TWO)
    const set = bridge.settings.set
    // Each appearance write waits on its own gate.
    const gates: ReturnType<typeof deferred<void>>[] = []
    bridge.settings.set = (key, value) => {
      if (key !== 'appearance') return set(key, value)
      const gate = deferred()
      gates.push(gate)
      return gate.promise.then(() => set(key, value))
    }
    render(<App bridge={bridge} />)
    await welcome()
    await goToTheme()
    fireEvent.click(within(await colorList()).getByRole('radio', { name: 'Slate' }))
    const continueButton = screen.getByRole('button', { name: 'Continue' })
    await waitFor(() => expect(continueButton).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled()
    fireEvent.click(continueButton)
    expect(await bridge.settings.get('onboarding.done')).toBeNull()
    act(() => gates[0]!.reject(new Error('disk full')))
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(screen.getByRole('heading', { name: 'Choose a color theme' })).toBeInTheDocument()
    await waitFor(() => expect(continueButton).toBeEnabled())
    expect(await colorChosen()).toBe('Default dark')
    // The next pick saves once released, then Continue finishes on it.
    fireEvent.click(within(await colorList()).getByRole('radio', { name: 'Slate' }))
    await waitFor(() => expect(continueButton).toBeDisabled())
    act(() => gates[1]!.resolve())
    await waitFor(() => expect(continueButton).toBeEnabled())
    fireEvent.click(continueButton)
    await board()
    expect(JSON.parse((await bridge.settings.get('appearance'))!)).toEqual({ color: 'slate' })
  })

  it("the theme list is locked while Continue finishes setup, so no pick is left saving when the page closes", async () => {
    const bridge = bridgeWith(TWO)
    const set = bridge.settings.set
    const finishing = deferred()
    bridge.settings.set = (key, value) => (key === 'agent.preferred' ? finishing.promise.then(() => set(key, value)) : set(key, value))
    render(<App bridge={bridge} />)
    await welcome()
    await continueFirstRun()
    const slate = within(await colorList()).getByRole('radio', { name: 'Slate' })
    await waitFor(() => expect(slate).toHaveAttribute('aria-disabled', 'true'))
    fireEvent.click(slate)
    act(() => finishing.resolve())
    await board()
    // The locked pick never reached the store: still the theme the first run started on.
    expect(JSON.parse((await bridge.settings.get('appearance'))!)).toEqual({ color: 'default' })
  })

  it('the theme step lists only rejected theme files that name a color theme', async () => {
    const bridge = bridgeWith(TWO)
    bridge.themes.list = async () => ({
      themes: [],
      errors: [
        { file: 'broken.json', message: 'not valid JSON (x)', levels: [] },
        { file: 'mono.json', message: 'bad text theme', levels: ['text'] },
        { file: 'dusk.json', message: 'bad color theme', levels: ['color'] },
      ],
    })
    render(<App bridge={bridge} />)
    await welcome()
    await goToTheme()
    await waitFor(() => expect(screen.queryAllByRole('alert').map((a) => a.textContent)).toEqual(['Theme file dusk.json: bad color theme']))
  })

  it('agent recovery finishes on Continue without asking for a schedule or theme', async () => {
    const bridge = bridgeWith(TWO, { 'agent.preferred': 'gemini', 'onboarding.done': '1' })
    render(<App bridge={bridge} />)
    await welcome()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await board()
    expect(screen.queryByRole('heading', { name: 'Your schedule' })).not.toBeInTheDocument()
    expect(screen.queryByRole('radiogroup', { name: 'Color' })).not.toBeInTheDocument()
    expect(await bridge.settings.get(SCHEDULE_KEY)).toBeNull()
    expect(await bridge.settings.get(SHIFT_SETTINGS_KEY)).toBeNull()
    expect(await bridge.settings.get('appearance')).toBeNull()
  })

  it('distinguishes a hidden default from a missing install during recovery', async () => {
    const bridge = bridgeWith(everyAgent('installed'), { 'agent.preferred': 'gemini', [HIDDEN_KEY]: '["gemini"]' })
    render(<App bridge={bridge} />)
    await welcome()
    expect(screen.getByText('Gemini, your default agent, is hidden.')).toBeInTheDocument()
    expect(screen.queryByText('Orbit installed')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Install Gemini' })).not.toBeInTheDocument()
    next()
    await board()
    expect(await bridge.settings.get(HIDDEN_KEY)).toBe('["gemini"]')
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

  it('offers every provider when none are installed and rechecks detection', async () => {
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
      'Install Copilot',
    ])
    expect(screen.getAllByText('Not found')).toHaveLength(4)
    expect(screen.getByText(/needs at least one/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(detect).toHaveBeenLastCalledWith(true))
    expect(await screen.findByText('Still none found.')).toBeInTheDocument()

    // One found on a first run: setup asks with it as the one choice.
    found = { claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' }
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
    expect(screen.queryByRole('heading', { name: agentsTitle })).not.toBeInTheDocument()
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
    found = { claude: 'installed', codex: 'missing', gemini: 'installed', copilot: 'missing' }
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
    fireEvent.click(await screen.findByRole('button', { name: 'Manage Renewal pricing one-pager' }))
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
    expect(screen.queryByRole('heading', { name: agentsTitle })).not.toBeInTheDocument()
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
    const bridge = bridgeWith({ claude: 'missing', codex: 'installed', gemini: 'missing', copilot: 'missing' })
    render(<App bridge={bridge} />)
    await welcome()
    expect(within(screen.getByRole('radiogroup', { name: 'Default agent' })).getAllByRole('radio').map((r) => r.getAttribute('aria-label'))).toEqual(['ChatGPT'])
    expect(screen.getAllByRole('button', { name: /^Install / }).map((b) => b.getAttribute('aria-label'))).toEqual(['Install Claude', 'Install Gemini', 'Install Copilot'])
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
    const first = bridgeWith({ claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' })
    const { unmount } = render(<App bridge={first} />)
    await welcome()
    expect(await first.settings.get('agent.preferred')).toBe('claude')
    expect(await first.settings.get('onboarding.pending')).toBe('1')
    unmount()

    const kept = { 'agent.preferred': 'claude', 'onboarding.pending': '1' }
    const second = bridgeWith({ claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' }, kept)
    render(<App bridge={second} />)
    await welcome()
    await continueFirstRun()
    await board()
    expect(await second.settings.get('onboarding.done')).toBe('1')
    expect(await second.settings.get('onboarding.pending')).toBe('0')
  })

  it('Continue stores that setup is finished: a later launch with one agent and nothing else stored opens the board', async () => {
    const first = bridgeWith({ claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' })
    const { unmount } = render(<App bridge={first} />)
    await welcome()
    await continueFirstRun()
    await board()
    expect(await first.settings.get('onboarding.done')).not.toBeNull()
    unmount()

    render(<App bridge={bridgeWith({ claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' }, { 'onboarding.done': '1' })} />)
    await board()
    expect(screen.queryByRole('heading', { name: agentsTitle })).not.toBeInTheDocument()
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
    const bridge = bridgeWith({ claude: 'missing', codex: 'installed', gemini: 'missing', copilot: 'missing' }, { 'agent.preferred': 'gemini' })
    render(<App bridge={bridge} />)
    await board()
    expect(screen.queryByRole('heading', { name: agentsTitle })).not.toBeInTheDocument()
    expect(await bridge.settings.get('agent.preferred')).toBe('codex')
  })

  it('an agent whose lookup failed: setup offers the one found, says the other could not be checked, and stores nothing', async () => {
    const bridge = bridgeWith({ claude: 'installed', codex: 'unknown', gemini: 'missing', copilot: 'missing' })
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

  it('a detection that fails opens the board on the defaults', async () => {
    const bridge = bridgeWith(TWO)
    bridge.agents.detect = async () => Promise.reject(new Error('ipc down'))
    render(<App bridge={bridge} />)
    await board()
    expect(screen.queryByRole('heading', { name: agentsTitle })).not.toBeInTheDocument()
  })
})

describe('Settings > Providers: Default model', () => {
  const providers = () => openSettingsSection('Providers')
  const modelTrigger = async () => within(await providers()).findByRole('button', { name: /^Model: / })
  const effortTrigger = async () => within(await providers()).findByRole('button', { name: /^Effort: / })

  it('shows the model and effort new sessions start on; an agent that is not installed shows its models dimmed', async () => {
    render(<App bridge={bridgeWith({ claude: 'installed', codex: 'missing', gemini: 'installed', copilot: 'missing' }, { 'agent.preferred': 'gemini' })} />)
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
