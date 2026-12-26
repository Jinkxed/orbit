import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { ShiftSettings } from '../../src/renderer/settings/ShiftSettings'
import { AgentsProvider } from '../../src/renderer/state/useAgents'
import { everyAgent } from '../../src/shared/agents'
import { setDiscovered } from '../../src/shared/models'
import { SHIFT_SETTINGS_KEY } from '../../src/shared/shifts'

function setup(settings: Record<string, string> = {}) {
  const bridge = createFixtureBridge({ settings: { 'agent.preferred': 'claude', ...settings } })
  render(<ShiftSettings settings={bridge.settings} />)
  return bridge
}

const group = () => within(screen.getByRole('group', { name: 'Shifts' }))
const days = () => within(group().getByRole('group', { name: 'Night shift days' }))
const pressed = () =>
  days()
    .getAllByRole('button')
    .filter((b) => b.getAttribute('aria-pressed') === 'true')
    .map((b) => b.textContent)
const stored = async (bridge: ReturnType<typeof setup>) => JSON.parse((await bridge.settings.get(SHIFT_SETTINGS_KEY)) ?? 'null')

describe('ShiftSettings', () => {
  it('requires an eligible model for Shifts when Copilot is the default', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), settings: { 'agent.preferred': 'copilot' } })
    render(<AgentsProvider bridge={bridge}><ShiftSettings settings={bridge.settings} /></AgentsProvider>)
    expect(await group().findByText('Choose Claude, Codex or Gemini for shift work.')).toBeInTheDocument()
    fireEvent.click(group().getByRole('button', { name: 'Shift model: Same as my default model' }))
    fireEvent.click(screen.getByRole('option', { name: 'Another model' }))
    expect(await stored(bridge)).toBeNull()
    fireEvent.click(group().getByRole('button', { name: 'Model: Copilot default' }))
    fireEvent.click(screen.getByRole('option', { name: 'More' }))
    expect(screen.queryByRole('option', { name: 'Copilot default' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    await waitFor(async () => expect(await stored(bridge)).toMatchObject({ model: 'claude-opus-5-5' }))
  })

  it('cannot re-enable unattended starts through an older keep-awake edit', async () => {
    const bridge = setup({ shifts: JSON.stringify({ nightDays: [1, 2], keepAwake: true }) })
    const toggle = await group().findByRole('button', { name: 'Keep this Mac awake while a shift runs: On' })
    await bridge.settings.set('shifts', JSON.stringify({ nightDays: [], keepAwake: true }))
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('option', { name: 'Off' }))
    expect(await group().findByRole('alert')).toHaveTextContent('setting changed')
    expect(await stored(bridge)).toEqual({ nightDays: [], keepAwake: true })
    expect(pressed()).toEqual([])
  })

  it('starts at 1:00 AM every day, on the default model, with the Mac kept awake, and says when shifts start', async () => {
    setup()
    expect(await group().findByLabelText('Night shift starts')).toHaveValue('01:00')
    expect(pressed()).toEqual(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'])
    expect(group().getByRole('button', { name: 'Shift model: Same as my default model' })).toBeInTheDocument()
    expect(group().queryByRole('button', { name: /^Model:/ })).toBeNull()
    expect(group().getByRole('button', { name: 'Keep this Mac awake while a shift runs: On' })).toBeInTheDocument()
    expect(group().getByText('Shifts start while Orbit is running, also with its window closed.')).toBeInTheDocument()
  })

  it('saves each change as JSON under shifts: the time, a day off, another model and back, and keep awake off', async () => {
    const bridge = setup()
    const time = await group().findByLabelText('Night shift starts')
    fireEvent.change(time, { target: { value: '02:30' } })
    await waitFor(async () => expect(await stored(bridge)).toMatchObject({ nightTime: '02:30', nightDays: [0, 1, 2, 3, 4, 5, 6] }))

    fireEvent.click(days().getByRole('button', { name: 'Sun' }))
    await waitFor(async () => expect((await stored(bridge)).nightDays).toEqual([1, 2, 3, 4, 5, 6]))
    expect(pressed()).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'])

    // Another model starts on the default model, which the prompt box's dropdowns then change.
    fireEvent.click(group().getByRole('button', { name: 'Shift model: Same as my default model' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Another model' }))
    await waitFor(async () => expect(await stored(bridge)).toMatchObject({ model: 'claude-opus-5-5', effort: 'high' }))
    expect(group().getByRole('button', { name: 'Model: Opus 5.5' })).toBeInTheDocument()
    fireEvent.click(group().getByRole('button', { name: 'Model: Opus 5.5' }))
    const astra = await screen.findByRole('option', { name: 'GPT-6.2 Astra' })
    // A shift's model is stored without a speed, so Fast is not offered.
    expect(screen.queryByRole('option', { name: /^Fast/ })).toBeNull()
    fireEvent.click(astra)
    await waitFor(async () => expect((await stored(bridge)).model).toBe('gpt-6.2-astra'))

    fireEvent.click(group().getByRole('button', { name: 'Shift model: Another model' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Same as my default model' }))
    await waitFor(async () => expect(await stored(bridge)).toMatchObject({ model: null, effort: null }))
    expect(group().queryByRole('button', { name: /^Model:/ })).toBeNull()

    fireEvent.click(group().getByRole('button', { name: 'Keep this Mac awake while a shift runs: On' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Off' }))
    await waitFor(async () => expect(await stored(bridge)).toEqual({ nightTime: '02:30', nightDays: [1, 2, 3, 4, 5, 6], model: null, effort: null, keepAwake: false }))
  })

  it('shows what is stored, and says Night shift is off with no day on', async () => {
    setup({ [SHIFT_SETTINGS_KEY]: JSON.stringify({ nightTime: '23:15', nightDays: [], model: 'gpt-6.2-sol', effort: 'medium', keepAwake: false }) })
    await waitFor(() => expect(group().getByLabelText('Night shift starts')).toHaveValue('23:15'))
    expect(pressed()).toEqual([])
    expect(group().getByText('Night shift is off until a day is on.')).toBeInTheDocument()
    expect(group().getByRole('button', { name: 'Shift model: Another model' })).toBeInTheDocument()
    expect(group().getByRole('button', { name: 'Model: GPT-6.2 Sol' })).toBeInTheDocument()
    expect(group().getByRole('button', { name: 'Keep this Mac awake while a shift runs: Off' })).toBeInTheDocument()
  })

  it('a stored model no longer offered shows as the default model, never as picked', async () => {
    // Discovery lists Astra alone: Sol is retired.
    setDiscovered({ codex: [{ id: 'gpt-6.2-astra', provider: 'codex', label: 'GPT-6.2 Astra', current: true }] })
    setup({ [SHIFT_SETTINGS_KEY]: JSON.stringify({ nightTime: '23:15', model: 'gpt-6.2-sol', effort: 'medium' }) })
    await waitFor(() => expect(group().getByLabelText('Night shift starts')).toHaveValue('23:15'))
    expect(group().getByRole('button', { name: 'Shift model: Same as my default model' })).toBeInTheDocument()
    expect(group().queryByRole('button', { name: /^Model:/ })).toBeNull()
  })

  it('waits for what is stored before showing its controls, so no change saves the defaults over it', async () => {
    const bridge = createFixtureBridge({
      settings: { 'agent.preferred': 'claude', [SHIFT_SETTINGS_KEY]: JSON.stringify({ nightTime: '23:15', nightDays: [1, 2], model: 'gpt-6.2-sol', effort: 'medium', keepAwake: false }) },
    })
    let answer!: () => void
    const late = new Promise<void>((resolve) => (answer = resolve))
    const get = bridge.settings.get
    vi.spyOn(bridge.settings, 'get').mockImplementation(async (key) => {
      if (key === SHIFT_SETTINGS_KEY) await late
      return get(key)
    })
    render(<ShiftSettings settings={bridge.settings} />)
    expect(group().queryByLabelText('Night shift starts')).toBeNull()
    expect(group().queryByRole('group', { name: 'Night shift days' })).toBeNull()
    expect(group().queryByRole('button', { name: /^Shift model/ })).toBeNull()
    expect(group().queryByRole('button', { name: /^Keep this Mac awake/ })).toBeNull()
    expect(group().getByText('Shifts start while Orbit is running, also with its window closed.')).toBeInTheDocument()

    await act(async () => answer())
    expect(await group().findByLabelText('Night shift starts')).toHaveValue('23:15')
    expect(pressed()).toEqual(['Mon', 'Tue'])
    expect(group().getByRole('button', { name: 'Model: GPT-6.2 Sol' })).toBeInTheDocument()
    expect(group().getByRole('button', { name: 'Keep this Mac awake while a shift runs: Off' })).toBeInTheDocument()
  })

  it('shows no controls when what is stored could not be read, so no change saves the defaults over it', async () => {
    const bridge = createFixtureBridge({ settings: { 'agent.preferred': 'claude', [SHIFT_SETTINGS_KEY]: JSON.stringify({ nightTime: '23:15' }) } })
    const get = bridge.settings.get
    vi.spyOn(bridge.settings, 'get').mockImplementation(async (key) => {
      if (key === SHIFT_SETTINGS_KEY) throw new Error('database is locked')
      return get(key)
    })
    render(<ShiftSettings settings={bridge.settings} />)
    expect(await group().findByText('Could not read: database is locked')).toBeInTheDocument()
    expect(group().queryByLabelText('Night shift starts')).toBeNull()
    expect(group().queryByRole('button', { name: /^Keep this Mac awake/ })).toBeNull()
    expect(await get(SHIFT_SETTINGS_KEY)).toBe(JSON.stringify({ nightTime: '23:15' }))
  })

  it('a time being typed is not saved until it is a time', async () => {
    const bridge = setup()
    const time = await group().findByLabelText('Night shift starts')
    fireEvent.change(time, { target: { value: '' } })
    expect(time).toHaveValue('')
    expect(await stored(bridge)).toBeNull()
  })

  it('opens both Shifts and Schedule from the Shifts page’s Night shift line', async () => {
    const bridge = createFixtureBridge({ settings: { 'agent.preferred': 'claude', 'ui.selected': 'shifts' } })
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Night shift · 1:00 AM, every day' }))
    const nav = await screen.findByRole('tablist', { name: 'Settings sections' })
    expect(screen.getByRole('group', { name: 'Schedule' })).toBeInTheDocument()
    expect(within(nav).getByRole('tab', { name: 'Shifts & schedule' })).toHaveAttribute('aria-selected', 'true')
    expect(await screen.findByRole('group', { name: 'Shifts' })).toBeInTheDocument()
  })
})
