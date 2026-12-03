import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/goals.fixture'
import { openSettingsSection } from './settingsPage'

/** The sample machine has all three agents installed: with a preferred agent stored, setup is done. */
const SETTLED = { 'agent.preferred': 'claude' }

describe('App', () => {
  it('renders the shell with the board tab and labels fixture data', async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: SETTLED })} />)
    expect(screen.getByRole('main')).toBeInTheDocument()
    expect(await screen.findByRole('tab', { name: 'Board' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Fixture data')).toBeInTheDocument()
    expect(await screen.findByRole('region', { name: 'Needs you' })).toBeInTheDocument()
  })

  it('the board host filter sits just before search, not above the columns; off the board it hides but keeps its place', async () => {
    // A default agent is stored, as after first-run setup, so the board shows.
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: { 'agent.preferred': 'claude' } })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    const search = screen.getByRole('combobox', { name: 'Search' })
    const main = screen.getByRole('main')
    // In the pinned row, just above main.
    const filter = () => main.previousElementSibling!.querySelector<HTMLElement>('[aria-label="Filter by host"]')!
    const openai = () => within(filter()).getByRole('button', { name: 'OpenAI only' })
    expect(filter()).toBeVisible()
    // Just before search, which ends the row; no copy above the columns.
    expect(filter().nextElementSibling).toContainElement(search)
    expect(filter().nextElementSibling!.nextElementSibling).toBeNull()
    expect(main.querySelector('[aria-label="Filter by host"]')).toBeNull()
    // It filters the board: an Anthropic card goes when OpenAI is picked.
    expect(within(main).getByRole('listitem', { name: /Rename the billing webhook handlers/ })).toBeInTheDocument()
    fireEvent.click(openai())
    expect(openai()).toHaveAttribute('aria-pressed', 'true')
    expect(within(main).queryByRole('listitem', { name: /Rename the billing webhook handlers/ })).toBeNull()

    // Off the board (under Settings, or another view) it is out of sight and reach but keeps its place, so search does
    // not move; back on the board its choice is kept.
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(filter()).not.toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(filter()).toBeVisible()
    expect(openai()).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(screen.getByRole('tab', { name: /For You/ }))
    await screen.findByRole('heading', { name: 'For You' })
    expect(filter()).not.toBeVisible()
    fireEvent.click(screen.getByRole('tab', { name: 'Board' }))
    await screen.findByRole('region', { name: 'Needs you' })
    expect(filter()).toBeVisible()
    expect(openai()).toHaveAttribute('aria-pressed', 'true')
  })

  it('says it is checking runs from last time until main answers, then shows the app', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: SETTLED })
    const list = bridge.goals.list
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    // Main holds every call until its launch check of last time's runs is done.
    bridge.goals.list = () => gate.then(list)
    render(<App bridge={bridge} />)
    expect(await screen.findByText('Checking runs from last time')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Needs you' })).not.toBeInTheDocument()
    release()
    expect(await screen.findByRole('region', { name: 'Needs you' })).toBeInTheDocument()
    expect(screen.queryByText('Checking runs from last time')).not.toBeInTheDocument()
  })

  it('New todo focuses quick add; leaving For You and coming back does not', async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: SETTLED })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    fireEvent.click(screen.getByRole('button', { name: 'New' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'New Todo' }))
    const input = await screen.findByRole('textbox', { name: 'New todo' })
    expect(input).toHaveFocus()

    fireEvent.click(screen.getByRole('tab', { name: 'Board' }))
    await screen.findByRole('region', { name: 'Needs you' })
    ;(document.activeElement as HTMLElement | null)?.blur()
    fireEvent.click(screen.getByRole('tab', { name: /For You/ }))
    const again = await screen.findByRole('textbox', { name: 'New todo' })
    expect(again).not.toHaveFocus()
  })

  it('opening For You and typing at once starts a todo with that character', async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: SETTLED })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    const tab = screen.getByRole('tab', { name: /For You/ })
    tab.focus()
    fireEvent.click(tab)
    const input = await screen.findByRole('textbox', { name: 'New todo' })
    // No intent: the page, not quick add, holds focus on arrival, so the first key reaches type-to-add.
    expect(input).not.toHaveFocus()
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'For You' }).parentElement)
    fireEvent.keyDown(document.activeElement!, { key: 'f' })
    expect(input).toHaveFocus()
    // jsdom does not insert the character itself; a browser lands it in the newly focused field, as here.
    fireEvent.change(document.activeElement!, { target: { value: 'f' } })
    expect(input).toHaveValue('f')
  })

  it('the For You tab tells the session, and shows a pause from main until Retry resumes it', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: SETTLED })
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Needs you' })
    fireEvent.click(screen.getByRole('tab', { name: /For You/ }))
    const box = await screen.findByRole('textbox', { name: 'Tell For You' })
    fireEvent.change(box, { target: { value: 'what is due today?' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(await screen.findByText(/^Noted/)).toBeInTheDocument()

    act(() => bridge.setForYouPaused('model overloaded'))
    expect(await screen.findByText('For You is paused: model overloaded.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByRole('textbox', { name: 'Tell For You' })
    expect(await bridge.foryou.status()).toEqual({ paused: null })
    await act(async () => undefined)
    expect(screen.queryByText(/For You is paused/)).not.toBeInTheDocument()
  })

  it('the settings page holds the For You group in its own section', async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: SETTLED })} />)
    const panel = await openSettingsSection('For You')
    const group = within(panel).getByRole('group', { name: 'For You' })
    expect(within(group).getAllByRole('button').map((b) => b.getAttribute('aria-label')?.split(':')[0])).toEqual(['Mode', 'Provider', 'Model'])
  })

  it('says so when the bridge is missing instead of crashing', () => {
    render(<App bridge={undefined} />)
    expect(screen.getByText('The Orbit bridge did not load. Restart the app.')).toBeInTheDocument()
  })

  it('opens the selected goal with its pending cards, run log labeled by provider and model, and composer', async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: { ...SETTLED, 'ui.selected': 'vendor' } })} />)
    expect(await screen.findByRole('heading', { name: 'Vendor contract review' })).toBeInTheDocument()
    const needsYou = await screen.findAllByRole('group', { name: 'Needs you' })
    // The sample holds a Claude edit approval, a Codex command approval and a Claude question.
    expect(needsYou).toHaveLength(3)
    expect(
      screen.getByText('For this session: Edit(//Users/me/Library/Application Support/Orbit/Data/projects/vendor/notes/redline-summary.md)'),
    ).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Claude · Opus 5.5' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Codex · GPT-6.2 Sol' })).toBeInTheDocument()
    // The newest run is last, so Continue goes to Codex.
    expect(screen.getByRole('button', { name: 'Continue with Codex' })).toBeInTheDocument()
  })
})
