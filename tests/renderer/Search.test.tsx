import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { sessionHit } from '../../src/shared/outside'
import type { ArtifactVersion, Decision, SearchHit, SearchResults, SessionHit } from '../../src/shared/types'
import { App } from '../../src/renderer/App'
import { SearchBar } from '../../src/renderer/search/Search'
import { createFixtureBridge } from '../../src/renderer/fixtures/goals.fixture'
import type { FixtureSeed } from '../../src/renderer/fixtures/goals.fixture'
import { goal, outsideRow, run } from './helpers'

const brief: ArtifactVersion = {
  id: 'v-brief',
  artifactId: 'a-brief',
  goalId: 'closed',
  path: '/orbit/projects/closed/notes/brief.md',
  sha256: 'sha',
  size: 10,
  runId: 'r-closed',
  recordedAt: '2026-11-25T10:00:00.000Z',
  changedSince: false,
}

const capDecision: Decision = {
  id: 'd-cap',
  goalId: 'closed',
  text: 'Liability cap stays at 12 months of fees',
  state: 'confirmed',
  madeBy: 'chad',
  sourceRunId: null,
  evidence: [],
  source: null,
  createdAt: '2026-11-25T10:00:00.000Z',
  updatedAt: '2026-11-25T10:00:00.000Z',
}

const seed = (): FixtureSeed => ({
  settings: { 'ui.layout': 'top', 'ui.selected': 'board' },
  goals: [
    goal({ id: 'open', title: 'Pricing model', tabPosition: 0 }),
    goal({ id: 'closed', title: 'Vendor contract review', tabPosition: 1, tabOpen: false, icon: 'shield' }),
  ],
  runs: [run({ id: 'r-closed', goalId: 'closed', provider: 'claude', folder: '/orbit/projects/closed' })],
  decisions: [capDecision],
  artifacts: [brief],
})

/** A search's answer with no tasks, sites or agents (SearchSections.test.tsx covers those). */
const noLists = { tasks: [], sites: [], agents: [] }

/** A search's answer with goal hits only. */
const goalHits = (hits: SearchHit[]): SearchResults => ({ ...noLists, sessions: [], hits })

/** With `hits`, the goal index answers those whatever the query; sessions still come from the bridge's own search. */
function setup(hits?: SearchHit[], edit?: (s: FixtureSeed) => void) {
  const s = seed()
  edit?.(s)
  const bridge = createFixtureBridge(s)
  const real = bridge.search
  const search = vi.fn(hits ? async (query: string): Promise<SearchResults> => ({ ...noLists, sessions: (await real(query)).sessions, hits }) : real)
  bridge.search = search
  const setTabOpen = vi.spyOn(bridge.goals, 'setTabOpen')
  render(<App bridge={bridge} />)
  return { bridge, search, setTabOpen }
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

describe('Search', () => {
  it('the field sits at the end of the pinned row with no pins, and cmd+k focuses it', async () => {
    setup()
    await screen.findByRole('tab', { name: 'Home' })
    const input = screen.getByRole('combobox', { name: 'Search' })
    expect(input).not.toHaveFocus()
    // No dialog and no separate search button: the field itself is search.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Search' })).not.toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    await waitFor(() => expect(input).toHaveFocus())
  })

  it('the field shows in the left layout too', async () => {
    setup(undefined, (s) => (s.settings!['ui.layout'] = 'left'))
    await screen.findByRole('tab', { name: 'Home' })
    expect(screen.getByRole('combobox', { name: 'Search' })).toBeInTheDocument()
  })

  it('debounces typing into one search for the final text', async () => {
    const { search } = setup()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'b' } })
    fireEvent.change(input, { target: { value: 'br' } })
    fireEvent.change(input, { target: { value: 'brief' } })
    await screen.findByRole('option', { name: /brief\.md/ })
    expect(search).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenCalledWith('brief')
  })

  it('groups results by goal with the kind and matched text, and marks done goals', async () => {
    setup([
      { goalId: 'closed', kind: 'decision', refId: 'd-cap', text: capDecision.text },
      { goalId: 'closed', kind: 'file', refId: 'a-brief', text: brief.path },
      { goalId: 'launch', kind: 'run', refId: 'r9', text: 'Draft the launch notes' },
    ], (s) => s.goals!.push(goal({ id: 'launch', title: 'Launch notes', tabPosition: 2, doneAt: '2026-11-25T12:00:00.000Z' })))
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'note' } })
    const vendor = await screen.findByRole('group', { name: 'Vendor contract review' })
    expect(within(vendor).getAllByRole('option').map((o) => o.textContent)).toEqual([
      `${capDecision.text}Decision`,
      // The folder reads relative to the goal's own folder.
      'brief.mdnotesFile',
    ])
    const launch = screen.getByRole('group', { name: 'Launch notes, done' })
    expect(within(launch).getByText('Done')).toBeInTheDocument()
    expect(within(launch).getByRole('option')).toHaveTextContent('Draft the launch notesRun')
  })

  it('selecting a file hit opens its closed goal and highlights the file', async () => {
    const { setTabOpen } = setup()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'brief' } })
    await screen.findByRole('option', { name: /brief\.md/ })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByRole('heading', { name: 'Vendor contract review' })).toBeInTheDocument()
    expect(setTabOpen).toHaveBeenCalledWith('closed', true)
    expect(screen.getByRole('tab', { name: 'Vendor contract review' })).toHaveAttribute('aria-selected', 'true')
    // Picking clears the field and leaves it, so the list is gone.
    expect(input).toHaveValue('')
    expect(input).not.toHaveFocus()
    expect(shownResults()).not.toBeInTheDocument()
    await waitFor(() =>
      expect(document.querySelector('[data-artifact-id="a-brief"]')).toHaveAttribute('data-flash'),
    )
  })

  it('arrow keys move the active result and enter opens a decision, highlighted', async () => {
    setup([
      { goalId: 'open', kind: 'goal', refId: 'open', text: 'Pricing model' },
      { goalId: 'closed', kind: 'decision', refId: 'd-cap', text: capDecision.text },
    ])
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'cap' } })
    const [first, second] = await screen.findAllByRole('option')
    expect(first).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(second).toHaveAttribute('aria-selected', 'true')
    expect(input).toHaveAttribute('aria-activedescendant', second!.id)
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(first).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByRole('heading', { name: 'Vendor contract review' })).toBeInTheDocument()
    await waitFor(() => expect(document.querySelector('[data-decision-id="d-cap"]')).toHaveAttribute('data-flash'))
  })

  it('enter opens the result shown as active when hits from different goals interleave', async () => {
    setup([
      { goalId: 'open', kind: 'goal', refId: 'open', text: 'Pricing model' },
      { goalId: 'closed', kind: 'decision', refId: 'd-cap', text: capDecision.text },
      { goalId: 'open', kind: 'run', refId: 'r-open', text: 'Price the cap' },
    ])
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'cap' } })
    await screen.findAllByRole('option')
    // Grouped by goal, the Vendor decision shows third, after both Pricing hits.
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Pricing modelGoal',
      'Price the capRun',
      `${capDecision.text}Decision`,
    ])
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getAllByRole('option')[2]).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByRole('heading', { name: 'Vendor contract review' })).toBeInTheDocument()
  })

  it('results render markup as text', async () => {
    const markup = '<img src=x onerror="window.pwned=1"><b>bold</b>'
    setup([{ goalId: 'closed', kind: 'decision', refId: 'd-cap', text: markup }], (s) => (s.goals![1]!.title = '<i>Vendor</i>'))
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'bold' } })
    const option = await screen.findByRole('option')
    expect(option).toHaveTextContent(markup)
    const list = screen.getByRole('listbox', { name: 'Results' })
    expect(within(list).getByText('<i>Vendor</i>')).toBeInTheDocument()
    expect(list.querySelector('img, b, i')).toBeNull()
  })

  it('says so when nothing matches, and shows a failed search', async () => {
    const { search } = setup([])
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'zzz' } })
    expect(await screen.findByText('No matches')).toBeInTheDocument()
    search.mockRejectedValueOnce(new Error('Search index is busy'))
    fireEvent.change(input, { target: { value: 'zzzz' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Search index is busy')
  })

  it('an older query answering after a newer one never replaces the newer results', async () => {
    const answers = new Map<string, (results: SearchResults) => void>()
    const { search } = setup()
    search.mockImplementation((q: string) => new Promise<SearchResults>((resolve) => answers.set(q, resolve)))
    const hit = (text: string): SearchHit => ({ goalId: 'closed', kind: 'decision', refId: text, text })
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'cap' } })
    await waitFor(() => expect(answers.has('cap')).toBe(true))
    fireEvent.change(input, { target: { value: 'caps' } })
    await waitFor(() => expect(answers.has('caps')).toBe(true))
    answers.get('caps')!(goalHits([hit('newer answer')]))
    expect(await screen.findByRole('option', { name: /newer answer/ })).toBeInTheDocument()
    answers.get('cap')!(goalHits([hit('older answer')]))
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.queryByRole('option', { name: /older answer/ })).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: /newer answer/ })).toBeInTheDocument()
  })

  it('results for an older query stay drawn while the new answer comes, sessions too, but enter cannot open one', async () => {
    const answers = new Map<string, (results: SearchResults) => void>()
    const capSession = outsideRow({ id: 's-cap', title: 'Cap table session', firstMessage: 'm' })
    const { search } = setup(undefined, (s) => (s.outside = [capSession]))
    search.mockImplementation((q: string) => new Promise<SearchResults>((resolve) => answers.set(q, resolve)))
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'cap' } })
    await waitFor(() => expect(answers.has('cap')).toBe(true))
    answers.get('cap')!({
      ...noLists,
      sessions: [sessionHit(capSession)],
      hits: [
        { goalId: 'closed', kind: 'decision', refId: 'd-cap', text: capDecision.text },
        { goalId: 'open', kind: 'goal', refId: 'open', text: 'Pricing model' },
      ],
    })
    expect(await screen.findAllByRole('option')).toHaveLength(3)
    // Typed on: "cap"'s results stay in place (no jump), but they are not "capx"'s, so none is a choice.
    fireEvent.change(input, { target: { value: 'capx' } })
    const stale = screen.getAllByRole('option')
    expect(stale).toHaveLength(3)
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
    expect(screen.queryByRole('heading', { name: 'Vendor contract review' })).not.toBeInTheDocument()
    // The stale session was no choice either: no thread opened.
    expect(document.querySelector('[data-strip-title]')).toBeNull()
    // "capx" answers: its results replace them, choosable.
    await waitFor(() => expect(answers.has('capx')).toBe(true))
    answers.get('capx')!(goalHits([{ goalId: 'open', kind: 'goal', refId: 'open', text: 'Pricing model' }]))
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1))
    expect(screen.getByRole('option')).not.toHaveAttribute('aria-disabled')
    expect(screen.getByRole('option')).toHaveAttribute('aria-selected', 'true')
  })

  it('enter while an input method is composing does not open a result', async () => {
    setup()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'brief' } })
    await screen.findByRole('option', { name: /brief\.md/ })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    await new Promise((r) => setTimeout(r, 50))
    expect(input).toHaveValue('brief')
    expect(screen.queryByRole('heading', { name: 'Vendor contract review' })).not.toBeInTheDocument()
  })

  it('cmd+k does nothing while another dialog is open', async () => {
    setup()
    await screen.findByRole('tab', { name: 'Home' })
    fireEvent.contextMenu(screen.getByRole('tab', { name: /Pricing model/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit icon and color' }))
    await screen.findByRole('dialog', { name: 'Edit goal' })
    // Not taken: the dialog keeps the key (a modal would pull focus back anyway, so focus alone proves nothing).
    expect(fireEvent.keyDown(window, { key: 'k', metaKey: true })).toBe(true)
    await new Promise((r) => setTimeout(r, 50))
    // The modal hides the page from the accessibility tree while it is open.
    expect(screen.getByRole('combobox', { name: 'Search', hidden: true })).not.toHaveFocus()
    expect(screen.getByRole('dialog', { name: 'Edit goal' })).toBeInTheDocument()
  })

  it('escape clears the field, then leaves it', async () => {
    setup()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'brief' } })
    await screen.findByRole('option', { name: /brief\.md/ })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input).toHaveValue('')
    expect(shownResults()).not.toBeInTheDocument()
    expect(input).toHaveFocus()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input).not.toHaveFocus()
  })

  it('the list hides when the field loses focus and comes back on focus', async () => {
    setup()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'brief' } })
    await screen.findByRole('option', { name: /brief\.md/ })
    fireEvent.blur(input)
    expect(shownResults()).not.toBeInTheDocument()
    fireEvent.focus(input)
    expect(screen.getByRole('option', { name: /brief\.md/ })).toBeInTheDocument()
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
  const withSessions = (hits: SearchHit[] = []) =>
    setup(hits, (s) => {
      s.outside = sessions()
    })

  it('lists the sessions the search returns first, in its order, with folder and age', async () => {
    const [login, untitled, old] = sessions()
    const { search } = withSessions()
    // As main ranks them: both titled matches (the untitled one names itself by its first message) before the folder-only match.
    search.mockResolvedValue({
      ...noLists,
      sessions: [untitled!, login!, old!].map(sessionHit),
      hits: [{ goalId: 'open', kind: 'goal', refId: 'open', text: 'Pricing model' }],
    })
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
    // Sessions come before the goal groups, in one list.
    const all = screen.getAllByRole('option')
    expect(all).toHaveLength(4)
    expect(all[3]).toHaveTextContent('Pricing modelGoal')
    expect(all[0]).toHaveAttribute('aria-selected', 'true')
    expect(search).toHaveBeenCalledWith('login')
  })

  it('finds sessions through the search call: by title, first message and folder, title matches first', async () => {
    withSessions([{ goalId: 'open', kind: 'goal', refId: 'open', text: 'Pricing model' }])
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
    await waitFor(() => expect(document.querySelector('[data-strip-title]')).toHaveTextContent('Fix the login bug'))
    expect(input).toHaveValue('')
  })

  it('enter opens the active session, including one gone off the board', async () => {
    withSessions()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'pricing notes' } })
    await screen.findByRole('option', { name: /Old pricing notes/ })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(document.querySelector('[data-strip-title]')).toHaveTextContent('Old pricing notes'))
  })

  it('a failed search shows the failure, and no session left over from an earlier answer is a choice', async () => {
    const { search } = withSessions()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'login bug' } })
    expect(await screen.findByRole('option', { name: /Fix the login bug/ })).toBeInTheDocument()
    // Sessions are part of the call's answer, so a failed call has none: only why it failed.
    search.mockRejectedValue(new Error('Search index is busy'))
    fireEvent.change(input, { target: { value: 'login bugs' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Search index is busy')
    expect(screen.queryByRole('option')).not.toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    await new Promise((r) => setTimeout(r, 50))
    expect(input).toHaveValue('login bugs')
    expect(document.querySelector('[data-strip-title]')).toBeNull()
  })

  it('when only the goal index fails, the sessions found still show and open, with what failed', async () => {
    const { search } = withSessions()
    search.mockResolvedValue({
      ...noLists,
      sessions: [sessionHit(sessions()[0]!)],
      hits: [],
      error: 'Goals, decisions, files and runs could not be searched: Search index is busy',
    })
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'login bug' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Goals, decisions, files and runs could not be searched: Search index is busy')
    // Not "No matches": there is one, and it is a choice.
    expect(screen.queryByText('No matches')).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: /Fix the login bug/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(document.querySelector('[data-strip-title]')).toHaveTextContent('Fix the login bug'))
  })

  it('when only the session index fails, the goal results still show, with what failed', async () => {
    const { search } = withSessions()
    search.mockResolvedValue({
      ...noLists,
      sessions: [],
      hits: [{ goalId: 'open', kind: 'goal', refId: 'open', text: 'Pricing model' }],
      error: 'Sessions could not be searched: Search index is busy',
    })
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'pricing' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Sessions could not be searched: Search index is busy')
    expect(screen.getByRole('option', { name: /Pricing model/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('group', { name: 'Sessions' })).not.toBeInTheDocument()
  })

  it('a session found before the field was left is no choice on coming back, until the search has been asked again', async () => {
    const { search } = withSessions()
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'login bug' } })
    expect(await screen.findByRole('option', { name: /Fix the login bug/ })).toHaveAttribute('aria-selected', 'true')
    // Away from the field the session is filed into a goal: it is no tracked session any more. The query stays.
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
    expect(input).toHaveValue('login bug')
    expect(document.querySelector('[data-strip-title]')).toBeNull()
    // Asked again, the search no longer has it.
    answer({ ...noLists, sessions: [], hits: [] })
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
    await waitFor(() => expect(document.querySelector('[data-strip-title]')).toHaveTextContent('Fix the login bug'))
  })

  it('a session title renders markup as text', async () => {
    setup([], (s) => {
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
    fireEvent.change(input, { target: { value: 'login bug' } })
    await waitFor(() => expect(search).toHaveBeenCalledWith('login bug'))
    // Not answered yet: no list, and Enter opens nothing.
    expect(shownResults()).not.toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input).toHaveValue('login bug')
    answer({ ...noLists, sessions: [sessionHit(sessions()[0]!)], hits: [] })
    expect(await screen.findByRole('option', { name: /Fix the login bug/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(document.querySelector('[data-strip-title]')).toHaveTextContent('Fix the login bug'))
  })

  it('a session and the goal-less run it became are one card, so one result: the run', async () => {
    setup([], (s) => {
      // The outside list has not reloaded since the session was continued in Orbit: both rows name the same provider session.
      s.outside = [outsideRow({ id: 's-twice', title: 'Twice-listed zebracorn', firstMessage: 'm', cardKey: 'claude:native-twice' })]
      s.runs!.push(run({ id: 'r-twice', goalId: null, provider: 'claude', nativeRef: 'native-twice', title: 'Twice-listed zebracorn', folder: '/Users/placeholder/code/zebra' }))
    })
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'zebracorn' } })
    expect(await screen.findAllByRole('option')).toHaveLength(1)
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(document.querySelector('[data-strip-title]')).toHaveTextContent('Twice-listed zebracorn'))
  })

  it('a goal-less run found by search opens its own thread', async () => {
    setup([], (s) => {
      s.runs!.push(run({ id: 'r-loose', goalId: null, provider: 'codex', title: 'Loose zebracorn run', folder: '/Users/placeholder/code/zebra' }))
    })
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'zebracorn' } })
    const option = await screen.findByRole('option', { name: /Loose zebracorn run/ })
    expect(option).toHaveTextContent(/^OpenAILoose zebracorn runzebra/)
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(document.querySelector('[data-strip-title]')).toHaveTextContent('Loose zebracorn run'))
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
  const now = Date.now()
  const hit = (id: string, title: string, minutes: number): SessionHit =>
    sessionHit(outsideRow({ id, title, firstMessage: title, folder: '~/code', lastActivityAt: new Date(now - minutes * 60_000).toISOString() }))
  const none = async (): Promise<SearchResults> => ({ ...noLists, sessions: [], hits: [] })

  it('the highlighted session stays highlighted, and is what Enter opens, when the list comes back re-sorted', async () => {
    const onOpenSession = vi.fn()
    const search = vi.fn(async (): Promise<SearchResults> => ({ ...noLists, sessions: [hit('a', 'alpha task', 1), hit('b', 'beta task', 2)], hits: [] }))
    render(<SearchBar today="2026-12-08" onLand={vi.fn()} search={search} goals={[]} onSelect={vi.fn()} onOpenSession={onOpenSession} />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'task' } })
    await screen.findByRole('option', { name: /beta task/ })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getByRole('option', { name: /beta task/ })).toHaveAttribute('aria-selected', 'true')
    // Beta works on and becomes the newest: asked again (the field was left and come back to), it is first, and stays the highlighted one.
    search.mockResolvedValue({ ...noLists, sessions: [hit('b', 'beta task', 0), hit('a', 'alpha task', 1)], hits: [] })
    fireEvent.blur(input)
    fireEvent.focus(input)
    await waitFor(() => expect(screen.getAllByRole('option')[0]).toHaveTextContent('beta task'))
    expect(screen.getByRole('option', { name: /beta task/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onOpenSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }))
  })

  it('a session result is drawn and opened from the search call alone: no board row, no first message', async () => {
    const onOpenSession = vi.fn()
    const found: SessionHit = { id: 'r-9', kind: 'run', provider: 'codex', title: 'Reconcile the ledger', folder: '~/work/ledger', activityAt: new Date(now - 5 * 60_000).toISOString() }
    const search = vi.fn(async (): Promise<SearchResults> => ({ ...noLists, sessions: [found], hits: [] }))
    render(<SearchBar today="2026-12-08" onLand={vi.fn()} search={search} goals={[]} onSelect={vi.fn()} onOpenSession={onOpenSession} />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'ledger' } })
    const option = await screen.findByRole('option', { name: /Reconcile the ledger/ })
    expect(option.textContent).toMatch(/^OpenAIReconcile the ledgerledger\dm ago$/)
    // The whole folder on hover.
    expect(within(option).getByText('ledger', { selector: '[title]' })).toHaveAttribute('title', '~/work/ledger')
    fireEvent.click(option)
    expect(onOpenSession).toHaveBeenCalledTimes(1)
    expect(onOpenSession).toHaveBeenCalledWith(found)
    expect(search).toHaveBeenCalledWith('ledger')
  })

  it('the second Escape hands focus back to what had it before the field', () => {
    render(
      <>
        <textarea aria-label="Composer" />
        <SearchBar today="2026-12-08" onLand={vi.fn()} search={none} goals={[]} onSelect={vi.fn()} onOpenSession={vi.fn()} />
      </>,
    )
    const composer = screen.getByRole('textbox', { name: 'Composer' })
    const input = screen.getByRole('combobox', { name: 'Search' })
    composer.focus()
    input.focus()
    fireEvent.change(input, { target: { value: 'x' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input).toHaveFocus()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(composer).toHaveFocus()
  })

  it('an Escape that belongs to an input method composition leaves the text alone', () => {
    render(<SearchBar today="2026-12-08" onLand={vi.fn()} search={none} goals={[]} onSelect={vi.fn()} onOpenSession={vi.fn()} />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    fireEvent.change(input, { target: { value: 'half typed' } })
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
    expect(input).toHaveValue('half typed')
  })
})
