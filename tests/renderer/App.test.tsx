import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/goals.fixture'
import { launching, slowDetail, todo } from './helpers'
import { openSettingsSection } from './settingsPage'

/** The sample machine has all three agents installed: with a preferred agent stored, setup is done. */
const SETTLED = { 'agent.preferred': 'claude' }

describe('App', () => {
  it('renders the shell with the board tab and labels fixture data', async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: SETTLED })} />)
    expect(screen.getByRole('main')).toBeInTheDocument()
    expect(await screen.findByRole('tab', { name: 'Home' })).toHaveAttribute('aria-selected', 'true')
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

    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    await screen.findByRole('heading', { name: 'Tasks' })
    expect(filter()).not.toBeVisible()
    fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
    await screen.findByRole('region', { name: 'Needs you' })
    expect(filter()).toBeVisible()
    expect(openai()).toHaveAttribute('aria-pressed', 'true')
  })

  it("Home's prompt box keeps unsent text while a card or another page is open", async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: SETTLED })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    const homeBox = () => within(screen.getByRole('main')).getByRole('combobox', { name: 'Message' })
    fireEvent.change(homeBox(), { target: { value: 'Draft the launch notes' } })

    // Into a card's thread, whose own box starts empty, and back.
    fireEvent.click(screen.getByRole('button', { name: 'Open Rename the billing webhook handlers' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Needs you' })).not.toBeInTheDocument())
    expect(await within(screen.getByRole('main')).findByRole('combobox', { name: 'Message' })).toHaveValue('')
    fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
    await screen.findByRole('region', { name: 'Needs you' })
    expect(homeBox()).toHaveValue('Draft the launch notes')

    // Another page, and back.
    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    await screen.findByRole('heading', { name: 'Tasks' })
    fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
    await screen.findByRole('region', { name: 'Needs you' })
    expect(homeBox()).toHaveValue('Draft the launch notes')
  })

  it("a prompt sent from Home is gone from its box after the new thread opens and Chad comes back", async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: SETTLED })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    const homeBox = () => within(screen.getByRole('main')).getByRole('combobox', { name: 'Message' })
    await within(screen.getByRole('main')).findByRole('button', { name: /^Folder: / })
    fireEvent.change(homeBox(), { target: { value: 'Draft the launch notes' } })
    fireEvent.keyDown(homeBox(), { key: 'Enter' })
    // The started session's thread opens in Home's place.
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Needs you' })).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
    await screen.findByRole('region', { name: 'Needs you' })
    expect(homeBox()).toHaveValue('')
  })

  it('shows the board at once while main is still launching, with its cards and no checking line', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: SETTLED })
    // Main's launch never finishes here: the board's lists are all there is to show.
    launching(bridge)
    render(<App bridge={bridge} />)
    expect(await screen.findByRole('region', { name: 'Needs you' })).toBeInTheDocument()
    expect(within(screen.getByRole('main')).getByRole('listitem', { name: /Rename the billing webhook handlers/ })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /Vendor contract review/ })).toBeInTheDocument()
    expect(screen.queryByText('Checking runs from last time')).not.toBeInTheDocument()
  })

  it('a goal open at launch says it is checking runs from last time until the launch finishes; the board shows meanwhile', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: { ...SETTLED, 'ui.selected': 'vendor' } })
    const launch = launching(bridge)
    render(<App bridge={bridge} />)
    expect(await screen.findByText('Checking runs from last time')).toBeInTheDocument()
    // Its tab is there (the goals list answers at once); its runs are not read until the launch has checked them.
    expect(screen.getByRole('tab', { name: /Vendor contract review/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('heading', { name: 'Vendor contract review' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
    expect(await screen.findByRole('region', { name: 'Needs you' })).toBeInTheDocument()
    expect(screen.queryByText('Checking runs from last time')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: /Vendor contract review/ }))
    expect(await screen.findByText('Checking runs from last time')).toBeInTheDocument()

    await act(async () => launch.finish())
    expect(await screen.findByRole('heading', { name: 'Vendor contract review' })).toBeInTheDocument()
    expect(await screen.findAllByRole('group', { name: 'Needs you' })).toHaveLength(3)
    expect(screen.queryByText('Checking runs from last time')).not.toBeInTheDocument()
  })

  it("a session open at launch says it is checking runs from last time until the launch finishes, then shows its thread", async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: { ...SETTLED, 'ui.selected': 'session:run:l1' } })
    const launch = launching(bridge)
    render(<App bridge={bridge} />)
    // Its thread is read only once the launch has finished: until then the line says so, instead of an empty view.
    expect(await screen.findByText('Checking runs from last time')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Rename the billing webhook handlers' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Home' })).not.toBeInTheDocument()

    await act(async () => launch.finish())
    expect(await screen.findByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
    expect(screen.queryByText('Checking runs from last time')).not.toBeInTheDocument()
  })

  it('a goal open at launch keeps the checking line until its runs are in: no empty goal after the launch finishes', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: { ...SETTLED, 'ui.selected': 'vendor' } })
    const launch = launching(bridge)
    const detail = slowDetail(bridge)
    render(<App bridge={bridge} />)
    expect(await screen.findByText('Checking runs from last time')).toBeInTheDocument()
    await act(async () => launch.finish())
    await act(async () => new Promise<void>((r) => setTimeout(r, 20)))
    // Main has answered the launch; the goal's runs have not landed yet.
    expect(screen.getByText('Checking runs from last time')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Vendor contract review' })).not.toBeInTheDocument()
    await act(async () => detail.arrive())
    expect(await screen.findByRole('heading', { name: 'Vendor contract review' })).toBeInTheDocument()
    expect(await screen.findAllByRole('group', { name: 'Needs you' })).toHaveLength(3)
    expect(screen.queryByText('Checking runs from last time')).not.toBeInTheDocument()
  })

  it('a launch that fails says why over the board, whatever view was stored: nothing is being checked any more', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: { ...SETTLED, 'ui.selected': 'vendor' } })
    const launch = launching(bridge)
    render(<App bridge={bridge} />)
    expect(await screen.findByText('Checking runs from last time')).toBeInTheDocument()
    await act(async () => launch.fail('Orbit could not check the runs from last time'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Orbit could not check the runs from last time')
    expect(screen.queryByText('Checking runs from last time')).not.toBeInTheDocument()
    // The board's lists did load, so the board shows under the error; not the goal, whose runs were never read.
    expect(await screen.findByRole('region', { name: 'Needs you' })).toBeInTheDocument()
    expect(within(screen.getByRole('main')).getByRole('listitem', { name: /Rename the billing webhook handlers/ })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Vendor contract review' })).not.toBeInTheDocument()
    expect(screen.getByRole('main').querySelector('[class*="checking"]')).toBeNull()
  })

  it('says nothing, with no empty line, in the moment before the first lists are in', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: SETTLED })
    const list = bridge.goals.list
    let arrive!: () => void
    const gate = new Promise<void>((r) => (arrive = r))
    bridge.goals.list = () => gate.then(list)
    render(<App bridge={bridge} />)
    await act(async () => new Promise<void>((r) => setTimeout(r, 20)))
    expect(screen.queryByRole('region', { name: 'Needs you' })).not.toBeInTheDocument()
    expect(screen.getByRole('main').querySelector('[class*="checking"]')).toBeNull()
    await act(async () => arrive())
    expect(await screen.findByRole('region', { name: 'Needs you' })).toBeInTheDocument()
  })

  it('opening Tasks and typing at once starts a todo with that character', async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: SETTLED })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    const tab = screen.getByRole('tab', { name: /Tasks/ })
    tab.focus()
    fireEvent.click(tab)
    const input = await screen.findByRole('textbox', { name: 'New todo' })
    // The page, not quick add, holds focus on arrival, so the first key reaches type-to-add.
    expect(input).not.toHaveFocus()
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Tasks' }).closest('[tabindex="-1"]'))
    fireEvent.keyDown(document.activeElement!, { key: 'f' })
    expect(input).toHaveFocus()
    // jsdom does not insert the character itself; a browser lands it in the newly focused field, as here.
    fireEvent.change(document.activeElement!, { target: { value: 'f' } })
    expect(input).toHaveValue('f')
  })

  it("Screen and send starts a group with no folder on the folder Home's prompt box remembers", async () => {
    const KEXO = '/Users/chad/work/kexo'
    const bridge = createFixtureBridge({
      ...sampleSeed(),
      settings: { ...SETTLED, 'composer.folder': KEXO },
      taskGroups: [{ id: 'tg-queue', name: 'Queue questions', folder: null, createdBy: 'chad', createdAt: '2026-11-30T10:00:00.000Z', boardGroupId: null }],
      todos: [todo({ id: 'q1', text: 'Ask Jack about the queue', groupId: 'tg-queue' })],
    })
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('tab', { name: /Tasks/ }))
    const card = within(await screen.findByRole('listitem', { name: 'Queue questions' }))
    await act(async () => fireEvent.click(card.getByRole('button', { name: 'Screen and send' })))
    expect(await screen.findByRole('button', { name: 'Folder: kexo' })).toBeInTheDocument()
  })

  it('the Tasks tab tells the session, and shows a pause from main until Retry resumes it', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: SETTLED })
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Needs you' })
    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    const box = await screen.findByRole('textbox', { name: 'Tell Tasks' })
    fireEvent.change(box, { target: { value: 'what is due today?' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(await screen.findByText(/^Noted/)).toBeInTheDocument()

    act(() => bridge.setForYouPaused('model overloaded'))
    expect(await screen.findByText('Tasks is paused: model overloaded.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByRole('textbox', { name: 'Tell Tasks' })
    expect(await bridge.foryou.status()).toEqual({ paused: null })
    await act(async () => undefined)
    expect(screen.queryByText(/Tasks is paused/)).not.toBeInTheDocument()
  })

  it('the settings page holds the Tasks group in its own section', async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: SETTLED })} />)
    const panel = await openSettingsSection('Tasks')
    const group = within(panel).getByRole('group', { name: 'Tasks' })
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
    expect(screen.getByRole('heading', { name: 'Claude · Opus 5.5 · High' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Codex · GPT-6.2 Sol' })).toBeInTheDocument()
    // The newest run is last, so Continue goes to Codex.
    expect(screen.getByRole('button', { name: 'Continue with Codex' })).toBeInTheDocument()
  })
})
