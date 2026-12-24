import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { SearchBar, type SearchBarProps } from '../../src/renderer/search/Search'
import { SECTIONS } from '../../src/renderer/settings/SettingsPage'
import { featureTarget } from '../../src/renderer/search/featureTargets'
import { findCapabilities } from '../../src/shared/capabilities'
import { sessionHit } from '../../src/shared/outside'
import type { SearchResults } from '../../src/shared/types'
import { deferred } from '../deferred'
import { outsideRow } from './helpers'

vi.mock('../../src/shared/capabilities', async (importOriginal) => {
  const catalog = await importOriginal<typeof import('../../src/shared/capabilities')>()
  return { ...catalog, findCapabilities: vi.fn(catalog.findCapabilities) }
})

beforeEach(() => { vi.mocked(findCapabilities).mockClear() })

const empty: SearchResults = { sessions: [], tasks: [], sites: [], agents: [] }
const group = () => within(screen.getByRole('group', { name: 'Capabilities' }))

function setup(view = 'board') {
  const bridge = createFixtureBridge({ settings: { 'ui.layout': 'top', 'ui.selected': view } })
  const search = vi.fn(async () => empty)
  bridge.search = search
  const start = vi.spyOn(bridge.sessions, 'start')
  render(<App bridge={bridge} />)
  return { search, start }
}

function typeSearch(text: string, input = screen.getByRole('combobox', { name: 'Search' })) {
  fireEvent.change(input, { target: { value: text } })
  return input
}

it.each([
  ['previous reports', 'Compare previous reports', 'Agents'],
  ['weekly checks', 'Schedule recurring checks', 'Agents'],
  ['linked work', 'Browse linked work in Linear', 'Plugins'],
  ['remind me', 'Set a one-time reminder', 'Tasks'],
  ['published sites', 'Find published sites', 'Sites'],
  ['delegation', 'Configure delegation', 'Delegation'],
  ['pair iPhone', 'Pair an iPhone', 'Mobile'],
  ['voice', 'Use voice and read replies aloud', 'Voice'],
  ['release notes', 'Read release notes', 'Release notes'],
  ['run a shift', 'Run a shift', 'Shifts'],
  ['installed version', 'Check the installed version', 'General'],
  ['browser access', 'Check browser access', 'Providers'],
])('ranks "%s" and opens the existing destination without starting a session', async (query, title, destination) => {
  const { search, start } = setup()
  await screen.findByRole('tab', { name: 'Home' })
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  const input = typeSearch(query)
  const [first] = group().getAllByRole('option')
  expect(first).toHaveTextContent(title)
  expect(first).toHaveAttribute('aria-selected', 'true')
  expect(input).toHaveAttribute('aria-activedescendant', first!.id)
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(screen.queryByRole('dialog', { name: 'Search Orbit' })).toBeNull()
  expect(await screen.findByRole('heading', { name: destination })).toBeVisible()
  expect(search).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
  expect(document.activeElement).not.toBe(document.body)
})

it('routes each visible Settings label to that exact section', () => {
  for (const { label, value } of SECTIONS) {
    const entry = findCapabilities(label)[0]
    expect(entry, label).toBeDefined()
    expect(featureTarget(entry!.destination), label).toMatchObject({ kind: 'settings', setup: value })
  }
  expect(featureTarget(findCapabilities('run a shift')[0]!.destination)).toMatchObject({
    kind: 'view', view: { kind: 'shifts' }, setup: 'shifts',
  })
})

it('focuses the session terminal control without starting a shell', async () => {
  const bridge = createFixtureBridge({ ...sampleSeed(), settings: { 'agent.preferred': 'claude', 'ui.selected': 'session:outside:o13' } })
  render(<App bridge={bridge} />)
  const terminal = await screen.findByRole('button', { name: 'Terminal' })
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  const input = typeSearch('open terminal')
  expect(group().getAllByRole('option')[0]).toHaveTextContent('Open a terminal')
  fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(terminal).toHaveFocus())
  expect(terminal).toHaveAttribute('aria-pressed', 'false')
})

it('waits for a loading session before focusing its terminal', async () => {
  const bridge = createFixtureBridge({ ...sampleSeed(), settings: { 'agent.preferred': 'claude', 'ui.selected': 'session:outside:o13' } })
  const pending = deferred()
  const thread = bridge.sessions.thread
  bridge.sessions.thread = async (...args) => { await pending.promise; return thread(...args) }
  render(<App bridge={bridge} />)
  await screen.findByRole('tab', { name: 'Home' })
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  fireEvent.keyDown(typeSearch('open terminal'), { key: 'Enter' })
  await act(async () => pending.resolve())
  const terminal = await screen.findByRole('button', { name: 'Terminal' })
  await waitFor(() => expect(terminal).toHaveFocus())
  expect(terminal).toHaveAttribute('aria-pressed', 'false')
})

it('keeps the thread error visible if terminal search is waiting for a failed read', async () => {
  const bridge = createFixtureBridge({ ...sampleSeed(), settings: { 'agent.preferred': 'claude', 'ui.selected': 'session:outside:o13' } })
  const pending = deferred()
  bridge.sessions.thread = async () => { await pending.promise; throw new Error('Thread could not be read') }
  render(<App bridge={bridge} />)
  await screen.findByRole('tab', { name: 'Home' })
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  fireEvent.keyDown(typeSearch('open terminal'), { key: 'Enter' })
  await act(async () => pending.resolve())
  expect(await screen.findByText('Thread could not be read')).toBeVisible()
})

it('explains the session prerequisite and returns to Home without starting a session', async () => {
  const { start } = setup('sites')
  await screen.findByRole('tab', { name: 'Home' })
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  const input = typeSearch('open terminal')
  expect(group().getAllByRole('option')[0]).toHaveTextContent('session with a project folder')
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(await screen.findByRole('region', { name: 'Needs you' })).toBeVisible()
  expect(start).not.toHaveBeenCalled()
})

it('keeps the Agents search scoped and restores the opener when a ranked Command K search is cancelled', async () => {
  setup('agents')
  const opener = await screen.findByRole('button', { name: 'Search Agents' })
  opener.focus()
  fireEvent.click(opener)
  const input = typeSearch('previous reports')
  expect(await screen.findByText('No matches')).toBeVisible()
  expect(findCapabilities).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: 'Escape' })
  await waitFor(() => expect(opener).toHaveFocus())

  fireEvent.keyDown(opener, { key: 'k', metaKey: true })
  const globalInput = typeSearch('previous reports')
  const options = group().getAllByRole('option')
  expect(options.length).toBeGreaterThan(1)
  fireEvent.keyDown(globalInput, { key: 'ArrowDown' })
  expect(globalInput).toHaveAttribute('aria-activedescendant', options[1]!.id)
  fireEvent.keyDown(globalInput, { key: 'ArrowUp' })
  expect(globalInput).toHaveAttribute('aria-activedescendant', options[0]!.id)
  fireEvent.keyDown(globalInput, { key: 'Escape' })
  await waitFor(() => expect(opener).toHaveFocus())
  expect(screen.getByRole('tab', { name: 'Agents' })).toHaveAttribute('aria-selected', 'true')
})

it('keeps folder and session-family scopes isolated from capability ranking', async () => {
  const search = vi.fn(async () => empty)
  const props: SearchBarProps = { search, today: '2026-12-24', onOpenCapability: vi.fn(), onOpenSession: vi.fn(), onLand: vi.fn() }
  const folder = '/fixture/project'
  const { rerender } = render(<SearchBar {...props} initialScope={{ folder }} />)
  const input = screen.getByRole('combobox', { name: 'Search' })
  fireEvent.focus(input)
  typeSearch('linked work', input)
  await waitFor(() => expect(search).toHaveBeenCalledExactlyOnceWith('linked work', folder))
  expect(findCapabilities).not.toHaveBeenCalled()

  const open = vi.fn()
  rerender(<SearchBar {...props} initialScope={{ parent: 'Linked work', rows: [], open }} />)
  expect(screen.getByRole('option')).toHaveTextContent('Linked work')
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(open).toHaveBeenCalledExactlyOnceWith(null)
  expect(search).toHaveBeenCalledTimes(1)
  expect(findCapabilities).not.toHaveBeenCalled()
})

it('keeps current capabilities selectable while old session results are disabled', async () => {
  const old = sessionHit(outsideRow({ id: 'fixture', title: 'Copper summary' }))
  const search = vi.fn(async (query: string) => query === 'copper'
    ? { ...empty, sessions: [old] }
    : new Promise<SearchResults>(() => {}))
  const cancelSearch = vi.fn(async () => true)
  const onOpenCapability = vi.fn()
  const onOpenSession = vi.fn()
  render(<SearchBar today="2026-12-24" {...{ search, cancelSearch, onOpenCapability, onOpenSession }} onLand={vi.fn()} />)
  const input = screen.getByRole('combobox', { name: 'Search' })
  fireEvent.focus(input)
  typeSearch('copper', input)
  await screen.findByRole('option', { name: /Copper summary/ })
  typeSearch('linked work', input)
  const stale = screen.getByRole('option', { name: /Copper summary/ })
  expect(stale).toHaveAttribute('aria-disabled', 'true')
  fireEvent.click(stale)
  expect(onOpenSession).not.toHaveBeenCalled()
  await waitFor(() => expect(search).toHaveBeenLastCalledWith('linked work'))
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(onOpenCapability).toHaveBeenCalledExactlyOnceWith('plugins')
  expect(cancelSearch).toHaveBeenCalledOnce()
})

it('ranks once per visible query and uses only the existing debounced search', async () => {
  const search = vi.fn(async () => empty)
  const props: SearchBarProps = { search, today: '2026-12-24', onOpenCapability: vi.fn(), onOpenSession: vi.fn(), onLand: vi.fn() }
  const { rerender } = render(<SearchBar {...props} />)
  const input = screen.getByRole('combobox', { name: 'Search' })
  fireEvent.focus(input)
  typeSearch('previous reports', input)
  await waitFor(() => expect(search).toHaveBeenCalledTimes(1))
  expect(findCapabilities).toHaveBeenCalledExactlyOnceWith('previous reports')
  rerender(<SearchBar {...props} today="2026-12-25" />)
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  expect(findCapabilities).toHaveBeenCalledTimes(1)
  expect(search).toHaveBeenCalledTimes(1)

  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  try {
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    typeSearch('weekly checks', input)
    expect(findCapabilities).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('group', { name: 'Capabilities' })).toBeNull()

    visibility.mockReturnValue('visible')
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(findCapabilities).toHaveBeenCalledTimes(2)
    expect(findCapabilities).toHaveBeenLastCalledWith('weekly checks')
    await waitFor(() => expect(search).toHaveBeenCalledTimes(2))
  } finally {
    visibility.mockRestore()
  }
})
