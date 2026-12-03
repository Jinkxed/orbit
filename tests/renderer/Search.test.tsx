import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ArtifactVersion, Decision, SearchHit } from '../../src/shared/types'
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

function setup(hits?: SearchHit[], edit?: (s: FixtureSeed) => void) {
  const s = seed()
  edit?.(s)
  const bridge = createFixtureBridge(s)
  const search = vi.fn(hits ? async () => hits : bridge.search)
  bridge.search = search
  const setTabOpen = vi.spyOn(bridge.goals, 'setTabOpen')
  render(<App bridge={bridge} />)
  return { bridge, search, setTabOpen }
}

const openSearch = async () => {
  await screen.findByRole('tab', { name: 'Board' })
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
    await screen.findByRole('tab', { name: 'Board' })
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
    await screen.findByRole('tab', { name: 'Board' })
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
    const answers = new Map<string, (hits: SearchHit[]) => void>()
    const { search } = setup()
    search.mockImplementation((q: string) => new Promise<SearchHit[]>((resolve) => answers.set(q, resolve)))
    const hit = (text: string): SearchHit => ({ goalId: 'closed', kind: 'decision', refId: text, text })
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'cap' } })
    await waitFor(() => expect(answers.has('cap')).toBe(true))
    fireEvent.change(input, { target: { value: 'caps' } })
    await waitFor(() => expect(answers.has('caps')).toBe(true))
    answers.get('caps')!([hit('newer answer')])
    expect(await screen.findByRole('option', { name: /newer answer/ })).toBeInTheDocument()
    answers.get('cap')!([hit('older answer')])
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.queryByRole('option', { name: /older answer/ })).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: /newer answer/ })).toBeInTheDocument()
  })

  it('goal results for an older query stay drawn while the new answer comes, but enter cannot open one', async () => {
    const answers = new Map<string, (hits: SearchHit[]) => void>()
    const { search } = setup()
    search.mockImplementation((q: string) => new Promise<SearchHit[]>((resolve) => answers.set(q, resolve)))
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'cap' } })
    await waitFor(() => expect(answers.has('cap')).toBe(true))
    answers.get('cap')!([
      { goalId: 'closed', kind: 'decision', refId: 'd-cap', text: capDecision.text },
      { goalId: 'open', kind: 'goal', refId: 'open', text: 'Pricing model' },
    ])
    expect(await screen.findAllByRole('option')).toHaveLength(2)
    // Typed on: "cap"'s results stay in place (no jump), but they are not "capx"'s, so none is a choice.
    fireEvent.change(input, { target: { value: 'capx' } })
    const stale = screen.getAllByRole('option')
    expect(stale).toHaveLength(2)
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
    // "capx" answers: its results replace them, choosable.
    await waitFor(() => expect(answers.has('capx')).toBe(true))
    answers.get('capx')!([{ goalId: 'open', kind: 'goal', refId: 'open', text: 'Pricing model' }])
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
    await screen.findByRole('tab', { name: 'Board' })
    fireEvent.click(screen.getByRole('button', { name: 'New' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'New Goal' }))
    await screen.findByRole('dialog', { name: 'New goal' })
    // Not taken: the dialog keeps the key (a modal would pull focus back anyway, so focus alone proves nothing).
    expect(fireEvent.keyDown(window, { key: 'k', metaKey: true })).toBe(true)
    await new Promise((r) => setTimeout(r, 50))
    // The modal hides the page from the accessibility tree while it is open.
    expect(screen.getByRole('combobox', { name: 'Search', hidden: true })).not.toHaveFocus()
    expect(screen.getByRole('dialog', { name: 'New goal' })).toBeInTheDocument()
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

  it('lists matching sessions first, title matches before others, with folder and age', async () => {
    withSessions([{ goalId: 'open', kind: 'goal', refId: 'open', text: 'Pricing model' }])
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'login' } })
    const group = await screen.findByRole('group', { name: 'Sessions' })
    const names = within(group).getAllByRole('option').map((o) => o.textContent)
    // Both titled matches (the untitled one names itself by its first message) before the folder-only match.
    expect(names).toHaveLength(3)
    // The folder reads by its name, as the card shows it.
    // Minutes-old ages read the same whatever the clock or calendar day.
    expect(names[0]).toMatch(/^Anthropicwhy does login redirect twiceweb\dm ago$/)
    expect(names[1]).toMatch(/^AnthropicFix the login bugapp3\dm ago$/)
    expect(names[2]).toMatch(/^AnthropicOld pricing noteslogin-svc[A-Z][a-z]{2} \d+$/)
    // Sessions come before the goal groups, in one list (the goal group joins once the index answers).
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(4))
    const all = screen.getAllByRole('option')
    expect(all[3]).toHaveTextContent('Pricing modelGoal')
    expect(all[0]).toHaveAttribute('aria-selected', 'true')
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

  it('sessions still show when the goal search fails, with the failure', async () => {
    const { search } = withSessions()
    search.mockRejectedValue(new Error('Search index is busy'))
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'login bug' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Search index is busy')
    expect(screen.getByRole('option', { name: /Fix the login bug/ })).toBeInTheDocument()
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
  it('sessions show as typed and enter opens one without waiting for the goal search', async () => {
    const { search } = withSessions()
    // The goal index never answers.
    search.mockImplementation(() => new Promise<SearchHit[]>(() => {}))
    const input = await openSearch()
    fireEvent.change(input, { target: { value: 'login bug' } })
    expect(screen.getByRole('option', { name: /Fix the login bug/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(document.querySelector('[data-strip-title]')).toHaveTextContent('Fix the login bug'))
  })

  it('focusing the field again asks the goal index again for the text kept in it', async () => {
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
  const row = (id: string, title: string, minutes: number) =>
    outsideRow({ id, title, firstMessage: title, folder: '~/code', lastActivityAt: new Date(now - minutes * 60_000).toISOString() })

  it('the highlighted session stays highlighted, and is what Enter opens, when the list re-sorts under it', async () => {
    const onOpenSession = vi.fn()
    const props = { search: async () => [], goals: [], onSelect: vi.fn(), onOpenSession }
    const { rerender } = render(<SearchBar {...props} sessions={[row('a', 'alpha task', 1), row('b', 'beta task', 2)]} />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'task' } })
    await screen.findByRole('option', { name: /beta task/ })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getByRole('option', { name: /beta task/ })).toHaveAttribute('aria-selected', 'true')
    // Beta works on and becomes the newest: it moves to the top, and stays the highlighted one.
    rerender(<SearchBar {...props} sessions={[row('a', 'alpha task', 1), row('b', 'beta task', 0)]} />)
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('beta task')
    expect(screen.getByRole('option', { name: /beta task/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onOpenSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }))
  })

  it('the second Escape hands focus back to what had it before the field', () => {
    render(
      <>
        <textarea aria-label="Composer" />
        <SearchBar search={async () => []} goals={[]} sessions={[]} onSelect={vi.fn()} onOpenSession={vi.fn()} />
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
    render(<SearchBar search={async () => []} goals={[]} sessions={[]} onSelect={vi.fn()} onOpenSession={vi.fn()} />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    fireEvent.change(input, { target: { value: 'half typed' } })
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
    expect(input).toHaveValue('half typed')
  })
})
