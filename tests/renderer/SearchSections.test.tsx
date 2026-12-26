import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import type { FixtureSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { SearchBar } from '../../src/renderer/search/Search'
import { SECTION_SHOWN } from '../../src/shared/search'
import type { SiteCollection } from '../../src/shared/siteCollections'
import type { Site } from '../../src/shared/sites'
import type { StandingAgent } from '../../src/shared/standing'
import type { SearchResults, SessionHit } from '../../src/shared/types'
import { todo } from './helpers'

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()

const site = (key: string, title: string, over: Partial<Site> = {}): Site => ({
  key,
  source: 'claude-artifacts',
  provider: 'claude',
  title,
  url: `https://claude.ai/artifact/${key}`,
  updatedAt: hoursAgo(2),
  session: null,
  ...over,
})

const acme: SiteCollection = {
  key: 'mcp:claude:acme:sites',
  identity: 'mcp-server:acme:sites',
  label: 'Acme Sites',
  via: 'claude',
  sites: [
    { key: 'mcp:claude:acme:sites:mine', id: 'mine', title: 'Atlas roadmap', url: 'https://acme.example/roadmap', updatedAt: hoursAgo(1), name: 'roadmap', mine: true, owner: null },
    { key: 'mcp:claude:acme:sites:dana', id: 'dana', title: 'Atlas pricing', url: 'https://acme.example/pricing', updatedAt: hoursAgo(3), name: 'pricing', mine: false, owner: 'Dana' },
  ],
  error: null,
  readAt: hoursAgo(1),
  hasMine: true,
  canChangeTitle: false,
  canChangeAddress: false,
  addressBreaksLinks: false,
}

const agent = (key: string, name: string): StandingAgent => ({
  key,
  name,
  provider: 'claude',
  source: 'claude-desktop',
  schedule: '0 9 * * *',
  enabled: true,
  state: 'scheduled',
  lastRun: null,
  nextRunAt: null,
  runs: [],
  opens: true,
  freshness: { kind: 'live' },
})

const seed = (): FixtureSeed => ({
  settings: { 'ui.layout': 'top', 'ui.selected': 'board' },
  todos: [
    todo({ id: 't-open', text: 'Atlas launch checklist', createdAt: hoursAgo(5) }),
    todo({ id: 't-done', text: 'Atlas kickoff notes', state: 'done', createdAt: hoursAgo(30), closedAt: hoursAgo(1), closedBy: 'chad' }),
  ],
  sites: {
    sites: [site('claude-artifacts:brief', 'Atlas brief'), site('chatgpt-sites:faq', 'Atlas FAQ', { source: 'chatgpt-sites', provider: 'codex', url: 'https://faq.team.chatgpt.site' })],
    problems: [],
    collections: [acme],
    collectionProblems: [],
  },
  standing: { agents: [agent('claude-desktop:atlas', 'Atlas weekly digest'), agent('claude-desktop:other', 'Inbox sweep')], problems: [] },
})

function setup(edit?: (s: FixtureSeed) => void) {
  const s = seed()
  edit?.(s)
  const bridge = createFixtureBridge(s)
  render(<App bridge={bridge} />)
  return bridge
}

async function searchFor(text: string) {
  await screen.findByRole('tab', { name: 'Home' })
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  const input = screen.getByRole('combobox', { name: 'Search' })
  await waitFor(() => expect(input).toHaveFocus())
  fireEvent.change(input, { target: { value: text } })
  await screen.findByRole('listbox', { name: 'Results' })
  return input
}

const results = () => screen.getByRole('listbox', { name: 'Results' })
const sectionNames = () => within(results()).getAllByRole('group').map((g) => g.getAttribute('aria-label'))
const optionsIn = (section: string) =>
  within(within(results()).getByRole('group', { name: section }))
    .getAllByRole('option')
    .map((o) => o.textContent)

afterEach(() => localStorage.clear())

describe('Search: sections', () => {
  it('narrows by heading, widens without retyping, and clears a scope only on an empty Backspace', async () => {
    setup()
    const input = await searchFor('atlas')
    fireEvent.click(screen.getByRole('button', { name: 'Search Sites' }))
    expect(input).toHaveValue('atlas')
    expect(sectionNames()).toEqual(['Sites'])
    fireEvent.keyDown(input, { key: 'Backspace' })
    expect(sectionNames()).toEqual(['Sites'])
    fireEvent.click(screen.getByRole('button', { name: 'Search all of Orbit' }))
    expect(input).toHaveValue('atlas')
    expect(sectionNames()).toEqual(['Tasks', 'Sites', 'Agents'])
    fireEvent.click(screen.getByRole('button', { name: 'Search Agents' }))
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.keyDown(input, { key: 'Backspace' })
    expect(screen.queryByRole('button', { name: /Remove scope/ })).toBeNull()
    expect(input).toHaveFocus()
  })

  it('uses the global header search on Sites and can narrow it to just sites', async () => {
    setup()
    fireEvent.click(await screen.findByRole('tab', { name: 'Sites' }))
    await screen.findByRole('navigation', { name: 'Breadcrumb' })
    expect(screen.queryByRole('button', { name: 'Search Sites' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    const input = screen.getByRole('combobox', { name: 'Search' })
    fireEvent.change(input, { target: { value: 'atlas' } })
    await waitFor(() => expect(sectionNames()).toEqual(['Tasks', 'Sites', 'Agents']))
    fireEvent.click(screen.getByRole('button', { name: 'Search Sites' }))
    expect(sectionNames()).toEqual(['Sites'])
    fireEvent.keyDown(input, { key: 'k', metaKey: true })
    expect(input).toHaveValue('atlas')
    expect(sectionNames()).toEqual(['Tasks', 'Sites', 'Agents'])
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each(['Tasks', 'Agents'])('opens a scoped palette from %s, with Command K widening the search', async (title) => {
    setup()
    fireEvent.click(await screen.findByRole('tab', { name: new RegExp(title) }))
    fireEvent.click(await screen.findByRole('button', { name: `Search ${title}` }))
    const input = screen.getByRole('combobox', { name: 'Search' })
    fireEvent.change(input, { target: { value: 'atlas' } })
    await waitFor(() => expect(sectionNames()).toEqual([title]))
    fireEvent.keyDown(input, { key: 'k', metaKey: true })
    expect(input).toHaveValue('atlas')
    expect(sectionNames()).toEqual(['Tasks', 'Sites', 'Agents'])
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('sections the results Sessions, Tasks, Sites, Agents, each listing its own kind', async () => {
    setup()
    await searchFor('atlas')
    await waitFor(() => expect(sectionNames()).toEqual(['Tasks', 'Sites', 'Agents']))
    expect(optionsIn('Tasks')).toEqual([expect.stringContaining('Atlas launch checklist'), expect.stringMatching(/Atlas kickoff notes.*Done/)])
    // Collection sites first, then the sources', each with where it is listed.
    expect(optionsIn('Sites')).toEqual([
      expect.stringMatching(/Atlas roadmap.*Acme Sites/),
      expect.stringMatching(/Atlas pricing.*Acme Sites/),
      expect.stringMatching(/Atlas brief.*Claude artifacts/),
      expect.stringMatching(/Atlas FAQ.*ChatGPT Sites/),
    ])
    expect(optionsIn('Agents')).toEqual([expect.stringContaining('Atlas weekly digest')])
    expect(optionsIn('Agents')[0]).toContain('Claude scheduled tasks')
  })

  it('returns typing to quick add when picking a result on Tasks', async () => {
    setup()
    fireEvent.click(await screen.findByRole('tab', { name: /^Tasks/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Search Tasks' }))
    const input = screen.getByRole('combobox', { name: 'Search' })
    fireEvent.change(input, { target: { value: 'checklist' } })
    await screen.findByRole('option', { name: /Atlas launch checklist/ })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(screen.getByRole('listitem', { name: 'Atlas launch checklist' })).toHaveAttribute('data-flash'))
    fireEvent.keyDown(document.activeElement!, { key: 'a' })
    expect(screen.getByLabelText('New todo')).toHaveFocus()
  })

  it('a task picked opens the Tasks tab and flashes its row', async () => {
    setup()
    await searchFor('checklist')
    fireEvent.click(await within(results()).findByRole('option', { name: /Atlas launch checklist/ }))
    expect(await screen.findByRole('heading', { name: 'Tasks' })).toBeInTheDocument()
    const row = screen.getByRole('listitem', { name: 'Atlas launch checklist' })
    await waitFor(() => expect(row).toHaveAttribute('data-flash'))
  })

  it('a done task picked opens Done this week, collapsed until then, and flashes it there', async () => {
    setup()
    await searchFor('kickoff')
    fireEvent.click(await within(results()).findByRole('option', { name: /Atlas kickoff notes/ }))
    expect(await screen.findByRole('heading', { name: 'Tasks' })).toBeInTheDocument()
    const row = await screen.findByRole('listitem', { name: 'Atlas kickoff notes' })
    await waitFor(() => expect(row).toHaveAttribute('data-flash'))
  })

  it('a site picked opens Sites with every host shown again, and flashes its row', async () => {
    // The host filter on Codex would hide a Claude artifact.
    localStorage.setItem('orbit.board.host', 'codex')
    setup()
    await searchFor('brief')
    fireEvent.click(await within(results()).findByRole('option', { name: /Atlas brief/ }))
    expect(await screen.findByRole('heading', { name: 'Sites' })).toBeInTheDocument()
    const row = await screen.findByRole('listitem', { name: 'Atlas brief' })
    await waitFor(() => expect(row).toHaveAttribute('data-flash'))
  })

  it('a site the host filter shows keeps the filter on', async () => {
    localStorage.setItem('orbit.board.host', 'codex')
    setup()
    await searchFor('faq')
    fireEvent.click(await within(results()).findByRole('option', { name: /Atlas FAQ/ }))
    const row = await screen.findByRole('listitem', { name: 'Atlas FAQ' })
    await waitFor(() => expect(row).toHaveAttribute('data-flash'))
    expect(localStorage.getItem('orbit.board.host')).toBe('codex')
    // The Claude artifact stays filtered out.
    expect(screen.queryByRole('listitem', { name: 'Atlas brief' })).toBeNull()
  })

  it("a collection site Mine hides switches its section to Everyone, and flashes it", async () => {
    setup()
    await searchFor('pricing')
    fireEvent.click(await within(results()).findByRole('option', { name: /Atlas pricing/ }))
    const section = await screen.findByRole('region', { name: 'Acme Sites' })
    const row = await within(section).findByRole('listitem', { name: 'Atlas pricing' })
    await waitFor(() => expect(row).toHaveAttribute('data-flash'))
    expect(within(section).getByRole('radio', { name: 'Everyone' })).toBeChecked()
  })

  it('an agent picked opens Agents and flashes its row', async () => {
    setup()
    await searchFor('digest')
    fireEvent.click(await within(results()).findByRole('option', { name: /Atlas weekly digest/ }))
    expect(await screen.findByRole('heading', { name: 'Agents' })).toBeInTheDocument()
    const row = await screen.findByRole('listitem', { name: 'Atlas weekly digest' })
    await waitFor(() => expect(row).toHaveAttribute('data-flash'))
  })

  it('a landing its tab never made (its list still unread when Chad left) does not jump on a later visit', async () => {
    const bridge = setup()
    const real = bridge.standing.list
    let release = () => {}
    vi.spyOn(bridge.standing, 'list').mockImplementation(() => new Promise((resolve) => (release = () => void real().then(resolve))))
    await searchFor('digest')
    fireEvent.click(await within(results()).findByRole('option', { name: /Atlas weekly digest/ }))
    expect(await screen.findByRole('heading', { name: 'Agents' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Agents' })).toBeNull())
    release()
    vi.mocked(bridge.standing.list).mockImplementation(real)
    fireEvent.click(screen.getByRole('tab', { name: /^Agents/ }))
    await screen.findByRole('listitem', { name: 'Atlas weekly digest' })
    expect(document.querySelector('[data-flash]')).toBeNull()
  })

  it('a site no longer listed when its tab reads lands nowhere', async () => {
    const bridge = setup()
    await searchFor('faq')
    const option = await within(results()).findByRole('option', { name: /Atlas FAQ/ })
    // Deleted between the search and the tab's read.
    vi.spyOn(bridge.sites, 'list').mockResolvedValue({ sites: [], problems: [], collections: [acme], collectionProblems: [] })
    fireEvent.click(option)
    expect(await screen.findByRole('heading', { name: 'Sites' })).toBeInTheDocument()
    await screen.findByRole('region', { name: 'Acme Sites' })
    expect(document.querySelector('[data-flash]')).toBeNull()
  })
})

describe('SearchBar: Show more', () => {
  const session = (i: number): SessionHit => ({
    id: `o${i}`,
    kind: 'outside',
    provider: 'claude',
    title: `Atlas session ${i}`,
    folder: null,
    activityAt: hoursAgo(i),
  })
  const answer: SearchResults = {
    sessions: Array.from({ length: SECTION_SHOWN + 3 }, (_, i) => session(i)),
    tasks: [{ id: 't1', text: 'Atlas task', state: 'open', dueOn: null }],
    sites: [],
    agents: [],
  }

  function renderBar() {
    const onOpenSession = vi.fn()
    const onLand = vi.fn()
    render(<SearchBar search={async () => answer} today="2026-12-08" onOpenSession={onOpenSession} onLand={onLand} />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    input.focus()
    fireEvent.change(input, { target: { value: 'atlas' } })
    return { input, onOpenSession, onLand }
  }

  it(`shows ${SECTION_SHOWN} of a long section and a Show more row, so the sections after it stay in view`, async () => {
    renderBar()
    await screen.findByRole('group', { name: 'Tasks' })
    expect(optionsIn('Sessions')).toEqual([...Array.from({ length: SECTION_SHOWN }, (_, i) => expect.stringContaining(`Atlas session ${i}`)), 'Show 3 more'])
    expect(optionsIn('Tasks')).toEqual([expect.stringContaining('Atlas task')])
  })

  it('Enter on Show more opens the section in place, keeps the field focused, and lights the first result it hid', async () => {
    const { input, onOpenSession } = renderBar()
    await screen.findByRole('option', { name: 'Show 3 more' })
    for (let i = 0; i < SECTION_SHOWN; i++) fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getByRole('option', { name: 'Show 3 more' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input).toHaveFocus()
    expect(screen.queryByRole('option', { name: /Show \d+ more/ })).toBeNull()
    expect(optionsIn('Sessions')).toHaveLength(SECTION_SHOWN + 3)
    expect(screen.getByRole('option', { name: new RegExp(`Atlas session ${SECTION_SHOWN}\\b`) })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onOpenSession).toHaveBeenCalledWith(answer.sessions[SECTION_SHOWN])
  })

  it('new text folds every section again', async () => {
    const { input } = renderBar()
    fireEvent.click(await screen.findByRole('option', { name: 'Show 3 more' }))
    expect(screen.queryByRole('option', { name: 'Show 3 more' })).toBeNull()
    fireEvent.change(input, { target: { value: 'atlas s' } })
    expect(await screen.findByRole('option', { name: 'Show 3 more' })).toBeInTheDocument()
  })

  it('a task picked lands on it in Tasks, by its id', async () => {
    const { onLand } = renderBar()
    fireEvent.click(await screen.findByRole('option', { name: /Atlas task/ }))
    expect(onLand).toHaveBeenCalledWith({ view: 'for-you', key: 't1' })
  })
})
