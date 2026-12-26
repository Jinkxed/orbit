import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { sessionHit } from '../../src/shared/outside'
import type { SearchResults, SessionHit } from '../../src/shared/types'
import { App } from '../../src/renderer/App'
import { PATHS } from '../../src/renderer/board/brands'
import { requestOpenLink } from '../../src/renderer/links/LinkActions'
import { OpenLink } from '../../src/renderer/openExternal'
import { SearchBar } from '../../src/renderer/search/Search'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import type { FixtureSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { outsideRow, run } from './helpers'

vi.mock('../../src/renderer/links/LinkActions', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/renderer/links/LinkActions')>(),
  requestOpenLink: vi.fn(),
}))

// Search lists the newest first, so each row's activity is set: left to outsideRow's default (now, read per row), the two
// tied or split by whichever millisecond each was built in, and a loaded machine flipped their order.
const seed = (): FixtureSeed => ({
  settings: { 'ui.layout': 'top', 'ui.selected': 'board' },
  outside: [
    outsideRow({ id: 's-brief', title: 'Write the vendor brief', firstMessage: 'draft brief.md', folder: '~/code/vendor', lastActivityAt: '2026-12-01T10:05:00.000Z' }),
    outsideRow({ id: 's-cap', title: 'Liability cap review', firstMessage: 'check the cap', folder: '~/code/contracts', lastActivityAt: '2026-12-01T10:00:00.000Z' }),
  ],
  runs: [],
})

/** Search answering from the fixture's own session search, spied so a test can hold or fail it. */
function setup(edit?: (s: FixtureSeed) => void) {
  const s = seed()
  edit?.(s)
  const bridge = createFixtureBridge(s)
  const search = vi.fn(bridge.search)
  bridge.search = search
  render(<App bridge={bridge} />)
  return { bridge, search }
}

const openSearch = async () => {
  await screen.findByRole('tab', { name: 'Home' })
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  const input = screen.getByRole('combobox', { name: 'Search' })
  await waitFor(() => expect(input).toHaveFocus())
  return input
}

/** The results list, or null while it is hidden. */
const shownResults = () => screen.queryByRole('listbox', { name: 'Results' })

/** The current breadcrumb once a session's thread is open; null while none is. */
const openThread = () => document.querySelector('nav[aria-label="Breadcrumb"] [aria-current="page"]')

/** A search's answer with no tasks, sites or agents (SearchSections.test.tsx covers those). */
const noLists = { tasks: [], sites: [], agents: [] }

/** A search answer holding these sessions. */
const found = (...rows: ReturnType<typeof outsideRow>[]): SearchResults => ({ ...noLists, sessions: rows.map(sessionHit) })

describe('Search', () => {
  it('replaces the permanent field with one button and opens recent sessions on Command K', async () => {
    setup()
    expect(await screen.findByRole('button', { name: 'Search' })).toHaveAttribute('aria-keyshortcuts', 'Meta+K Control+K')
    expect(screen.queryByRole('combobox', { name: 'Search' })).toBeNull()
    await openSearch()
    expect(screen.getByRole('dialog', { name: 'Search Orbit' })).toBeInTheDocument()
    expect(await screen.findByRole('group', { name: 'Recent sessions' })).toHaveTextContent('Write the vendor brief')
  })

  it('opens from the icon in the left layout too', async () => {
    setup((s) => (s.settings!['ui.layout'] = 'left'))
    await screen.findByRole('navigation', { name: 'Main navigation' })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    expect(screen.getByRole('combobox', { name: 'Search' })).toHaveFocus()
  })

  it('debounces typing into one search for the final text', async () => {
    const { search } = setup()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'b' } })
    fireEvent.change(input, { target: { value: 'br' } })
    fireEvent.change(input, { target: { value: 'brief' } })
    await screen.findByRole('option', { name: /Write the vendor brief/ })
    expect(search).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenCalledWith('brief')
  })

  it('with only sessions matching, lists one Sessions group and no decision, file or run groups', async () => {
    setup()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'code' } })
    const list = await screen.findByRole('listbox', { name: 'Results' })
    await waitFor(() => expect(within(list).getAllByRole('option')).toHaveLength(2))
    expect(within(list).getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual(['Sessions'])
    const options = within(within(list).getByRole('group', { name: 'Sessions' })).getAllByRole('option')
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringMatching(/^AnthropicWrite the vendor briefvendor/),
      expect.stringMatching(/^AnthropicLiability cap reviewcontracts/),
    ])
    for (const kind of ['Decision', 'File', 'Run']) expect(within(list).queryByText(kind)).not.toBeInTheDocument()
  })

  it('arrow keys move the active result and enter opens that session', async () => {
    setup()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'code' } })
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(2))
    const [first, second] = screen.getAllByRole('option')
    expect(first).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(second).toHaveAttribute('aria-selected', 'true')
    expect(input).toHaveAttribute('aria-activedescendant', second!.id)
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(first).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(openThread()).toHaveTextContent('Liability cap review'))
    // Picking clears the field and leaves it, so the list is gone.
    expect(input).not.toBeInTheDocument()
    expect(input).not.toHaveFocus()
    expect(shownResults()).not.toBeInTheDocument()
  })

  it('says so when nothing matches, and shows a failed search', async () => {
    const { search } = setup()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'zzz' } })
    expect(await screen.findByText('No matches')).toBeInTheDocument()
    search.mockRejectedValueOnce(new Error('Search index is busy'))
    fireEvent.change(input, { target: { value: 'zzzz' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Search index is busy')
    expect(screen.queryByText('No matches')).not.toBeInTheDocument()
  })

  it('an older query answering after a newer one never replaces the newer results', async () => {
    const answers = new Map<string, (results: SearchResults) => void>()
    const { search } = setup()
    search.mockImplementation((q: string) => new Promise<SearchResults>((resolve) => answers.set(q, resolve)))
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'cap' } })
    await waitFor(() => expect(answers.has('cap')).toBe(true))
    fireEvent.change(input, { target: { value: 'caps' } })
    await waitFor(() => expect(answers.has('caps')).toBe(true))
    answers.get('caps')!(found(outsideRow({ id: 's-new', title: 'newer answer' })))
    expect(await screen.findByRole('option', { name: /newer answer/ })).toBeInTheDocument()
    answers.get('cap')!(found(outsideRow({ id: 's-old', title: 'older answer' })))
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.queryByRole('option', { name: /older answer/ })).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: /newer answer/ })).toBeInTheDocument()
  })

  it('results for an older query stay drawn while the new answer comes, but enter cannot open one', async () => {
    const answers = new Map<string, (results: SearchResults) => void>()
    const capSession = outsideRow({ id: 's-cap2', title: 'Cap table session', firstMessage: 'm' })
    const other = outsideRow({ id: 's-cap3', title: 'Cap follow-up', firstMessage: 'm' })
    const { search } = setup((s) => (s.outside = [capSession, other]))
    search.mockImplementation((q: string) => new Promise<SearchResults>((resolve) => answers.set(q, resolve)))
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'cap' } })
    await waitFor(() => expect(answers.has('cap')).toBe(true))
    answers.get('cap')!(found(capSession, other))
    expect(await screen.findAllByRole('option')).toHaveLength(2)
    // Typed on: "cap"'s results stay in place (no jump), but they are not "capx"'s, so none is a choice.
    fireEvent.change(input, { target: { value: 'capx' } })
    const stale = screen.getAllByRole('option')
    expect(stale).toHaveLength(2)
    expect(stale[0]).toHaveTextContent('Cap table session')
    for (const o of stale) expect(o).toHaveAttribute('aria-disabled', 'true')
    expect(input).not.toHaveAttribute('aria-activedescendant')
    // The list is still on screen, so the field says it is expanded.
    expect(input).toHaveAttribute('aria-expanded', 'true')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.click(stale[0]!)
    await new Promise((r) => setTimeout(r, 50))
    expect(input).toHaveValue('capx')
    // The stale session was no choice: no thread opened.
    expect(openThread()).toBeNull()
    // "capx" answers: its results replace them, choosable.
    await waitFor(() => expect(answers.has('capx')).toBe(true))
    answers.get('capx')!(found(other))
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1))
    expect(screen.getByRole('option')).not.toHaveAttribute('aria-disabled')
    expect(screen.getByRole('option')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('option')).toHaveTextContent('Cap follow-up')
  })

  it('enter while an input method is composing does not open a result', async () => {
    setup()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'brief' } })
    await screen.findByRole('option', { name: /Write the vendor brief/ })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    await new Promise((r) => setTimeout(r, 50))
    expect(input).toHaveValue('brief')
    expect(openThread()).toBeNull()
  })

  it('cmd+k does nothing while another dialog is open', async () => {
    setup()
    await screen.findByRole('tab', { name: 'Home' })
    // Another dialog (a rename, a preview) is open: it keeps the key.
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.appendChild(dialog)
    try {
      expect(fireEvent.keyDown(window, { key: 'k', metaKey: true })).toBe(true)
      await new Promise((r) => setTimeout(r, 50))
      expect(screen.queryByRole('combobox', { name: 'Search' })).toBeNull()
    } finally {
      dialog.remove()
    }
    // Closed, cmd+k is search's again.
    expect(fireEvent.keyDown(window, { key: 'k', metaKey: true })).toBe(false)
    expect(screen.getByRole('combobox', { name: 'Search' })).toHaveFocus()
  })

  it('Escape closes in one press and the next search starts fresh', async () => {
    setup()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'brief' } })
    await screen.findByRole('option', { name: /Write the vendor brief/ })
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
    expect(input).toHaveValue('brief')
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(await openSearch()).toHaveValue('')
  })

  it('the list hides when the field loses focus and comes back on focus', async () => {
    setup()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'brief' } })
    await screen.findByRole('option', { name: /Write the vendor brief/ })
    fireEvent.blur(input)
    expect(shownResults()).not.toBeInTheDocument()
    fireEvent.focus(input)
    expect(screen.getByRole('option', { name: /Write the vendor brief/ })).toBeInTheDocument()
  })
})

describe('Search: sessions', () => {
  const now = Date.now()
  const minutesAgo = (m: number) => new Date(now - m * 60_000).toISOString()
  const sessions = () => [
    outsideRow({ id: 's-login', title: 'Fix the login bug', firstMessage: 'users cannot sign in', folder: '~/code/app', lastActivityAt: minutesAgo(30) }),
    outsideRow({ id: 's-untitled', title: null, firstMessage: 'why does login redirect twice', folder: '~/code/web', lastActivityAt: minutesAgo(5) }),
    // Quiet for 60 days: off the board, still found.
    outsideRow({ id: 's-old', title: 'Old pricing notes', firstMessage: 'pricing', folder: '~/code/login-svc', lastActivityAt: minutesAgo(60 * 24 * 60) }),
    outsideRow({ id: 's-other', title: 'Unrelated', firstMessage: 'nothing here', folder: '~/docs', lastActivityAt: minutesAgo(120) }),
  ]
  const withSessions = () =>
    setup((s) => {
      s.outside = sessions()
    })

  it('cancels on hide, resumes once and stops the outstanding search on close', async () => {
    const bridge = createFixtureBridge(seed())
    const cancel = vi.fn(async () => true)
    bridge.cancelSearch = cancel
    const search = vi.fn(() => new Promise<SearchResults>(() => {}))
    bridge.search = search
    render(<App bridge={bridge} />)
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'copper' } })
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1))
    const state = vi.spyOn(document, 'visibilityState', 'get')
    onTestFinished(() => { state.mockRestore() })
    state.mockReturnValue('hidden')
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenCalledTimes(1)
    state.mockReturnValue('visible')
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await waitFor(() => expect(search).toHaveBeenCalledTimes(2))
    fireEvent.keyDown(input, { key: 'Escape' })
    await waitFor(() => expect(cancel).toHaveBeenCalledTimes(2))
  })

  it('explains partial coverage instead of reporting no matches during the first index fill', async () => {
    const { search } = withSessions()
    search.mockResolvedValue({ ...found(), indexingMessages: true })
    fireEvent.change(await openSearch(), { target: { value: 'press' } })
    expect(await screen.findByText(/Older messages are still being indexed/)).toBeVisible()
    expect(screen.queryByText('No matches')).toBeNull()
  })

  it('lists the sessions the search returns first, in its order, with folder and age', async () => {
    const [login, untitled, old] = sessions()
    const { search } = withSessions()
    // As main ranks them: both titled matches (the untitled one names itself by its first message) before the folder-only match.
    search.mockResolvedValue(found(untitled!, login!, old!))
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'login' } })
    const group = await screen.findByRole('group', { name: 'Sessions' })
    const names = within(group).getAllByRole('option').map((o) => o.textContent)
    expect(names).toHaveLength(3)
    // The folder reads by its name, as the card shows it.
    // Minutes-old ages read the same whatever the clock or calendar day.
    expect(names[0]).toMatch(/^Anthropicwhy does login redirect twiceweb\dm ago$/)
    expect(names[1]).toMatch(/^AnthropicFix the login bugapp3\dm ago$/)
    expect(names[2]).toMatch(/^AnthropicOld pricing noteslogin-svc[A-Z][a-z]{2} \d+$/)
    // Session results keep their order and precedence when the query also matches a capability.
    const all = screen.getAllByRole('option').map((o) => o.textContent)
    expect(all.slice(0, 3)).toEqual(names)
    expect(all.slice(3)).toEqual([
      expect.stringContaining('Check browser access'),
      expect.stringContaining('Choose providers and models'),
    ])
    expect(within(group).getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true')
    expect(search).toHaveBeenCalledWith('login')
  })

  it('finds sessions through the search call: by title, first message and folder, title matches first', async () => {
    withSessions()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'login' } })
    const group = await screen.findByRole('group', { name: 'Sessions' })
    expect(within(group).getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringMatching(/^Anthropicwhy does login redirect twice/),
      expect.stringMatching(/^AnthropicFix the login bug/),
      expect.stringMatching(/^AnthropicOld pricing notes/),
    ])
  })

  it('clicking a session opens its thread', async () => {
    withSessions()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'login bug' } })
    fireEvent.click(await screen.findByRole('option', { name: /Fix the login bug/ }))
    await waitFor(() => expect(openThread()).toHaveTextContent('Fix the login bug'))
    expect(input).not.toBeInTheDocument()
  })

  it('enter opens the active session, including one gone off the board', async () => {
    withSessions()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'pricing notes' } })
    await screen.findByRole('option', { name: /Old pricing notes/ })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(openThread()).toHaveTextContent('Old pricing notes'))
  })

  it('a failed search shows the failure, and no session left over from an earlier answer is a choice', async () => {
    const { search } = withSessions()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'bug' } })
    expect(await screen.findByRole('option', { name: /Fix the login bug/ })).toBeInTheDocument()
    // Sessions are part of the call's answer, so a failed call has none: only why it failed.
    search.mockRejectedValue(new Error('Search index is busy'))
    fireEvent.change(input, { target: { value: 'bugs' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Search index is busy')
    expect(screen.queryByRole('option')).not.toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    await new Promise((r) => setTimeout(r, 50))
    expect(input).toHaveValue('bugs')
    expect(openThread()).toBeNull()
  })

  it('when only another kind fails, the sessions found still show and open, with what failed', async () => {
    const { search } = withSessions()
    search.mockResolvedValue({
      ...noLists,
      sessions: [sessionHit(sessions()[0]!)],
      error: 'Tasks could not be searched: database is locked.',
    })
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'login bug' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Tasks could not be searched: database is locked.')
    // Not "No matches": there is one, and it is a choice.
    expect(screen.queryByText('No matches')).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: /Fix the login bug/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(openThread()).toHaveTextContent('Fix the login bug'))
  })

  it('when only the session index fails, the tasks found still show, with what failed', async () => {
    const { search } = withSessions()
    search.mockResolvedValue({
      ...noLists,
      sessions: [],
      tasks: [{ id: 't-pricing', text: 'Pricing follow-up', state: 'open', dueOn: null }],
      error: 'Sessions could not be searched: Search index is busy',
    })
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'pricing' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Sessions could not be searched: Search index is busy')
    expect(screen.getByRole('option', { name: /Pricing follow-up/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('group', { name: 'Sessions' })).not.toBeInTheDocument()
  })

  it('a session found before the field was left is no choice on coming back, until the search has been asked again', async () => {
    const { search } = withSessions()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'bug' } })
    expect(await screen.findByRole('option', { name: /Fix the login bug/ })).toHaveAttribute('aria-selected', 'true')
    // Away from the field the session is dismissed: it is no tracked session any more. The query stays.
    fireEvent.blur(input)
    let answer!: (results: SearchResults) => void
    search.mockImplementation(() => new Promise<SearchResults>((resolve) => (answer = resolve)))
    const askedBefore = search.mock.calls.length
    fireEvent.focus(input)
    // The answer held from before is drawn in place, but it is the old asking's: not a choice.
    const held = screen.getByRole('option', { name: /Fix the login bug/ })
    expect(held).toHaveAttribute('aria-disabled', 'true')
    expect(input).not.toHaveAttribute('aria-activedescendant')
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.click(held)
    await waitFor(() => expect(search.mock.calls.length).toBe(askedBefore + 1))
    expect(input).toHaveValue('bug')
    expect(openThread()).toBeNull()
    // Asked again, the search no longer has it.
    answer({ ...noLists, sessions: [] })
    expect(await screen.findByText('No matches')).toBeInTheDocument()
    expect(screen.queryByRole('option')).not.toBeInTheDocument()
  })

  it('a session still there when the search is asked again on coming back is a choice again', async () => {
    withSessions()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'login bug' } })
    await screen.findByRole('option', { name: /Fix the login bug/ })
    fireEvent.blur(input)
    fireEvent.focus(input)
    await waitFor(() => expect(screen.getByRole('option', { name: /Fix the login bug/ })).toHaveAttribute('aria-selected', 'true'))
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(openThread()).toHaveTextContent('Fix the login bug'))
  })

  it('a session title renders markup as text', async () => {
    setup((s) => {
      s.outside = [outsideRow({ id: 's-x', title: '<img src=x onerror="window.pwned=1">bold', firstMessage: 'm' })]
    })
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'bold' } })
    const option = await screen.findByRole('option')
    expect(option).toHaveTextContent('<img src=x onerror="window.pwned=1">bold')
    expect(option.querySelector('img')).toBeNull()
  })
  it('sessions come with the answer: nothing to open until it arrives, then enter opens the first', async () => {
    const { search } = withSessions()
    let answer!: (results: SearchResults) => void
    search.mockImplementation(() => new Promise<SearchResults>((resolve) => (answer = resolve)))
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'bug' } })
    await waitFor(() => expect(search).toHaveBeenCalledWith('bug'))
    // Not answered yet: no list, and Enter opens nothing.
    expect(shownResults()).not.toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input).toHaveValue('bug')
    answer(found(sessions()[0]!))
    expect(await screen.findByRole('option', { name: /Fix the login bug/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(openThread()).toHaveTextContent('Fix the login bug'))
  })

  it('a session and the run it became are one card, so one result: the run', async () => {
    setup((s) => {
      // The outside list has not reloaded since the session was continued in Orbit: both rows name the same provider session.
      s.outside = [outsideRow({ id: 's-twice', title: 'Twice-listed zebracorn', firstMessage: 'm', cardKey: 'claude:native-twice' })]
      s.runs!.push(run({ id: 'r-twice', provider: 'claude', nativeRef: 'native-twice', title: 'Twice-listed zebracorn', folder: '/Users/placeholder/code/zebra' }))
    })
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'zebracorn' } })
    expect(await screen.findAllByRole('option')).toHaveLength(1)
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(openThread()).toHaveTextContent('Twice-listed zebracorn'))
  })

  it('opens the recorded reply behind an excerpt, even when the title and folder did not match', async () => {
    vi.stubGlobal('CSS', { escape: (key: string) => key })
    onTestFinished(() => { vi.unstubAllGlobals() })
    setup(s => {
      s.runs = [run({ id: 'r-book', provider: 'claude', title: 'Check the draft' })]
      s.events = [{ runId: 'r-book', seq: 1, at: '2026-11-01T14:00:00Z',
        event: { type: 'message', role: 'assistant', final: true, text: 'Chapter four uses a **copper** plate.' } }]
    })
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'copper' } })
    const option = await screen.findByRole('option', { name: /Check the draft/ })
    expect(option).toHaveTextContent('Assistant · Chapter four uses a **copper** plate.')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(document.querySelector('[data-search-match]')).toHaveTextContent('Chapter four uses a copper plate.'))
  })

  it('a run found by search opens its own thread', async () => {
    setup((s) => {
      s.runs!.push(run({ id: 'r-zebra', provider: 'codex', title: 'Board zebracorn run', folder: '/Users/placeholder/code/zebra' }))
    })
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'zebracorn' } })
    const option = await screen.findByRole('option', { name: /Board zebracorn run/ })
    expect(option).toHaveTextContent(/^OpenAIBoard zebracorn runzebra/)
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(openThread()).toHaveTextContent('Board zebracorn run'))
  })

  it('focusing the field again asks again for the text kept in it', async () => {
    const { search } = withSessions()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'pricing' } })
    await waitFor(() => expect(search).toHaveBeenCalledWith('pricing'))
    const asked = search.mock.calls.length
    fireEvent.blur(input)
    fireEvent.focus(input)
    await waitFor(() => expect(search.mock.calls.length).toBe(asked + 1))
    expect(search).toHaveBeenLastCalledWith('pricing')
  })

  it('typing on after No matches shows no empty menu while the new answer is on its way', async () => {
    withSessions()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'zzzq' } })
    expect(await screen.findByText('No matches')).toBeInTheDocument()
    fireEvent.change(input, { target: { value: 'zzzqr' } })
    // Nothing drawn until the answer: no stale No matches, no empty list.
    expect(screen.queryByText('No matches')).not.toBeInTheDocument()
    expect(document.querySelector('[role="listbox"]')).toBeNull()
    expect(await screen.findByText('No matches')).toBeInTheDocument()
  })

  it('a press anywhere in the menu keeps the field focused, so the list stays open', async () => {
    withSessions()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'login' } })
    const group = await screen.findByRole('group', { name: 'Sessions' })
    // A group heading (like the list's scrollbar) is no result: its press must not take focus from the field.
    expect(fireEvent.mouseDown(within(group).getByText('Sessions'))).toBe(false)
    expect(fireEvent.mouseDown(screen.getByRole('listbox', { name: 'Results' }))).toBe(false)
  })
})

describe('SearchBar', () => {
  it('opens pasted Orbit URLs by Enter or pointer, using the existing session opener for session URLs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    const search = vi.fn(none)
    const openLink = vi.fn()
    const onLand = vi.fn()
    render(<OpenLink.Provider value={openLink}>
      <SearchBar today="2026-12-08" onLand={onLand} search={search} onOpenSession={vi.fn()} />
    </OpenLink.Provider>)
    const input = screen.getByRole('combobox')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: ' ORBIT://task/local-task ' } })
    expect(screen.getByRole('option', { name: /Open Orbit link/ })).toHaveTextContent('orbit://task/local-task')
    await act(() => vi.advanceTimersByTimeAsync(200))
    expect(search).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(requestOpenLink).toHaveBeenCalledExactlyOnceWith('orbit://task/local-task')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'orbit://session/claude/example-session' } })
    fireEvent.click(screen.getByRole('option', { name: /Open Orbit link/ }))
    expect(openLink).toHaveBeenCalledExactlyOnceWith('orbit://session/claude/example-session', null)
    expect(search).not.toHaveBeenCalled()
    expect(onLand).not.toHaveBeenCalled()
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'orbit://project/deferred' } })
    await act(() => vi.advanceTimersByTimeAsync(200))
    expect(screen.queryByRole('option', { name: /Open Orbit link/ })).not.toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(requestOpenLink).toHaveBeenCalledTimes(1)
  })

  const now = Date.now()
  const hit = (id: string, title: string, minutes: number): SessionHit =>
    sessionHit(outsideRow({ id, title, firstMessage: title, folder: '~/code', lastActivityAt: new Date(now - minutes * 60_000).toISOString() }))
  const none = async (): Promise<SearchResults> => ({ ...noLists, sessions: [] })

  it('keeps recent sessions under the pointer through activity and ranks them afresh on reopening', () => {
    const row = (id: string, minutes: number) => outsideRow({ id, title: id, lastActivityAt: new Date(now - minutes * 60_000).toISOString() })
    const initial = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta'].map((id, i) => row(id, i + 1))
    const onOpenSession = vi.fn()
    const bar = (rows: typeof initial) => (
      <SearchBar today="2026-12-08" boardRows={rows} onLand={vi.fn()} search={none} onOpenSession={onOpenSession} />
    )
    const view = render(bar(initial))
    fireEvent.focus(screen.getByRole('combobox'))
    const visible = () => screen.getAllByRole('option').map((o) => o.querySelector('[title]')?.getAttribute('title'))
    expect(visible()).toEqual(['Alpha', 'Beta', 'Gamma'])
    const target = screen.getAllByRole('option')[1]!
    fireEvent.mouseMove(target)
    fireEvent.mouseDown(target)
    // A session outside even the five scoped rows gets new output. Beta also works and gets renamed.
    const updated = [row('Zeta', 0), { ...row('Beta', 1.5), title: 'Beta updated' }, initial[0]!, ...initial.slice(2, 5)]
    view.rerender(bar(updated))
    expect(visible()).toEqual(['Alpha', 'Beta updated', 'Gamma'])
    expect(screen.getAllByRole('option')[1]).toBe(target)
    expect(target).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(target)
    expect(onOpenSession).toHaveBeenCalledWith(sessionHit(updated[1]!))
    view.unmount()
    render(bar(updated))
    fireEvent.focus(screen.getByRole('combobox'))
    expect(visible()).toEqual(['Zeta', 'Alpha', 'Beta updated'])
  })

  it('ranks recent sessions when they first appear after widening a different scope', () => {
    const initial = seed().outside!
    const bar = (rows: typeof initial) => (
      <SearchBar initialScope="tasks" today="2026-12-08" boardRows={rows} onLand={vi.fn()} search={none} onOpenSession={vi.fn()} />
    )
    const view = render(bar(initial))
    const input = screen.getByRole('combobox')
    fireEvent.focus(input)
    view.rerender(bar([initial[0]!, { ...initial[1]!, recordActivityAt: '2026-12-01T10:07:00.000Z' }]))
    fireEvent.keyDown(input, { key: 'Backspace' })
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('Liability cap review')
  })

  it('keeps a recent session in place when continued in Orbit and drops rows that disappear', () => {
    const onOpenSession = vi.fn()
    const initial = seed().outside!
    const bar = (rows: typeof initial) => (
      <SearchBar today="2026-12-08" boardRows={rows} onLand={vi.fn()} search={none} onOpenSession={onOpenSession} />
    )
    const view = render(bar(initial))
    const input = screen.getByRole('combobox')
    fireEvent.focus(input)
    fireEvent.click(screen.getByRole('button', { name: 'Search Sessions' }))
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    const selected = screen.getAllByRole('option')[1]!
    const continued = { ...initial[1]!, id: 'new-run', kind: 'run' as const, recordActivityAt: new Date(now).toISOString() }
    view.rerender(bar([continued, initial[0]!]))
    expect(screen.getAllByRole('option')[1]).toBe(selected)
    expect(selected).toHaveAttribute('aria-selected', 'true')
    expect(selected).toHaveTextContent('Liability cap review')
    view.rerender(bar([continued]))
    expect(screen.getByRole('option')).toHaveTextContent('Liability cap review')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onOpenSession).toHaveBeenCalledWith(sessionHit(continued))
  })

  it('keeps the selected row when a new run receives its native card key', () => {
    const first = outsideRow({ id: 'first', title: 'Current session' })
    const run = outsideRow({ kind: 'run', id: 'starting', cardKey: 'run:starting', title: 'Starting', lastActivityAt: new Date(now - 60_000).toISOString() })
    const onOpenSession = vi.fn()
    const bar = (row: typeof run) => (
      <SearchBar today="2026-12-08" boardRows={[row, first]} onLand={vi.fn()} search={none} onOpenSession={onOpenSession} />
    )
    const view = render(bar(run))
    const input = screen.getByRole('combobox')
    fireEvent.focus(input)
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    const selected = screen.getByRole('option', { selected: true })
    const active = { ...run, cardKey: 'claude:assigned', recordActivityAt: new Date(now + 60_000).toISOString() }
    view.rerender(bar(active))
    expect(screen.getAllByRole('option')[1]).toBe(selected)
    expect(selected).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onOpenSession).toHaveBeenCalledWith(sessionHit(active))
  })

  it('lists only the sessions the search returns, and picking one calls onOpenSession with it', async () => {
    const onOpenSession = vi.fn()
    const search = vi.fn(async (): Promise<SearchResults> => ({ ...noLists, sessions: [hit('a', 'alpha task', 1), hit('b', 'beta task', 2)] }))
    render(<SearchBar today="2026-12-08" onLand={vi.fn()} search={search} onOpenSession={onOpenSession} />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    expect(input).toHaveAttribute('title', 'Search sessions, tasks, sites and agents (Command K)')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'task' } })
    const list = await screen.findByRole('listbox', { name: 'Results' })
    expect(within(list).getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual(['Sessions'])
    expect(within(list).getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringMatching(/^Anthropicalpha taskcode/),
      expect.stringMatching(/^Anthropicbeta taskcode/),
    ])
    fireEvent.click(screen.getByRole('option', { name: /beta task/ }))
    expect(onOpenSession).toHaveBeenCalledTimes(1)
    expect(onOpenSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'b', kind: 'outside', title: 'beta task' }))
    // Picking clears the field.
    expect(input).toHaveValue('')
  })

  it('a search that rejects shows its error in the footer, with no results and nothing to open', async () => {
    const onOpenSession = vi.fn()
    const search = vi.fn(async (): Promise<SearchResults> => {
      throw new Error('Sessions could not be searched: the index is busy')
    })
    render(<SearchBar today="2026-12-08" onLand={vi.fn()} search={search} onOpenSession={onOpenSession} />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'task' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Sessions could not be searched: the index is busy')
    expect(screen.queryByRole('option')).not.toBeInTheDocument()
    expect(screen.queryByText('No matches')).not.toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onOpenSession).not.toHaveBeenCalled()
    expect(input).toHaveValue('task')
  })

  it('the highlighted session stays highlighted, and is what Enter opens, when the list comes back re-sorted', async () => {
    const onOpenSession = vi.fn()
    const search = vi.fn(async (): Promise<SearchResults> => ({ ...noLists, sessions: [hit('a', 'alpha task', 1), hit('b', 'beta task', 2)] }))
    render(<SearchBar today="2026-12-08" onLand={vi.fn()} search={search} onOpenSession={onOpenSession} />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'task' } })
    await screen.findByRole('option', { name: /beta task/ })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getByRole('option', { name: /beta task/ })).toHaveAttribute('aria-selected', 'true')
    // Beta works on and becomes the newest: asked again (the field was left and come back to), it is first, and stays the highlighted one.
    search.mockResolvedValue({ ...noLists, sessions: [hit('b', 'beta task', 0), hit('a', 'alpha task', 1)] })
    fireEvent.blur(input)
    fireEvent.focus(input)
    await waitFor(() => expect(screen.getAllByRole('option')[0]).toHaveTextContent('beta task'))
    expect(screen.getByRole('option', { name: /beta task/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onOpenSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }))
  })

  it('a session result is drawn and opened from the search call alone: no board row, no first message', async () => {
    const onOpenSession = vi.fn()
    const result: SessionHit = { id: 'r-9', kind: 'run', provider: 'codex', title: 'Reconcile the ledger', folder: '~/work/ledger', activityAt: new Date(now - 5 * 60_000).toISOString() }
    const search = vi.fn(async (): Promise<SearchResults> => ({ ...noLists, sessions: [result] }))
    render(<SearchBar today="2026-12-08" onLand={vi.fn()} search={search} onOpenSession={onOpenSession} />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'ledger' } })
    const option = await screen.findByRole('option', { name: /Reconcile the ledger/ })
    expect(option.textContent).toMatch(/^OpenAIReconcile the ledgerledger\dm ago$/)
    // The whole folder on hover.
    expect(within(option).getByText('ledger', { selector: '[title]' })).toHaveAttribute('title', '~/work/ledger')
    fireEvent.click(option)
    expect(onOpenSession).toHaveBeenCalledTimes(1)
    expect(onOpenSession).toHaveBeenCalledWith(result)
    expect(search).toHaveBeenCalledWith('ledger')
  })

  it("a result on OpenRouter's route carries OpenRouter's mark and name, not its provider's", async () => {
    const routed: SessionHit = { id: 'r-10', kind: 'run', provider: 'codex', route: 'openrouter', title: 'Route the ledger', folder: '~/work/ledger', activityAt: new Date(now - 5 * 60_000).toISOString() }
    const plain: SessionHit = { id: 'r-11', kind: 'run', provider: 'codex', title: 'Plain ledger', folder: '~/work/ledger', activityAt: new Date(now - 6 * 60_000).toISOString() }
    const search = vi.fn(async (): Promise<SearchResults> => ({ ...noLists, sessions: [routed, plain] }))
    render(<SearchBar today="2026-12-08" onLand={vi.fn()} search={search} onOpenSession={vi.fn()} />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'ledger' } })
    const option = await screen.findByRole('option', { name: /Route the ledger/ })
    expect(option.textContent).toMatch(/^OpenRouterRoute the ledger/)
    expect(option.querySelector('path')!.getAttribute('d')).toBe(PATHS.openrouter)
    const other = screen.getByRole('option', { name: /Plain ledger/ })
    expect(other.textContent).toMatch(/^OpenAIPlain ledger/)
    expect(other.querySelector('path')!.getAttribute('d')).toBe(PATHS.codex)
  })

  it('Escape restores the previous focus after a keyboard search', async () => {
    setup()
    const previous = await screen.findByRole('button', { name: 'Settings' })
    previous.focus()
    const input = await openSearch()
    fireEvent.keyDown(input, { key: 'Escape' })
    await waitFor(() => expect(previous).toHaveFocus())
  })

  it('an Escape that belongs to an input method composition leaves the text alone', () => {
    render(<SearchBar today="2026-12-08" onLand={vi.fn()} search={none} onOpenSession={vi.fn()} />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    fireEvent.change(input, { target: { value: 'half typed' } })
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
    expect(input).toHaveValue('half typed')
  })
})
