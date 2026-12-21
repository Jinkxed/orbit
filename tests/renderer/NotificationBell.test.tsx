import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { NotificationBell } from '../../src/renderer/NotificationBell'
import { createFixtureBridge, sampleReleases, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { todayLocal } from '../../src/shared/dates'
import { type OrbitNotification, updateNotification, type SendingNotification } from '../../src/shared/notifications'
import type { ChangeEvent } from '../../src/shared/types'
import { deferred } from '../deferred'

const note = (version: string, read: boolean, notes: string[] = ['Behind-the-scenes fixes and improvements.']): OrbitNotification => ({
  id: `release:${version}`,
  kind: 'release',
  title: `What's new in Orbit ${version}`,
  version,
  notes,
  date: '2026-03-04',
  read,
})

/** A session's notification, sent `min` minutes ago. */
const sent = (n: number, title: string, body: string, min: number, read = true, needsYou = false, session = 'Orbit: todo due dates'): OrbitNotification => ({
  id: `session:${n}`,
  kind: 'session',
  title,
  body,
  session,
  link: `orbit://session/claude/fixture-${n}`,
  at: new Date(Date.now() - min * 60_000).toISOString(),
  read,
  needsYou,
})

// The window is in front unless a test says otherwise: the bell marks read only then (jsdom's document never has focus).
let windowFocused: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  windowFocused = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
})
afterEach(() => windowFocused.mockRestore())

const bell = () => screen.getByRole('button', { name: /^Notifications/ })
/** The bell's unread dot, or null when it shows none. */
const dot = () => bell().parentElement!.querySelector('[data-unread-dot]')
const panel = () => screen.queryByRole('group', { name: 'Notifications' })

type BellProps = Parameters<typeof NotificationBell>[0]

/** The bell on `bridge`, each handler a no-op unless `props` gives one. */
const renderOn = (bridge: BellProps['bridge'], props: Partial<Omit<BellProps, 'bridge'>> = {}) =>
  render(<NotificationBell bridge={bridge} onAllReleaseNotes={() => {}} onSettings={() => {}} onSessionOpened={() => {}} onInstallUpdate={async () => {}} {...props} />)

async function renderBell(notifications: OrbitNotification[], onAllReleaseNotes = () => {}, onSessionOpened = () => {}) {
  const bridge = createFixtureBridge({ notifications })
  renderOn(bridge, { onAllReleaseNotes, onSessionOpened })
  await act(async () => {})
  return bridge
}

describe('NotificationBell', () => {
  it('shows the dot, and the unread count in its name, only while something is unread', async () => {
    await renderBell([note('0.1.2', false), note('0.1.1', false), note('0.1.0', true)])
    expect(bell()).toHaveAccessibleName('Notifications, 2 unread')
    expect(dot()).not.toBeNull()
  })

  it('shows no dot when everything is read, or there is nothing', async () => {
    await renderBell([note('0.1.0', true)])
    expect(bell()).toHaveAccessibleName('Notifications')
    expect(dot()).toBeNull()
  })

  it('opens the list newest first: title, date and the notes', async () => {
    await renderBell([note('0.1.2', true, ['A bell in the navigation', 'Release notes in Settings']), note('0.1.1', true)])
    fireEvent.click(bell())
    const list = within(panel()!)
    // The notifications' own items, not their notes' (nested lists).
    const items = list.getAllByRole('listitem').filter((li) => within(li).queryByText(/^What's new/) !== null)
    expect(items.map((li) => within(li).getByText(/^What's new/).textContent)).toEqual(["What's new in Orbit 0.1.2", "What's new in Orbit 0.1.1"])
    const sameYear = todayLocal().startsWith('2026')
    expect(within(items[0]!).getByText(sameYear ? 'Mar 4' : 'Mar 4, 2026')).toBeInTheDocument()
    expect(within(items[0]!).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['A bell in the navigation', 'Release notes in Settings'])
    expect(within(items[1]!).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Behind-the-scenes fixes and improvements.'])
  })

  it('opening marks everything read: the dot goes, and main keeps them read', async () => {
    const bridge = await renderBell([note('0.1.2', false, ['New']), note('0.1.1', true)])
    const markAllRead = vi.spyOn(bridge.notifications, 'markAllRead')
    fireEvent.click(bell())
    expect(markAllRead).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(dot()).toBeNull())
    expect(bell()).toHaveAccessibleName('Notifications')
    // The list stays open, the notification still in it.
    expect(within(panel()!).getByText("What's new in Orbit 0.1.2")).toBeInTheDocument()
    expect((await bridge.notifications.list()).every((n) => n.read)).toBe(true)
    // Opening again with nothing unread asks nothing of main.
    fireEvent.click(bell())
    fireEvent.click(bell())
    expect(markAllRead).toHaveBeenCalledTimes(1)
  })

  it('a failure to mark them read shows in the list', async () => {
    const bridge = await renderBell([note('0.1.2', false)])
    vi.spyOn(bridge.notifications, 'markAllRead').mockRejectedValueOnce(new Error('database is locked'))
    fireEvent.click(bell())
    expect(await within(panel()!).findByRole('alert')).toHaveTextContent('Could not mark them read: database is locked')
  })

  it("a setting that started sending content shows what is sent, and opens the Settings page that turns it off", async () => {
    const sending: SendingNotification = {
      id: 'sending:3',
      kind: 'sending',
      title: 'Claude remote control is on',
      body: 'Anthropic now keeps them. Turn it off in Settings > Providers.',
      section: 'providers',
      at: new Date().toISOString(),
      read: false,
    }
    const onSettings = vi.fn()
    const bridge = createFixtureBridge({ notifications: [sending] })
    renderOn(bridge, { onSettings })
    await act(async () => {})
    expect(bell()).toHaveAccessibleName('Notifications, 1 unread')
    fireEvent.click(bell())
    const row = within(panel()!).getByRole('button', { name: /Claude remote control is on/ })
    expect(row).toHaveTextContent('Anthropic now keeps them. Turn it off in Settings > Providers.')
    fireEvent.click(row)
    expect(onSettings).toHaveBeenCalledExactlyOnceWith('providers')
    expect(panel()).toBeNull()
  })

  it('with nothing to show, says so', async () => {
    await renderBell([])
    fireEvent.click(bell())
    expect(within(panel()!).getByText('No notifications')).toBeInTheDocument()
    expect(within(panel()!).queryAllByRole('listitem')).toHaveLength(0)
  })

  it('All release notes closes the list and asks for Settings', async () => {
    const open = vi.fn()
    await renderBell([note('0.1.2', true)], open)
    fireEvent.click(bell())
    fireEvent.click(within(panel()!).getByRole('button', { name: 'All release notes' }))
    expect(open).toHaveBeenCalledTimes(1)
    expect(panel()).toBeNull()
    expect(bell()).toHaveFocus()
  })

  it('a list that cannot be read says why, not that there is nothing', async () => {
    const bridge = createFixtureBridge({ notifications: [] })
    vi.spyOn(bridge.notifications, 'list').mockRejectedValue(new Error('database is locked'))
    renderOn(bridge)
    await act(async () => {})
    fireEvent.click(bell())
    expect(within(panel()!).getByRole('alert')).toHaveTextContent('Could not read notifications: database is locked')
    expect(within(panel()!).queryByText('No notifications')).toBeNull()
  })

  it("shows a session's notification led by the session and how long ago, then its title and what it said", async () => {
    await renderBell([sent(1, 'Due date editor fixed', 'Ready for review.', 5)])
    fireEvent.click(bell())
    const item = within(panel()!).getByRole('button', { name: /Due date editor fixed/ })
    expect([...item.children].map((c) => c.textContent)).toEqual(['Orbit: todo due dates5m ago', 'Due date editor fixed · Ready for review.'])
  })

  it('a session notification that said only its title shows just the title under the session', async () => {
    // Minutes, not hours: an hours-old notice reads "Yesterday" in the hours after midnight.
    await renderBell([sent(1, 'Pricing table ready', '', 3)])
    fireEvent.click(bell())
    const item = within(panel()!).getByRole('button', { name: /Pricing table ready/ })
    expect([...item.children].map((c) => c.textContent)).toEqual(['Orbit: todo due dates3m ago', 'Pricing table ready'])
  })

  it('a session entering Needs you shows the session, then Needs you and why as labels, not its title as a line', async () => {
    await renderBell([sent(2, 'Needs you', 'Approval', 1, true, true), sent(1, 'Needs you', '', 2, true, true)])
    fireEvent.click(bell())
    const [why, unknown] = within(panel()!).getAllByRole('button', { name: /^Orbit: todo due dates/ })
    expect(why!.firstElementChild!.textContent).toBe('Orbit: todo due dates1m ago')
    expect([...why!.children[1]!.children].map((c) => c.textContent)).toEqual(['Needs you', 'Approval'])
    // No reason known: the Needs you label alone.
    expect([...unknown!.children[1]!.children].map((c) => c.textContent)).toEqual(['Needs you'])
  })

  it('a session that had no title yet leads its notification as Untitled session', async () => {
    await renderBell([sent(1, 'Build passed', '', 2, true, false, ' ')])
    fireEvent.click(bell())
    const item = within(panel()!).getByRole('button', { name: /Build passed/ })
    expect([...item.children].map((c) => c.textContent)).toEqual(['Untitled session2m ago', 'Build passed'])
  })

  it("a session's notification from before yesterday shows its day, and its year when not this one's", async () => {
    const day = 24 * 60
    await renderBell([sent(1, 'Last week', '', 7 * day), sent(2, 'Long ago', '', 400 * day)])
    fireEvent.click(bell())
    const when = (title: string) => within(panel()!).getByRole('button', { name: new RegExp(title) }).firstElementChild!.lastElementChild!.textContent
    const sentDay = (minutes: number) => new Date(Date.now() - minutes * 60_000)
    const label = (d: Date, withYear: boolean) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}) })
    const lastWeek = sentDay(7 * day)
    expect(when('Last week')).toBe(label(lastWeek, lastWeek.getFullYear() !== new Date().getFullYear()))
    expect(when('Long ago')).toBe(label(sentDay(400 * day), true))
  })

  it('lists both kinds in the order main gives them', async () => {
    await renderBell([sent(2, 'Suite passed', 'All green.', 2), note('0.1.2', true), sent(1, 'Pricing table ready', '', 30), note('0.1.1', true)])
    fireEvent.click(bell())
    const titles = ['Suite passed', "What's new in Orbit 0.1.2", 'Pricing table ready', "What's new in Orbit 0.1.1"]
    // The notifications' own items (the outer list's), not a release's notes.
    const items = [...within(panel()!).getAllByRole('list')[0]!.children]
    expect(items.map((li) => titles.find((t) => li.textContent!.includes(t)))).toEqual(titles)
    // A session's leads with the session it is from.
    expect(items.map((li) => li.textContent!.startsWith('Orbit: todo due dates'))).toEqual([true, false, true, false])
    // A session's is a button that opens it; a release's is not.
    expect(items.map((li) => li.querySelector('button') !== null)).toEqual([true, false, true, false])
  })

  it('tints each notification by its tone: Needs you, a session message, an update; a release untinted', async () => {
    await renderBell([updateNotification('0.2.0', true), sent(2, 'Needs you', 'Asked in text', 4, true, true), sent(1, 'Tests pass', '', 9), note('0.1.2', true)])
    fireEvent.click(bell())
    const list = within(panel()!)
    const tone = (title: string | RegExp) => list.getByText(title).closest('[data-tone]')?.getAttribute('data-tone')
    expect(tone('Orbit 0.2.0 is ready to install')).toBe('update')
    expect(tone('Needs you')).toBe('needs-you')
    expect(tone('Tests pass')).toBe('session')
    expect(tone(/^What's new/)).toBeUndefined()
  })

  it("clicking a session's notification opens the session, then closes the list, hands focus back to the bell and says so", async () => {
    const onSessionOpened = vi.fn()
    const bridge = await renderBell([sent(1, 'Due date editor fixed', 'Ready for review.', 5)], () => {}, onSessionOpened)
    const openLink = vi.spyOn(bridge, 'openLink').mockResolvedValue(undefined)
    fireEvent.click(bell())
    fireEvent.click(within(panel()!).getByRole('button', { name: /Due date editor fixed/ }))
    expect(openLink).toHaveBeenCalledExactlyOnceWith('orbit://session/claude/fixture-1', null)
    await waitFor(() => expect(panel()).toBeNull())
    expect(bell()).toHaveFocus()
    expect(onSessionOpened).toHaveBeenCalledTimes(1)
  })

  it('a session that does not open says why in the list, which stays open', async () => {
    // The fixture's openLink, as a browser preview's: it has no sessions to open.
    const bridge = await renderBell([sent(1, 'Due date editor fixed', 'Ready for review.', 5)])
    const openLink = vi.spyOn(bridge, 'openLink')
    fireEvent.click(bell())
    fireEvent.click(within(panel()!).getByRole('button', { name: /Due date editor fixed/ }))
    expect(await within(panel()!).findByRole('alert')).toHaveTextContent('Could not open the session: A browser preview has no sessions to open')
    expect(openLink).toHaveBeenCalledTimes(1)
    expect(panel()).not.toBeNull()
  })

  it('Escape closes the list and hands focus back to the bell', async () => {
    await renderBell([note('0.1.2', true)])
    fireEvent.click(bell())
    fireEvent.keyDown(within(panel()!).getByRole('button', { name: 'All release notes' }), { key: 'Escape' })
    expect(panel()).toBeNull()
    expect(bell()).toHaveFocus()
  })
})

describe('NotificationBell following main', () => {
  /** A bridge whose list main changes (`now`), announcing it or anything else through `tell`. */
  function liveBridge(initial: OrbitNotification[]) {
    const listeners = new Set<(e: ChangeEvent) => void>()
    const state = { now: initial }
    const list = vi.fn(async () => state.now)
    const bridge = {
      notifications: { list, markAllRead: vi.fn(async () => {}) },
      openLink: vi.fn(async () => {}),
      onChange: (cb: (e: ChangeEvent) => void) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      },
    }
    const tell = async (e: ChangeEvent) => act(async () => listeners.forEach((cb) => cb(e)))
    return { bridge, state, list, tell }
  }

  it("shows and clears the dot on main's 'notifications' change, without opening the bell", async () => {
    const { bridge, state, tell } = liveBridge([note('0.1.1', true)])
    renderOn(bridge)
    await act(async () => {})
    expect(dot()).toBeNull()
    // An update launched: main lists a new, unread release.
    state.now = [note('0.1.2', false), note('0.1.1', true)]
    await tell({ kind: 'notifications' })
    expect(dot()).not.toBeNull()
    expect(bell()).toHaveAccessibleName('Notifications, 1 unread')
    // Read in another window: main says so, and the dot goes here too.
    state.now = [note('0.1.2', true), note('0.1.1', true)]
    await tell({ kind: 'notifications' })
    expect(dot()).toBeNull()
    expect(panel()).toBeNull()
  })

  it('opened before the list answers, it marks read what then arrives unread in it', async () => {
    const { bridge, list } = liveBridge([])
    const first = deferred<OrbitNotification[]>()
    list.mockReturnValueOnce(first.promise)
    renderOn(bridge)
    fireEvent.click(bell())
    expect(panel()).not.toBeNull()
    expect(bridge.notifications.markAllRead).not.toHaveBeenCalled()
    await act(async () => first.resolve([note('0.1.2', false)]))
    expect(within(panel()!).getByText("What's new in Orbit 0.1.2")).toBeInTheDocument()
    expect(bridge.notifications.markAllRead).toHaveBeenCalledTimes(1)
  })

  it('another kind of change does not read the list again', async () => {
    const { bridge, state, list, tell } = liveBridge([note('0.1.1', true)])
    renderOn(bridge)
    await act(async () => {})
    expect(list).toHaveBeenCalledTimes(1)
    state.now = [note('0.1.2', false)]
    await tell({ kind: 'settings', key: 'ui.layout' })
    await tell({ kind: 'update', ready: '0.1.2', downloading: null, failed: null })
    expect(list).toHaveBeenCalledTimes(1)
    expect(dot()).toBeNull()
  })

  it('open while Orbit is out of sight, it leaves what arrives unread until the window is back in front', async () => {
    const { bridge, state, tell } = liveBridge([note('0.1.1', true)])
    renderOn(bridge)
    await act(async () => {})
    fireEvent.click(bell())
    windowFocused.mockReturnValue(false)
    await act(async () => window.dispatchEvent(new Event('blur')))
    // A session notifies while Chad is in another app, the list still open.
    state.now = [sent(1, 'Suite passed', '', 1, false), note('0.1.1', true)]
    await tell({ kind: 'notifications' })
    expect(dot()).not.toBeNull()
    expect(bridge.notifications.markAllRead).not.toHaveBeenCalled()
    windowFocused.mockReturnValue(true)
    await act(async () => window.dispatchEvent(new Event('focus')))
    expect(bridge.notifications.markAllRead).toHaveBeenCalledTimes(1)
  })

  it("the fixture bridge's markAllRead announces the change, as main's does, and only when something was unread", async () => {
    const bridge = createFixtureBridge({ notifications: [note('0.1.2', false)] })
    const heard: ChangeEvent[] = []
    bridge.onChange((e) => heard.push(e))
    await bridge.notifications.markAllRead({ sessions: null, update: null })
    await bridge.notifications.markAllRead({ sessions: null, update: null })
    expect(heard.filter((e) => e.kind === 'notifications')).toHaveLength(1)
  })

  it("the fixture bridge's markAllRead reads sessions' notifications only up to the one given, by number", async () => {
    const bridge = createFixtureBridge({ notifications: [sent(10, 'Ten', '', 1, false), sent(9, 'Nine', '', 2, false)] })
    await bridge.notifications.markAllRead({ sessions: 9, update: null })
    expect((await bridge.notifications.list()).map((n) => [n.title, n.read])).toEqual([
      ['Ten', false],
      ['Nine', true],
    ])
  })

  it('marks read only up to the newest session notification it lists', async () => {
    const { bridge } = liveBridge([sent(7, 'Seven', '', 1, false), note('0.1.2', false), sent(3, 'Three', '', 9, false)])
    renderOn(bridge)
    await act(async () => {})
    fireEvent.click(bell())
    expect(bridge.notifications.markAllRead).toHaveBeenCalledExactlyOnceWith({ sessions: 7, update: null })
  })
})

describe('NotificationBell: a downloaded update', () => {
  it('lists it first, unread, and a click restarts into it, held until the install answers', async () => {
    const install = deferred<void>()
    const onInstallUpdate = vi.fn(() => install.promise)
    const bridge = createFixtureBridge({ notifications: [sent(1, 'Build finished', '', 1, true)], update: '0.2.0' })
    renderOn(bridge, { onInstallUpdate })
    await waitFor(() => expect(bell()).toHaveAccessibleName('Notifications, 1 unread'))
    windowFocused.mockReturnValue(false)
    fireEvent.click(bell())
    const rows = await within(panel()!).findAllByRole('button')
    expect(rows[0]).toHaveTextContent('Orbit 0.2.0 is ready to install')
    expect(rows[0]).toHaveTextContent('Restart to update')
    expect(rows[1]).toHaveTextContent('Build finished')
    fireEvent.click(rows[0]!)
    fireEvent.click(rows[0]!)
    expect(onInstallUpdate).toHaveBeenCalledTimes(1)
    expect(rows[0]).toBeDisabled()
    expect(rows[0]).toHaveTextContent('Restarting…')
    await act(async () => install.resolve())
    expect(rows[0]).toBeEnabled()
    expect(rows[0]).toHaveTextContent('Restart to update')
  })

  it('opening the bell marks it read, and the dot goes', async () => {
    const bridge = createFixtureBridge({ notifications: [], update: '0.2.0' })
    renderOn(bridge)
    await waitFor(() => expect(dot()).not.toBeNull())
    fireEvent.click(bell())
    await waitFor(() => expect(dot()).toBeNull())
    expect((await bridge.notifications.list()).map((n) => [n.id, n.read])).toEqual([['update:0.2.0', true]])
  })
})

describe('NotificationBell in the navigation', () => {
  /** The sample app, its bell up; `before` sees the bridge before the app does (to spy on it). */
  async function renderBellIn(before: (bridge: ReturnType<typeof createFixtureBridge>) => void = () => {}) {
    const bridge = createFixtureBridge(sampleSeed())
    before(bridge)
    render(<App bridge={bridge} />)
    await screen.findByRole('button', { name: 'Settings' })
    await waitFor(() => expect(bell()).toHaveAccessibleName('Notifications, 3 unread'))
    return bridge
  }

  /** Whether `a` comes before `b` in the document. */
  const before = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)

  it.each(['top', 'left'] as const)('sits between the update arrow and the gear (%s layout)', async (layout) => {
    const seed = sampleSeed()
    render(<App bridge={createFixtureBridge({ ...seed, settings: { ...seed.settings, 'ui.layout': layout } })} />)
    // Found once the layout is in: the rail mounts its foot anew.
    if (layout === 'left') await screen.findByRole('navigation', { name: 'Main navigation' })
    await screen.findByRole('button', { name: 'Restart to update to 0.2.0' })
    await waitFor(() => expect(bell()).toHaveAccessibleName('Notifications, 3 unread'))
    const arrow = screen.getByRole('button', { name: 'Restart to update to 0.2.0' })
    const gear = screen.getByRole('button', { name: 'Settings' })
    expect(before(arrow, bell())).toBe(true)
    expect(before(bell(), gear)).toBe(true)
    // All three in one row (the strip's end, or the rail's foot).
    let row = arrow.parentElement!
    while (!row.contains(gear)) row = row.parentElement!
    expect(row.contains(bell())).toBe(true)
    expect(row.contains(screen.getByRole('tablist', { name: 'Navigation' }))).toBe(false)
  })

  it('is a disclosure, not a dialog: it names the open list it controls, and claims no popup', async () => {
    await renderBellIn()
    expect(bell()).not.toHaveAttribute('aria-haspopup')
    expect(bell()).toHaveAttribute('aria-expanded', 'false')
    expect(bell()).not.toHaveAttribute('aria-controls')
    fireEvent.click(bell())
    expect(bell()).toHaveAttribute('aria-expanded', 'true')
    expect(bell().getAttribute('aria-controls')).toBe(panel()!.id)
    expect(panel()!.id).not.toBe('')
  })

  it('clears both alerts for a visited child and leaves other sessions and releases in the bell', async () => {
    let navigate!: () => void
    const bridge = await renderBellIn((b) => {
      b.onNavigate = (cb) => {
        navigate = cb
        return () => {}
      }
    })
    fireEvent.click(bell())
    await waitFor(() => expect(bell()).toHaveAccessibleName('Notifications'))
    expect(within(panel()!).getByText('Needs you')).toBeInTheDocument()
    fireEvent.click(bell())
    vi.spyOn(bridge, 'pendingNavigate').mockResolvedValueOnce('outside:o12')
    await act(async () => navigate())
    fireEvent.click(bell())
    expect(within(panel()!).queryByText('Needs you')).toBeNull()
    expect(within(panel()!).queryByText(/Due date editor fixed/)).toBeNull()
    expect(within(panel()!).getByText('Pricing table ready')).toBeInTheDocument()
    expect(within(panel()!).getAllByText(/What's new in Orbit/)).toHaveLength(2)
  })

  it("a session's notification opened over Settings closes Settings, even when that session is the one under it", async () => {
    await renderBellIn((bridge) => vi.spyOn(bridge, 'openLink').mockResolvedValue(undefined))
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    await screen.findByRole('heading', { name: 'Settings' })
    fireEvent.click(bell())
    fireEvent.click(within(panel()!).getByRole('button', { name: /Due date editor fixed/ }))
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Settings' })).toBeNull())
    expect(panel()).toBeNull()
  })

  it('over Settings, Escape closes the open list first, and the next Escape goes Back', async () => {
    await renderBellIn()
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    await screen.findByRole('heading', { name: 'Settings' })
    fireEvent.click(bell())
    fireEvent.keyDown(within(panel()!).getByRole('button', { name: 'All release notes' }), { key: 'Escape' })
    expect(panel()).toBeNull()
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument()
    fireEvent.keyDown(bell(), { key: 'Escape' })
    expect(screen.queryByRole('heading', { name: 'Settings' })).toBeNull()
  })

  it('Settings mounts the release history only while Release notes shows', async () => {
    let read!: ReturnType<typeof vi.spyOn>
    await renderBellIn((bridge) => (read = vi.spyOn(bridge.releaseNotes, 'list')))
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    await screen.findByRole('heading', { name: 'Settings' })
    // Mounted hidden, it would read the history at once; it is not read until its section shows.
    await act(async () => {})
    expect(read).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('tab', { name: 'Release notes' }))
    const shown = await screen.findByRole('region', { name: 'Orbit 0.1.112' })
    expect(read).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('tab', { name: 'General' }))
    // Gone from the page, not just hidden with its panel.
    expect(shown).not.toBeInTheDocument()
  })

  it("All release notes opens Settings at Release notes, the sample's four releases listed", async () => {
    render(<App bridge={createFixtureBridge(sampleSeed())} />)
    await screen.findByRole('button', { name: 'Settings' })
    fireEvent.click(bell())
    fireEvent.click(within(panel()!).getByRole('button', { name: 'All release notes' }))
    const tab = await screen.findByRole('tab', { name: 'Release notes' })
    expect(tab).toHaveAttribute('aria-selected', 'true')
    const shown = within(screen.getByRole('tabpanel'))
    expect(shown.getAllByRole('heading', { level: 3 }).map((h) => h.textContent?.split(' ')[0])).toEqual(sampleReleases(todayLocal()).map((r) => r.version))
    // Back, then the gear: Settings opens on General again, not on the last target.
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(await screen.findByRole('tab', { name: 'General' })).toHaveAttribute('aria-selected', 'true')
  })

  it('All release notes goes to the section while Settings is already open on another', async () => {
    render(<App bridge={createFixtureBridge(sampleSeed())} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }))
    expect(await screen.findByRole('tab', { name: 'General' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(bell())
    fireEvent.click(within(panel()!).getByRole('button', { name: 'All release notes' }))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Release notes' })).toHaveAttribute('aria-selected', 'true'))
  })
})
