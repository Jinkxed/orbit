import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { VoiceDepsProvider } from '../../src/renderer/voice/deps'
import { fakeDeps } from './voiceFakes'
import sample from '../../examples/session-shortcut/manifest.json'
import type { InstalledPlugin } from '../../src/shared/plugins/install'
import type { ChangeEvent } from '../../src/shared/types'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed, withAgentPreview } from '../../src/renderer/fixtures/orbit.fixture'
import { OPEN_STARTED_KEY, STAY } from '../../src/renderer/composer/send'
import { everyAgent } from '../../src/shared/agents'
import { deferred } from '../deferred'
import { attachedFiles } from './attached'
import { sessionRow, sideRow } from './familyPanel'
import { broadcasts, launching, pasteFiles, todo } from './helpers'
import { openSettingsSection } from './settingsPage'

/** The sample machine has all three agents installed: with a preferred agent stored, setup is done. */
const SETTLED = { 'agent.preferred': 'claude' }

const homeBridge = () => createFixtureBridge({ ...sampleSeed(), settings: SETTLED })
const homeBox = () => within(screen.getByRole('main')).getByRole('combobox', { name: 'Message' })
/** Renders the app on Home and waits until its box can start a session (its folder is read). */
async function renderHome(bridge = homeBridge()) {
  render(<App bridge={bridge} />)
  await screen.findByRole('region', { name: 'Needs you' })
  await within(screen.getByRole('main')).findByRole('button', { name: /^Folder: / })
}
const leftHome = () => waitFor(() => expect(screen.queryByRole('region', { name: 'Needs you' })).not.toBeInTheDocument())
async function openCard() {
  fireEvent.click(screen.getByRole('button', { name: 'Open Rename the billing webhook handlers' }))
  await leftHome()
}
async function backHome() {
  fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
  await screen.findByRole('region', { name: 'Needs you' })
}
/** Leaves Home for the Tasks page and comes back. */
async function viaTasks() {
  fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
  await screen.findByRole('heading', { name: 'Tasks' })
  await backHome()
}

describe('App', () => {
  it('renders the shell with the board tab and labels fixture data', async () => {
    render(<App bridge={homeBridge()} />)
    expect(screen.getByRole('main')).toBeInTheDocument()
    expect(await screen.findByRole('tab', { name: 'Home' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Fixture data')).toBeInTheDocument()
    expect(await screen.findByRole('region', { name: 'Needs you' })).toBeInTheDocument()
  })

  it('guards Search message hits from an unsaved Agents edit and still jumps to each message', async () => {
    vi.stubGlobal('CSS', { escape: (key: string) => key })
    onTestFinished(() => { vi.unstubAllGlobals() })
    const bridge = createFixtureBridge(withAgentPreview(sampleSeed(), 'tickets'))
    const title = 'Rename the billing webhook handlers'
    const search = vi.spyOn(bridge, 'search')
    const thread = vi.spyOn(bridge.sessions, 'thread')
    const pick = async (snippet: string | null, role: 'user' | 'assistant' = 'user') => {
      search.mockResolvedValueOnce({
        sessions: [{ id: 'l1', kind: 'run', provider: 'claude', title, folder: null, activityAt: new Date().toISOString(),
          message: snippet ? { role, snippet } : undefined }],
        tasks: [], agents: [], sites: [],
      })
      fireEvent.keyDown(window, { key: 'k', metaKey: true })
      fireEvent.change(await screen.findByRole('combobox', { name: 'Search' }), { target: { value: snippet ?? title } })
      fireEvent.click(await screen.findByRole('option', { name: new RegExp(title) }))
    }
    const transcript = () => screen.getByRole('region', { name: 'Session transcript' })
    const first = 'to match the event names, then push the branch.'
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Manage Product maintenance' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Unsaved name' } })
    const confirm = () => within(screen.getByRole('dialog', { name: 'Discard changes?' }))

    await pick(first)
    fireEvent.click(confirm().getByRole('button', { name: 'Keep editing' }))
    expect(screen.getByLabelText('Name')).toHaveValue('Unsaved name')
    expect(await bridge.settings.get('ui.selected')).toBe('agents')
    expect(thread).not.toHaveBeenCalled()

    await pick(first)
    fireEvent.click(confirm().getByRole('button', { name: 'Discard changes' }))
    const userMessage = await screen.findByText(new RegExp(first))
    expect(userMessage.closest('li')).toHaveAttribute('data-search-match')
    const originalTranscript = transcript()
    expect(originalTranscript).toHaveFocus()

    const second = 'and the 31 billing tests pass'
    await pick(second, 'assistant')
    expect(screen.getByText(new RegExp(second)).closest('li')).toHaveAttribute('data-search-match')
    expect(userMessage.closest('li')).not.toHaveAttribute('data-search-match')
    expect(transcript()).toBe(originalTranscript)
    expect(originalTranscript).toHaveFocus()
    expect(thread).toHaveBeenCalledTimes(1)

    await backHome()
    await pick(null)
    await screen.findByText(new RegExp(first))
    expect(transcript().querySelector('[data-search-match]')).toBeNull()
  })

  it.each([
    ['Separate PR for the retry logic', /Separate PR for the retry logic/, 'Tasks'],
    ['published sites', /Find published sites/, 'Sites'],
  ])('guards the Search destination for %s while an Agents edit is unsaved', async (query, result, destination) => {
    const bridge = createFixtureBridge(withAgentPreview(sampleSeed(), 'tickets'))
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Manage Product maintenance' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Unsaved name' } })
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    fireEvent.change(await screen.findByRole('combobox', { name: 'Search' }), { target: { value: query } })
    fireEvent.click(await screen.findByRole('option', { name: result }))

    const confirm = screen.getByRole('dialog', { name: 'Discard changes?' })
    expect(await bridge.settings.get('ui.selected')).toBe('agents')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Discard changes' }))
    expect(await screen.findByRole('heading', { name: destination })).toBeVisible()
  })

  it('keeps one decorative sky on Home and pauses it behind Settings or a hidden window', async () => {
    await renderHome()
    const sky = () => document.querySelectorAll('[aria-hidden="true"][data-paused]')
    expect(sky()).toHaveLength(1)
    const layer = sky()[0]
    expect(layer).toHaveAttribute('data-paused', 'false')
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(layer).toHaveAttribute('data-paused', 'true')
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try {
      fireEvent(document, new Event('visibilitychange'))
      fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
      expect(layer).toHaveAttribute('data-paused', 'true')
    } finally {
      visibility.mockRestore()
      fireEvent(document, new Event('visibilitychange'))
    }
    expect(layer).toHaveAttribute('data-paused', 'false')
    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    await screen.findByRole('heading', { name: 'Tasks' })
    expect(sky()).toHaveLength(0)
  })

  it('toggles the Home sky immediately and restores the saved choice when the app remounts', async () => {
    const bridge = homeBridge()
    const key = 'ui.board.solarSystemBackground'
    const sky = () => document.querySelector('[aria-hidden="true"][data-paused]')
    const backgroundSwitch = async () => within(await openSettingsSection('General'))
      .findByRole('switch', { name: 'Solar system background' })

    await renderHome(bridge)
    const initialSwitch = await backgroundSwitch()
    expect(sky()).toBeInTheDocument()
    fireEvent.click(initialSwitch)
    expect(initialSwitch).not.toBeChecked()
    expect(sky()).not.toBeInTheDocument()
    await waitFor(async () => expect(await bridge.settings.get(key)).toBe('off'))

    cleanup()
    await renderHome(bridge)
    expect(sky()).not.toBeInTheDocument()
    const restoredSwitch = await backgroundSwitch()
    expect(restoredSwitch).not.toBeChecked()
    fireEvent.click(restoredSwitch)
    expect(restoredSwitch).toBeChecked()
    expect(sky()).toBeInTheDocument()
    await waitFor(async () => expect(await bridge.settings.get(key)).toBe('on'))
  })

  it('search sits in the top strip before the bell; the host filter sits over the board columns, keeping its choice', async () => {
    // A default agent is stored, as after first-run setup, so the board shows.
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: { 'agent.preferred': 'claude' } })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    const search = screen.getByRole('button', { name: 'Search' })
    const main = screen.getByRole('main')
    // Search is in the top strip, with the tabs, before the update arrow's place and the bell; the pinned row is left
    // to pins.
    const strip = screen.getByRole('tab', { name: 'Home' }).closest<HTMLElement>('[data-labels]')!
    expect(strip).toContainElement(search)
    expect(search.compareDocumentPosition(screen.getByRole('button', { name: /^Notifications/ })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(main.previousElementSibling).not.toContainElement(search)
    // The host filter is on the board, at the right of the last column's head (Needs you), and nowhere in the strips.
    const filter = () => within(main).getByRole('group', { name: 'Filter by host' })
    const openai = () => within(filter()).getByRole('button', { name: 'OpenAI only' })
    expect(filter()).toBeVisible()
    expect(within(main).getByRole('heading', { name: 'Needs you' }).parentElement).toContainElement(filter())
    expect(screen.getAllByRole('group', { name: 'Filter by host' })).toHaveLength(1)
    // It filters the board: an Anthropic card goes when OpenAI is picked.
    expect(within(main).getByRole('listitem', { name: /Rename the billing webhook handlers/ })).toBeInTheDocument()
    fireEvent.click(openai())
    expect(openai()).toHaveAttribute('aria-pressed', 'true')
    expect(within(main).queryByRole('listitem', { name: /Rename the billing webhook handlers/ })).toBeNull()

    // Under Settings the board, its filter included, is out of sight; Back shows it with its choice.
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(main.querySelector('[aria-label="Filter by host"]')).not.toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(filter()).toBeVisible()
    expect(openai()).toHaveAttribute('aria-pressed', 'true')

    // Another view has no host filter; back on the board its choice is kept.
    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    await screen.findByRole('heading', { name: 'Tasks' })
    expect(screen.queryByRole('group', { name: 'Filter by host' })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
    await screen.findByRole('region', { name: 'Needs you' })
    expect(filter()).toBeVisible()
    expect(openai()).toHaveAttribute('aria-pressed', 'true')
  })

  it("in the left layout search stays at the pinned row's end: the rail has no room for it", async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: { 'agent.preferred': 'claude', 'ui.layout': 'left' } })} />)
    const rail = await screen.findByRole('navigation', { name: 'Main navigation' })
    const search = screen.getByRole('button', { name: 'Search' })
    expect(rail).not.toContainElement(search)
    expect(screen.getByRole('main').previousElementSibling).toContainElement(search)
    expect(screen.getAllByRole('button', { name: 'Search' })).toHaveLength(1)
  })

  it("Home's prompt box keeps unsent text while a card or another page is open", async () => {
    await renderHome()
    fireEvent.change(homeBox(), { target: { value: 'Draft the launch notes' } })

    // Into a card's thread, whose own box starts empty, and back.
    await openCard()
    expect(await within(screen.getByRole('main')).findByRole('combobox', { name: 'Message' })).toHaveValue('')
    await backHome()
    expect(homeBox()).toHaveValue('Draft the launch notes')

    await viaTasks()
    expect(homeBox()).toHaveValue('Draft the launch notes')
  })

  it('keeps the voice warning visible through mute and Settings until leaving the session', async () => {
    const env = fakeDeps()
    render(
      <VoiceDepsProvider value={env.deps}>
        <App bridge={homeBridge()} />
      </VoiceDepsProvider>,
    )
    await screen.findByRole('region', { name: 'Needs you' })
    await openCard()
    const notice = 'Leaving this session ends voice. Any work in progress continues.'
    const start = await screen.findByRole('button', { name: 'Start voice' })
    expect(screen.queryByText(notice)).not.toBeInTheDocument()
    fireEvent.click(start)
    expect(await screen.findByText(notice)).toBeVisible()
    const mute = screen.getByRole('button', { name: 'Mute' })
    fireEvent.click(mute)
    expect(mute).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(screen.getByText(notice)).toBeVisible()
    expect(env.micStop).not.toHaveBeenCalled()
    await backHome()
    expect(screen.queryByText(notice)).not.toBeInTheDocument()
    expect(env.micStop).toHaveBeenCalledTimes(1)
  })

  it('does not remember a child hidden behind the launch check', async () => {
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    onTestFinished(() => { focus.mockRestore() })
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: { ...SETTLED, 'ui.selected': 'session:outside:o14' } })
    launching(bridge)
    render(<App bridge={bridge} />)
    await screen.findByText('Checking runs from last time')
    await backHome()
    expect(screen.getByRole('button', { name: '1 side session' })).toHaveAttribute('aria-expanded', 'false')
  })

  it('returns to the visited child on Home and respects a manual fold until the next visit', async () => {
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    onTestFinished(() => { focus.mockRestore() })
    await renderHome()
    const toggle = () => screen.getByRole('button', { name: '1 side session' })
    const child = 'Harbor: integration suite'
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(screen.getByRole('button', { name: 'Open Harbor: review gate' }))
    const panel = await screen.findByRole('complementary', { name: /^Side sessions/ })
    fireEvent.click(sideRow(panel, child))
    await screen.findByRole('heading', { name: child, level: 1 })
    await backHome()
    expect(toggle()).toHaveAttribute('aria-expanded', 'true')
    const list = within(screen.getByRole('list', { name: 'Side sessions' }))
    expect(list.getByText(/Last visited side session/).parentElement?.style.getPropertyValue('--text-color')).toBe('var(--fg-accent-blue)')
    fireEvent.click(toggle())
    await viaTasks()
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle())
    fireEvent.click(screen.getByRole('button', { name: `Open ${child}` }))
    await screen.findByRole('heading', { name: child, level: 1 })
    await backHome()
    expect(toggle()).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Open Harbor: review gate' }))
    await leftHome()
    await backHome()
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
  })

  it('highlights the visited child inside a group even when a sibling has newer activity', async () => {
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    onTestFinished(() => { focus.mockRestore() })
    await renderHome()
    fireEvent.click(screen.getByRole('button', { name: '+3 side sessions' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open Orbit: todo due dates' }))
    await screen.findByRole('heading', { name: 'Orbit: todo due dates', level: 1 })
    await backHome()
    const list = screen.getByRole('list', { name: 'Side sessions of Orbit: child sessions' })
    const rows = within(list).getAllByRole('listitem')
    expect(rows[0]).toHaveTextContent('Orbit: collapsible Previous work')
    expect(within(list).getByText(/Last visited side session/).closest('li')).toHaveTextContent('Orbit: todo due dates')
    expect(screen.getByRole('button', { name: '1 side session' })).toHaveAttribute('aria-expanded', 'false')
  })

  it.each(['ui.sessionSidebar', 'ui.threadWidth'])('renders Home before the session preference %s arrives', async (key) => {
    const bridge = homeBridge()
    const delay = deferred()
    const get = bridge.settings.get
    bridge.settings.get = async (name) => {
      if (name === key) await delay.promise
      return get(name)
    }
    await renderHome(bridge)
    await act(async () => delay.resolve())
    expect(homeBox()).toBeVisible()
  })

  it('keeps Settings open when a held reply changes the underlying session reference', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: { ...SETTLED, 'ui.selected': 'session:outside:o13' } })
    const emit = broadcasts(bridge)
    render(<App bridge={bridge} />)
    await screen.findByRole('heading', { name: 'Harbor: review gate' })
    await openSettingsSection('Appearance')
    await emit({ kind: 'thread', key: 'outside:o13', movedTo: { type: 'run', id: 'filed' } })
    expect(screen.getByRole('heading', { name: 'Appearance' })).toBeVisible()
    fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
    expect(await screen.findByRole('region', { name: 'Needs you' })).toBeVisible()
  })

  it('keeps the right sidebar closed across families and restart, then reopens it across families', async () => {
    const bridge = homeBridge()
    const read = vi.spyOn(bridge.settings, 'get')
    const write = vi.spyOn(bridge.settings, 'set')
    const first = 'Harbor: review gate'
    const second = 'Orbit: approval signal'
    const panel = () => screen.queryByRole('complementary', { name: /^Side sessions/ })
    const show = () => screen.findByRole('button', { name: /^Show side sessions/ })
    const openFamily = async (name: string) => {
      fireEvent.click(screen.getByRole('button', { name: `Open ${name}` }))
      await screen.findByRole('heading', { name, level: 1 })
    }
    const { unmount } = render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Needs you' })
    await openFamily(first)
    fireEvent.click(await screen.findByRole('button', { name: /^Hide side sessions/ }))
    expect(await show()).toHaveFocus()
    await backHome()
    await openFamily(second)
    await show()
    expect(panel()).toBeNull()
    await backHome()
    await openFamily(first)
    await show()
    expect(panel()).toBeNull()
    expect(read.mock.calls.filter(([key]) => key === 'ui.sessionSidebar')).toHaveLength(1)

    const saved = await bridge.settings.get('ui.sessionSidebar')
    expect(saved).toBe('off')
    unmount()
    const restarted = createFixtureBridge({
      ...sampleSeed(),
      settings: { ...SETTLED, 'ui.selected': 'session:outside:o13', 'ui.sessionSidebar': saved ?? '' },
    })
    const startup = deferred()
    const get = restarted.settings.get
    restarted.settings.get = async (key) => {
      if (key === 'ui.sessionSidebar') await startup.promise
      return get(key)
    }
    const subagents = restarted.sessions.subagents
    restarted.sessions.subagents = async (ref) => {
      const agents = await subagents(ref)
      return ref.id === 'o16' && agents ? agents.map((agent) => ({ ...agent, status: 'finished' })) : agents
    }
    await act(async () => { render(<App bridge={restarted} />) })
    expect(panel()).toBeNull()
    await act(async () => startup.resolve())
    await screen.findByRole('heading', { name: first, level: 1 })
    fireEvent.click(await show())
    expect(panel()).toBeVisible()
    expect(await restarted.settings.get('ui.sessionSidebar')).toBe('on')
    await backHome()
    await openFamily(second)
    expect(panel()).toBeVisible()
    // An explicit reopen also applies where finished subagents alone would leave the list collapsed by default.
    await backHome()
    await openFamily('Orbit: agents tab gate')
    expect(await screen.findByRole('complementary', { name: 'Subagents' })).toBeVisible()
    expect(write.mock.calls.filter(([key]) => key === 'ui.sessionSidebar')).toEqual([['ui.sessionSidebar', 'off']])
  })

  it('restores the right sidebar and reports a failed preference write', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: { ...SETTLED, 'ui.selected': 'session:outside:o14' } })
    const set = bridge.settings.set
    bridge.settings.set = async (key, value) => {
      if (key === 'ui.sessionSidebar') throw new Error('Settings are locked')
      return set(key, value)
    }
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Hide side sessions/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: Settings are locked')
    expect(screen.getByRole('complementary', { name: /^Side sessions/ })).toBeVisible()
  })

  it("each session's reply box keeps its own unsent text across the card's sessions, another card and another page", async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: SETTLED })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    const replyBox = () => within(screen.getByRole('main')).findByRole('combobox', { name: 'Message' })
    // The card's family panel: its top session pinned as "Session", its side sessions as rows.
    const sessionTab = (name: string) => {
      const panel = screen.getByRole('complementary', { name: /^Side sessions/ })
      return name === 'Orbit: child sessions' ? sessionRow(panel) : sideRow(panel, name)
    }
    const openCard = async (title: string) => {
      fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
      await screen.findByRole('region', { name: 'Needs you' })
      fireEvent.click(screen.getByRole('button', { name: `Open ${title}` }))
      await screen.findByRole('heading', { name: title, level: 1 })
    }

    // The card shows the side session waiting on Chad; its top session is pinned in the panel.
    await openCard('Orbit: approval signal')
    await waitFor(() => expect(sessionTab('Orbit: approval signal')).toHaveAttribute('aria-current', 'true'))
    fireEvent.change(await replyBox(), { target: { value: 'Reply to the side session' } })
    // Another session on the card: its own box, empty, then its own text.
    fireEvent.click(sessionTab('Orbit: child sessions'))
    await waitFor(() => expect(sessionTab('Orbit: child sessions')).toHaveAttribute('aria-current', 'true'))
    expect(await replyBox()).toHaveValue('')
    fireEvent.change(await replyBox(), { target: { value: 'Reply to the top session' } })
    fireEvent.click(sessionTab('Orbit: approval signal'))
    await waitFor(() => expect(sessionTab('Orbit: approval signal')).toHaveAttribute('aria-current', 'true'))
    expect(await replyBox()).toHaveValue('Reply to the side session')

    // Another card's session starts empty; back on this card, the text is where it was.
    await openCard('Rename the billing webhook handlers')
    expect(await replyBox()).toHaveValue('')
    await openCard('Orbit: approval signal')
    expect(await replyBox()).toHaveValue('Reply to the side session')

    // Another page, and back to the card's top session.
    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    await screen.findByRole('heading', { name: 'Tasks' })
    await openCard('Orbit: approval signal')
    fireEvent.click(sessionTab('Orbit: child sessions'))
    await waitFor(() => expect(sessionTab('Orbit: child sessions')).toHaveAttribute('aria-current', 'true'))
    expect(await replyBox()).toHaveValue('Reply to the top session')
  })

  it("a prompt sent from Home is gone from its box after the new thread opens and Chad comes back", async () => {
    await renderHome()
    fireEvent.change(homeBox(), { target: { value: 'Draft the launch notes' } })
    fireEvent.keyDown(homeBox(), { key: 'Enter' })
    // The started session's thread opens in Home's place.
    await leftHome()
    await backHome()
    expect(homeBox()).toHaveValue('')
  })

  describe("Home's attached files", () => {
    const ASK = 'What is wrong in this screenshot?'
    /** The files in Home's attachment strip, by the label on each one's remove button. */
    const attached = () => attachedFiles(screen.getByRole('main'))
    /** Pastes the files into Home's box and waits until each one's tile shows. */
    async function attach(...files: File[]) {
      const before = attached().length
      pasteFiles(homeBox(), files)
      await waitFor(() => expect(attached()).toHaveLength(before + files.length))
    }
    const shot = () => new File(['shot-one'], 'shot.png', { type: 'image/png' })
    const report = () => new File(['%PDF-1.7 report'], 'report.pdf', { type: 'application/pdf' })
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('stay in the strip while a card, Agents or Tasks is open', async () => {
      await renderHome()
      fireEvent.change(homeBox(), { target: { value: ASK } })
      await attach(shot(), report())

      await openCard()
      // The card's own box has nothing attached.
      await within(screen.getByRole('main')).findByRole('combobox', { name: 'Message' })
      expect(attached()).toEqual([])
      await backHome()
      expect(attached()).toEqual(['Remove image 1', 'Remove report.pdf'])

      fireEvent.click(screen.getByRole('tab', { name: /^Agents/ }))
      await screen.findByRole('heading', { name: 'Agents' })
      await backHome()
      expect(attached()).toEqual(['Remove image 1', 'Remove report.pdf'])

      await viaTasks()
      expect(attached()).toEqual(['Remove image 1', 'Remove report.pdf'])
      expect(homeBox()).toHaveValue(ASK)
    })

    it('one removed before leaving stays removed', async () => {
      await renderHome()
      await attach(shot(), report())
      fireEvent.click(screen.getByRole('button', { name: 'Remove image 1' }))
      expect(attached()).toEqual(['Remove report.pdf'])

      await viaTasks()
      expect(attached()).toEqual(['Remove report.pdf'])
    })

    it('go with a send that opens its new thread, and none are left behind', async () => {
      const bridge = homeBridge()
      const start = vi.spyOn(bridge.sessions, 'start')
      await renderHome(bridge)
      fireEvent.change(homeBox(), { target: { value: ASK } })
      await attach(shot())
      // Attached before a trip away from Home: what comes back is what is sent.
      await viaTasks()
      await within(screen.getByRole('main')).findByRole('button', { name: /^Folder: / })

      fireEvent.keyDown(homeBox(), { key: 'Enter' })
      // The started session's thread opens in Home's place.
      await leftHome()
      expect(start).toHaveBeenCalledWith(expect.objectContaining({ text: ASK, images: [{ mediaType: 'image/png', data: btoa('shot-one') }] }))
      await backHome()
      expect(attached()).toEqual([])
      expect(homeBox()).toHaveValue('')
    })

    it('stay after a send that failed', async () => {
      const bridge = homeBridge()
      bridge.sessions.start = async () => {
        throw new Error('The session could not start')
      }
      await renderHome(bridge)
      fireEvent.change(homeBox(), { target: { value: ASK } })
      await attach(shot())
      fireEvent.keyDown(homeBox(), { key: 'Enter' })
      expect(await screen.findByText('The session could not start')).toBeInTheDocument()
      expect(attached()).toEqual(['Remove image 1'])

      await viaTasks()
      expect(attached()).toEqual(['Remove image 1'])
      expect(homeBox()).toHaveValue(ASK)
    })

    /**
     * Home with a start that waits to be let go: started sessions stay off screen, so Home still shows when it goes.
     * Sends a screenshot with ASK, then leaves for Tasks and comes back while the start is still out.
     */
    async function sendAndComeBack() {
      // Keep the real navigation and pending send, without rendering every sample card on both trips through Home.
      const bridge = createFixtureBridge({ agents: everyAgent('installed'), settings: { ...SETTLED, [OPEN_STARTED_KEY]: STAY } })
      const starting = deferred()
      const start = bridge.sessions.start
      const starts = vi.fn(async (input: Parameters<typeof start>[0]) => {
        await starting.promise
        return start(input)
      })
      bridge.sessions.start = starts
      await renderHome(bridge)
      fireEvent.change(homeBox(), { target: { value: ASK } })
      await attach(shot())
      fireEvent.keyDown(homeBox(), { key: 'Enter' })
      // Leave during the host start. Leaving during the folder check cancels that earlier step.
      await waitFor(() => expect(starts).toHaveBeenCalledTimes(1))
      await viaTasks()
      return { starts, go: () => act(async () => starting.resolve()) }
    }

    it('a send still going when Chad leaves Home and comes back cannot go twice, and clears the box once it goes', async () => {
      const { starts, go } = await sendAndComeBack()
      expect(attached()).toEqual(['Remove image 1'])
      fireEvent.keyDown(homeBox(), { key: 'Enter' })
      expect(starts).toHaveBeenCalledTimes(1)

      await go()
      await waitFor(() => expect(attached()).toEqual([]))
      expect(homeBox()).toHaveValue('')
      expect(starts).toHaveBeenCalledTimes(1)
    })

    it('words typed in the box Chad came back to while a send went stay once it goes', async () => {
      const { go } = await sendAndComeBack()
      fireEvent.change(homeBox(), { target: { value: 'And check the logs' } })
      await go()
      await waitFor(() => expect(attached()).toEqual([]))
      expect(homeBox()).toHaveValue('And check the logs')
    })

    it('files still being read when Chad leaves Home land in the box he comes back to, which waits for them', async () => {
      const bridge = homeBridge()
      const start = vi.spyOn(bridge.sessions, 'start')
      // Each read waits to be let go; the PDF's then fails.
      const held: { name: string; go(): void }[] = []
      const read = FileReader.prototype.readAsDataURL
      vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader, blob: Blob) {
        const name = (blob as File).name
        held.push({ name, go: () => (name === 'report.pdf' ? this.onerror?.(new ProgressEvent('error') as ProgressEvent<FileReader>) : read.call(this, blob)) })
      })
      await renderHome(bridge)
      fireEvent.change(homeBox(), { target: { value: ASK } })
      pasteFiles(homeBox(), [shot(), report()])
      expect(held.map((h) => h.name)).toEqual(['shot.png', 'report.pdf'])

      await viaTasks()
      // Still being read: no tile yet, and the message waits for them rather than going without them.
      expect(attached()).toEqual([])
      fireEvent.keyDown(homeBox(), { key: 'Enter' })
      expect(start).not.toHaveBeenCalled()

      act(() => held.forEach((h) => h.go()))
      await waitFor(() => expect(attached()).toEqual(['Remove image 1']))
      expect(within(screen.getByRole('main')).getByText('A file could not be read')).toBeInTheDocument()
      fireEvent.keyDown(homeBox(), { key: 'Enter' })
      await waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({ images: [{ mediaType: 'image/png', data: btoa('shot-one') }] })))
    })
  })

  it('shows the board at once while main is still launching, with its cards and no checking line', async () => {
    const bridge = homeBridge()
    // Main's launch never finishes here: the board's lists are all there is to show.
    launching(bridge)
    render(<App bridge={bridge} />)
    expect(await screen.findByRole('region', { name: 'Needs you' })).toBeInTheDocument()
    expect(within(screen.getByRole('main')).getByRole('listitem', { name: /Rename the billing webhook handlers/ })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /^Agents/ })).toBeInTheDocument()
    expect(screen.queryByText('Checking runs from last time')).not.toBeInTheDocument()
  })

  it('a stored view key that names no view opens the board, under Home, Plan, Agents, Tasks, Sites and Shifts', async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: { ...SETTLED, 'ui.selected': 'vendor' } })} />)
    expect(await screen.findByRole('region', { name: 'Needs you' })).toBeInTheDocument()
    const nav = screen.getByRole('tablist', { name: 'Navigation' })
    await waitFor(() => expect(within(nav).getAllByRole('tab').map((t) => t.textContent)).toEqual(['Home', 'Plan', expect.stringMatching(/^Agents\d*$/), expect.stringMatching(/^Tasks\d*$/), 'Sites', 'Shifts']))
    expect(within(nav).getByRole('tab', { name: 'Home' })).toHaveAttribute('aria-selected', 'true')
    const main = within(screen.getByRole('main'))
    expect(await main.findByRole('listitem', { name: 'Rebuild the pricing workbook model' })).toBeInTheDocument()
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

  it('a launch that fails says why over the board, whatever view was stored: nothing is being checked any more', async () => {
    const bridge = createFixtureBridge({ ...sampleSeed(), settings: { ...SETTLED, 'ui.selected': 'session:run:l1' } })
    const launch = launching(bridge)
    render(<App bridge={bridge} />)
    expect(await screen.findByText('Checking runs from last time')).toBeInTheDocument()
    await act(async () => launch.fail('Orbit could not check the runs from last time'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Orbit could not check the runs from last time')
    expect(screen.queryByText('Checking runs from last time')).not.toBeInTheDocument()
    // The board's lists did load, so the board shows under the error; not the session, whose thread was never read.
    expect(await screen.findByRole('region', { name: 'Needs you' })).toBeInTheDocument()
    expect(within(screen.getByRole('main')).getByRole('listitem', { name: /Rename the billing webhook handlers/ })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Rename the billing webhook handlers' })).not.toBeInTheDocument()
    expect(screen.getByRole('main').querySelector('[class*="checking"]')).toBeNull()
  })

  it('says nothing, with no empty line, in the moment before the stored view is read', async () => {
    const bridge = homeBridge()
    const get = bridge.settings.get.bind(bridge.settings)
    let arrive!: () => void
    const gate = new Promise<void>((r) => (arrive = r))
    bridge.settings.get = (key) => (key === 'ui.selected' ? gate.then(() => get(key)) : get(key))
    render(<App bridge={bridge} />)
    await act(async () => new Promise<void>((r) => setTimeout(r, 20)))
    expect(screen.queryByRole('region', { name: 'Needs you' })).not.toBeInTheDocument()
    expect(screen.getByRole('main').querySelector('[class*="checking"]')).toBeNull()
    await act(async () => arrive())
    expect(await screen.findByRole('region', { name: 'Needs you' })).toBeInTheDocument()
  })

  it("Tasks has its own prompt box; a task's play button puts its text there, after what is typed, and focuses it", async () => {
    await renderHome()
    fireEvent.change(homeBox(), { target: { value: 'Home draft' } })
    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    await screen.findByRole('heading', { name: 'Tasks' })
    // The new-session box docked at the bottom, not Tell Tasks' (which talks to the Tasks session, and is named so).
    const box = () => within(screen.getByRole('main')).getByRole('combobox', { name: 'Message' })
    // Its own draft: Home's text is not here.
    expect(box()).toHaveValue('')

    fireEvent.click(screen.getByRole('button', { name: 'Start a session on Follow up with Northwind' }))
    expect(box()).toHaveValue('Follow up with Northwind')
    await waitFor(() => expect(box()).toHaveFocus())
    // A second task goes after the first on a line of its own; the same task again adds nothing.
    fireEvent.click(screen.getByRole('button', { name: 'Start a session on Separate PR for the retry logic' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start a session on Follow up with Northwind' }))
    expect(box()).toHaveValue('Follow up with Northwind\n\nSeparate PR for the retry logic')

    // Text that only contains a task's text is not that task: it is added. What was typed keeps its leading indent.
    fireEvent.change(box(), { target: { value: '  Follow up with Northwind on pricing' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start a session on Follow up with Northwind' }))
    expect(box()).toHaveValue('  Follow up with Northwind on pricing\n\nFollow up with Northwind')
    fireEvent.change(box(), { target: { value: 'Follow up with Northwind\n\nSeparate PR for the retry logic' } })

    // Each box keeps its own draft across pages, in a box of its own: Tasks' is never Home's carried over.
    const tasksBox = box()
    await backHome()
    expect(homeBox()).not.toBe(tasksBox)
    expect(homeBox()).toHaveValue('Home draft')
    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    await screen.findByRole('heading', { name: 'Tasks' })
    expect(box()).toHaveValue('Follow up with Northwind\n\nSeparate PR for the retry logic')
  })

  it('opening Tasks and typing at once starts a todo with that character', async () => {
    render(<App bridge={homeBridge()} />)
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
    const JUNIPER = '/Users/example/work/juniper'
    const bridge = createFixtureBridge({
      ...sampleSeed(),
      settings: { ...SETTLED, 'composer.folder': JUNIPER },
      taskGroups: [{ id: 'tg-queue', name: 'Queue questions', folder: null, extraFolders: null, createdBy: 'chad', createdAt: '2026-11-30T10:00:00.000Z', boardGroupId: null }],
      todos: [todo({ id: 'q1', text: 'Ask Morgan about the queue', groupId: 'tg-queue' })],
    })
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('tab', { name: /Tasks/ }))
    const card = within(await screen.findByRole('listitem', { name: 'Queue questions' }))
    await act(async () => fireEvent.click(card.getByRole('button', { name: 'Screen and send' })))
    expect(await screen.findByRole('button', { name: 'Folder: juniper' })).toBeInTheDocument()
  })

  it('the Tasks tab tells the session, and shows a pause from main until Retry resumes it', async () => {
    const bridge = homeBridge()
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Needs you' })
    const tell = vi.spyOn(bridge.foryou, 'tell')
    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    const group = within(await screen.findByRole('group', { name: 'Tell Tasks' }))
    const box = group.getByRole('combobox', { name: 'Tell Tasks' })
    fireEvent.change(box, { target: { value: 'what is due today?' } })
    // Its files go with the message.
    pasteFiles(box, [new File(['shot-one'], 'shot.png', { type: 'image/png' })])
    await group.findByRole('button', { name: 'Remove image 1' })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(await screen.findByText(/^Noted/)).toBeInTheDocument()
    expect(tell).toHaveBeenCalledWith('what is due today?', [{ mediaType: 'image/png', data: btoa('shot-one') }])

    act(() => bridge.setForYouPaused('model overloaded'))
    expect(await screen.findByText('Tasks is paused: model overloaded.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByRole('group', { name: 'Tell Tasks' })
    expect(await bridge.foryou.status()).toEqual({ paused: null })
    await act(async () => undefined)
    expect(screen.queryByText(/Tasks is paused/)).not.toBeInTheDocument()
  })

  it('the settings page holds the Tasks group in its own section', async () => {
    render(<App bridge={homeBridge()} />)
    const panel = await openSettingsSection('Tasks')
    const group = within(panel).getByRole('group', { name: 'Tasks' })
    expect(within(group).getAllByRole('button').map((b) => b.getAttribute('aria-label')?.split(':')[0])).toEqual(['Mode', 'Provider', 'Model'])
  })

  it('Cmd+K still focuses Search while the bell list is open: the list is no modal', async () => {
    await renderHome()
    fireEvent.click(await screen.findByRole('button', { name: /^Notifications/ }))
    await screen.findByRole('group', { name: 'Notifications' })
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Search' })).toHaveFocus())
  })

  it('says so when the bridge is missing instead of crashing', () => {
    render(<App bridge={undefined} />)
    expect(screen.getByText('The Orbit bridge did not load. Restart the app.')).toBeInTheDocument()
  })
})

describe('App: Add to a shift from every box', () => {
  it('Home’s box adds its words to Night shift, and Open Shifts shows them waiting there', async () => {
    await renderHome()
    const main = () => within(screen.getByRole('main'))
    fireEvent.change(homeBox(), { target: { value: 'Audit the billing retries' } })
    fireEvent.click(main().getByRole('button', { name: 'Add to a shift' }))
    const added = await main().findByText(/^Added to Night shift in /)
    await waitFor(() => expect(homeBox()).toHaveValue(''))
    fireEvent.click(within(added.parentElement!).getByRole('button', { name: 'Open Shifts' }))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Shifts' })).toHaveAttribute('aria-selected', 'true'))
    expect(await main().findByText('Audit the billing retries')).toBeInTheDocument()
  })

  it('on Tasks, both its new-session box and Tell Tasks offer it, each named for its box, and Tell Tasks’ words go to Night shift', async () => {
    await renderHome()
    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    await screen.findByRole('heading', { name: 'Tasks' })
    const main = () => within(screen.getByRole('main'))
    expect(main().getByRole('button', { name: 'Add to a shift' })).toBeInTheDocument()
    const tell = main().getByRole('combobox', { name: 'Tell Tasks' })
    fireEvent.change(tell, { target: { value: 'Draft the March changelog' } })
    fireEvent.click(main().getByRole('button', { name: 'Add to a shift (Tell Tasks)' }))
    expect(await main().findByText(/^Added to Night shift in \S+/)).toBeInTheDocument()
    await waitFor(() => expect(tell).toHaveValue(''))
    fireEvent.click(screen.getByRole('tab', { name: 'Shifts' }))
    expect(await main().findByText('Draft the March changelog')).toBeInTheDocument()
  })
})

it('navigates to the exact session with its draft and branches from Home', async () => {
  await renderHome()
  const button = (name: string) => screen.getByRole('button', { name })
  expect(button('Navigate back')).toBeDisabled()
  await openCard()
  const box = await screen.findByRole('combobox', { name: 'Message' })
  fireEvent.change(box, { target: { value: 'unsent follow-up' } })
  const history = within(screen.getByRole('group', { name: 'Visit history' }))
  expect(history.getAllByRole('button')).toEqual([button('Navigate back'), button('Navigate forward')])
  fireEvent.click(button('Navigate back'))
  fireEvent.keyDown(window, { metaKey: true, altKey: true, code: 'BracketRight' })
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Message' })).toHaveValue('unsent follow-up'))
  fireEvent.click(button('Navigate back'))
  await screen.findByRole('region', { name: 'Needs you' })
  await viaTasks()
  expect(button('Navigate forward')).toBeDisabled()
})

it('clears a saved unread reminder made before the run gained its native session key', async () => {
  const bridge = createFixtureBridge({ ...sampleSeed(), settings: { ...SETTLED, 'ui.markedUnread': '["run:l1"]' } })
  await renderHome(bridge)
  fireEvent.click(await screen.findByRole('button', { name: 'Unread' }))
  await leftHome()
  await waitFor(async () => expect(await bridge.settings.get('ui.markedUnread')).toBe('[]'))
  await backHome()
  expect(screen.queryByText('Unread')).not.toBeInTheDocument()
})

it.each(['Disable', 'Remove'])('preserves both history directions when Settings uses %s on the current plugin', async (action) => {
  const bridge = homeBridge()
  const listeners = new Set<(event: ChangeEvent) => void>()
  const subscribe = bridge.onChange
  bridge.onChange = receive => {
    const off = subscribe(receive)
    listeners.add(receive)
    return () => { listeners.delete(receive); off() }
  }
  const plugin: InstalledPlugin = {
    source: { repositoryId: '31', ownerId: '73', pluginId: sample.id },
    publisher: 'fixture', repository: 'fixture/shortcut', url: 'https://github.com/fixture/shortcut',
    enabled: true, hasSavedConnectorData: false, rollbackVersion: null, manifest: sample as InstalledPlugin['manifest'],
  }
  let installed: InstalledPlugin | null = plugin
  bridge.plugins.list = async () => installed ? [installed] : []
  const updatePlugin = (source: string, next: InstalledPlugin | null) => {
    installed = next
    for (const receive of listeners) receive({ kind: 'plugins', source })
    return bridge.plugins.list()
  }
  bridge.plugins.setEnabled = (source, enabled) => updatePlugin(source, { ...plugin, enabled })
  bridge.plugins.remove = (source) => updatePlugin(source, null)
  await renderHome(bridge)
  const back = () => screen.getByRole('button', { name: 'Navigate back' })
  const forward = () => screen.getByRole('button', { name: 'Navigate forward' })
  fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
  await screen.findByRole('heading', { name: 'Tasks' })
  fireEvent.click(screen.getByRole('tab', { name: 'Shortcut' }))
  await screen.findByRole('region', { name: sample.name })
  fireEvent.click(screen.getByRole('tab', { name: /^Agents/ }))
  await screen.findByRole('heading', { name: 'Agents' })
  fireEvent.click(back())
  await screen.findByRole('region', { name: sample.name })
  expect(forward()).toBeEnabled()

  const panel = within(await openSettingsSection('Plugins'))
  if (action === 'Remove') fireEvent.click(await panel.findByRole('button', { name: /^Session shortcut/ }))
  fireEvent.click(await panel.findByRole('button', { name: action }))
  await waitFor(() => expect(screen.queryByRole('tab', { name: 'Shortcut' })).not.toBeInTheDocument())
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
  await screen.findByRole('region', { name: 'Needs you' })
  expect(forward()).toBeEnabled()
  fireEvent.click(back())
  await screen.findByRole('heading', { name: 'Tasks' })
  fireEvent.click(forward())
  await screen.findByRole('region', { name: 'Needs you' })
  fireEvent.click(forward())
  await screen.findByRole('heading', { name: 'Agents' })
  expect(forward()).toBeDisabled()

  fireEvent.click(back())
  await screen.findByRole('region', { name: 'Needs you' })
  fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
  await screen.findByRole('heading', { name: 'Tasks' })
  expect(forward()).toBeDisabled()
})
