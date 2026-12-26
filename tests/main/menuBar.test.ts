import type { MenuItemConstructorOptions } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type Attention,
  attentionOf,
  MENU_ITEMS_MAX,
  MenuBar,
  type MenuBarActions,
  type MenuBarState,
  type MenuBarTray,
  type NeedsYouItem,
  menuBarTemplate,
  menuBarTooltip,
  LABEL_MAX,
  needsYouItems,
  SETTLE_MS,
  TICK_MS,
} from '../../src/main/menuBar/menuBar'
import { EMPTY_LAYOUT } from '../../src/shared/board'
import { type PluginUpdateNotification, type ReleaseNotification, type SessionNotification, type ShownThrough, updateNotification, type SendingNotification } from '../../src/shared/notifications'
import { RECENT_MS } from '../../src/shared/outside'
import type { BoardLayout, OutsideRow } from '../../src/shared/types'
import { outsideRow } from '../renderer/helpers'

const NOW = Date.parse('2026-12-10T12:00:00Z')
const ago = (ms: number): string => new Date(NOW - ms).toISOString()

/** A session waiting on Chad, active a minute ago. */
const waiting = (id: string, over: Partial<OutsideRow> = {}): OutsideRow =>
  outsideRow({ id, title: `Session ${id}`, needsYou: true, lastActivityAt: ago(60_000), recordActivityAt: ago(60_000), ...over })

/** A Needs you item as the menu takes one, its card keyed by what it opens. */
const card = (title: string, opens: string, reason?: NeedsYouItem['reason']): NeedsYouItem => ({
  card: opens,
  title,
  ...(reason ? { reason } : {}),
  opens,
  link: null,
  since: 0,
})

const session = (n: number, over: Partial<SessionNotification> = {}): SessionNotification => ({
  id: `session:${n}`,
  kind: 'session',
  title: `Notice ${n}`,
  body: '',
  session: 'Some session',
  link: `orbit://session/claude/s${n}`,
  at: ago(n * 1000),
  read: false,
  needsYou: false,
  ...over,
})

const release = (over: Partial<ReleaseNotification> = {}): ReleaseNotification => ({
  id: 'release:0.1.120',
  kind: 'release',
  title: "What's new in Orbit 0.1.120",
  version: '0.1.120',
  notes: ['A thing.'],
  date: '2026-12-09',
  read: false,
  ...over,
})

function fakeActions() {
  return {
    session: vi.fn<(key: string) => void>(),
    link: vi.fn<(href: string) => void>(),
    settings: vi.fn<(section: string) => void>(),
    installUpdate: vi.fn<() => void>(),
    show: vi.fn<() => void>(),
    markRead: vi.fn<(shown: ShownThrough) => void>(),
    quit: vi.fn<() => void>(),
  } satisfies MenuBarActions
}

/** The labels of a template, separators as '---'. */
const labels = (t: MenuItemConstructorOptions[]): string[] => t.map((i) => (i.type === 'separator' ? '---' : (i.label ?? '')))
const item = (t: MenuItemConstructorOptions[], label: string): MenuItemConstructorOptions => {
  const found = t.find((i) => i.label === label)
  if (!found) throw new Error(`no menu item "${label}" in ${JSON.stringify(labels(t))}`)
  return found
}
const click = (i: MenuItemConstructorOptions): void => (i.click as () => void)()

describe('needsYouItems', () => {
  it("lists the board's Needs you cards with why each waits and the session each opens, and nothing else", () => {
    const rows = [
      waiting('a', { waitingReason: 'approval' }),
      outsideRow({ id: 'idle', title: 'Idle one', lastActivityAt: ago(60_000), recordActivityAt: ago(60_000) }),
      waiting('b', { provider: 'codex', opensIn: 'codex', cardKey: 'codex:b' }),
    ]
    const items = needsYouItems(rows, EMPTY_LAYOUT, NOW)
    expect(items).toHaveLength(2)
    expect(items).toContainEqual({ card: 'claude:a', title: 'Session a', reason: 'approval', opens: 'outside:a', link: 'orbit://session/claude/a', since: Date.parse(ago(60_000)) })
    expect(items).toContainEqual({ card: 'codex:b', title: 'Session b', opens: 'outside:b', link: 'orbit://session/codex/b', since: Date.parse(ago(60_000)) })
  })

  it('leaves out a session that has waited longer than the board keeps it in Needs you', () => {
    const stale = waiting('old', { lastActivityAt: ago(RECENT_MS + 60_000), recordActivityAt: ago(RECENT_MS + 60_000) })
    expect(needsYouItems([stale], EMPTY_LAYOUT, NOW)).toEqual([])
    expect(needsYouItems([stale], EMPTY_LAYOUT, NOW - 2 * 60_000)).toHaveLength(1)
  })

  it('names a group card by its label, keeps the group as the card, and opens its waiting member', () => {
    const layout: BoardLayout = { ...EMPTY_LAYOUT, groups: [{ id: 'g', label: 'Billing' }], groupOf: { 'claude:a': 'g', 'claude:b': 'g' } }
    const rows = [outsideRow({ id: 'a', lastActivityAt: ago(60_000), recordActivityAt: ago(60_000) }), waiting('b')]
    expect(needsYouItems(rows, layout, NOW)).toEqual([{ card: 'group:g', title: 'Billing', opens: 'outside:b', link: 'orbit://session/claude/b', since: Date.parse(ago(60_000)) }])
  })

  it('opens a run with no provider session yet by its run, with no link, and names an untitled session', () => {
    const run = waiting('r1', { kind: 'run', title: '  ', firstMessage: '  ', cardKey: 'run:r1' })
    expect(needsYouItems([run], EMPTY_LAYOUT, NOW)).toEqual([{ card: 'run:r1', title: 'Untitled session', opens: 'run:r1', link: null, since: Date.parse(ago(60_000)) }])
  })
})

describe('menuBarTemplate', () => {
  it('lists Needs you, then notifications with how many are new, then Open Orbit and Quit Orbit', () => {
    const state: MenuBarState = {
      needsYou: [card('Fix the webhook', 'outside:a', 'question')],
      notifications: [session(1, { body: 'Tests pass.\nAll of them.' }), release({ read: true })],
    }
    const t = menuBarTemplate(state, fakeActions())
    expect(labels(t)).toEqual([
      'Needs you',
      'Fix the webhook',
      '---',
      'Notifications (1 new)',
      'Notice 1',
      "What's new in Orbit 0.1.120",
      '---',
      'Open Orbit',
      '---',
      'Quit Orbit',
    ])
    expect(item(t, 'Needs you').enabled).toBe(false)
    expect(item(t, 'Fix the webhook').sublabel).toBe('Question')
    expect(item(t, 'Notice 1').sublabel).toBe('Tests pass. All of them. · Some session')
    expect(item(t, "What's new in Orbit 0.1.120").sublabel).toBeUndefined()
  })

  it('each item does what it says: sessions open by link, a release opens Release notes, the rest act on Orbit', () => {
    const actions = fakeActions()
    const t = menuBarTemplate(
      { needsYou: [card('Waiting one', 'run:r1')], notifications: [session(1), release()] },
      actions,
    )
    click(item(t, 'Waiting one'))
    expect(actions.session).toHaveBeenCalledWith('run:r1')
    click(item(t, 'Notice 1'))
    expect(actions.link).toHaveBeenCalledWith('orbit://session/claude/s1')
    click(item(t, "What's new in Orbit 0.1.120"))
    expect(actions.settings).toHaveBeenCalledExactlyOnceWith('releases')
    click(item(t, 'Open Orbit'))
    expect(actions.show).toHaveBeenCalledTimes(1)
    click(item(t, 'Quit Orbit'))
    expect(actions.quit).toHaveBeenCalledTimes(1)
  })

  it("lists a setting that started sending content, with what is sent, opening the Settings page that turns it off", () => {
    const actions = fakeActions()
    const sending: SendingNotification = {
      id: 'sending:4',
      kind: 'sending',
      title: 'Updates to your dot are on',
      body: 'Orbit now tells your dot things. Turn it off in Settings > Experimental.',
      section: 'experimental',
      at: '2026-12-10T10:00:00.000Z',
      read: false,
    }
    const t = menuBarTemplate({ needsYou: [], notifications: [sending] }, actions)
    expect(labels(t)).toContain('Notifications (1 new)')
    expect(item(t, 'Updates to your dot are on').sublabel).toContain('Orbit now tells your dot things.')
    click(item(t, 'Updates to your dot are on'))
    expect(actions.settings).toHaveBeenCalledExactlyOnceWith('experimental')
  })

  it('lists a downloaded update, which restarts into it, and counts it as new while unread', () => {
    const actions = fakeActions()
    const update = updateNotification('0.2.0', false)
    const t = menuBarTemplate({ needsYou: [], notifications: [update, release({ read: true })] }, actions)
    expect(labels(t)).toContain('Notifications (1 new)')
    expect(item(t, 'Orbit 0.2.0 is ready to install').sublabel).toBe('Restart to update')
    click(item(t, 'Orbit 0.2.0 is ready to install'))
    expect(actions.installUpdate).toHaveBeenCalledTimes(1)
    expect(actions.settings).not.toHaveBeenCalled()
  })

  it('says when a section is empty, and counts no new notifications when none is unread', () => {
    const t = menuBarTemplate({ needsYou: [], notifications: [release({ read: true })] }, fakeActions())
    expect(labels(t)).toEqual(['Needs you', 'Nothing waiting on you', '---', 'Notifications', "What's new in Orbit 0.1.120", '---', 'Open Orbit', '---', 'Quit Orbit'])
    expect(item(t, 'Nothing waiting on you').enabled).toBe(false)
    expect(labels(menuBarTemplate({ needsYou: [], notifications: [] }, fakeActions()))).toContain('No notifications')
  })

  it(`lists the first ${MENU_ITEMS_MAX} of each section and says how many more are in Orbit, which opens it`, () => {
    const actions = fakeActions()
    const needsYou = Array.from({ length: MENU_ITEMS_MAX + 2 }, (_, i) => card(`Waiting ${i}`, `run:${i}`))
    const notifications = Array.from({ length: MENU_ITEMS_MAX + 1 }, (_, i) => session(i + 1, { read: true }))
    const t = menuBarTemplate({ needsYou, notifications }, actions)
    expect(labels(t).filter((l) => l.startsWith('Waiting '))).toHaveLength(MENU_ITEMS_MAX)
    expect(labels(t).filter((l) => l.startsWith('Notice '))).toHaveLength(MENU_ITEMS_MAX)
    click(item(t, '2 more in Orbit…'))
    click(item(t, '1 more in Orbit…'))
    expect(actions.show).toHaveBeenCalledTimes(2)
  })
})

describe('menu dots', () => {
  it("marks Needs you cards and each notification with its tone's dot, a release and every other row with the clear one", () => {
    const update = updateNotification('0.2.0', false)
    const dots = { 'needs-you': 'amber.png', session: 'blue.png', update: 'green.png', release: 'clear.png' }
    const t = menuBarTemplate(
      { needsYou: [card('Waiting one', 'run:r1')], notifications: [session(1, { title: 'Needs you', needsYou: true }), session(2), update, release()] },
      fakeActions(),
      dots,
    )
    expect(item(t, 'Waiting one').icon).toBe('amber.png')
    // The second "Needs you": the first is the section's heading, which takes the clear dot.
    expect(t.filter((i) => i.label === 'Needs you').map((i) => i.icon)).toEqual(['clear.png', 'amber.png'])
    expect(item(t, 'Notice 2').icon).toBe('blue.png')
    expect(item(t, 'Orbit 0.2.0 is ready to install').icon).toBe('green.png')
    expect(item(t, "What's new in Orbit 0.1.120").icon).toBe('clear.png')
    expect(item(t, 'Quit Orbit').icon).toBe('clear.png')
    expect(t.filter((i) => i.type === 'separator').every((i) => !('icon' in i))).toBe(true)
    expect(menuBarTemplate(null, fakeActions(), dots).filter((i) => i.type !== 'separator').every((i) => i.icon === 'clear.png')).toBe(true)
    // Without dots, nothing is marked.
    expect(menuBarTemplate({ needsYou: [card('Waiting one', 'run:r1')], notifications: [] }, fakeActions()).some((i) => 'icon' in i)).toBe(false)
  })
})

describe('labels', () => {
  it('puts a title and a body on one line, cut to the label length with an ellipsis', () => {
    const long = 'x'.repeat(LABEL_MAX + 20)
    const t = menuBarTemplate({ needsYou: [card(`two\n  lines ${long}`, 'run:a')], notifications: [session(1, { body: long })] }, fakeActions())
    const label = t[1]!.label!
    expect(label.startsWith('two lines x')).toBe(true)
    expect(Array.from(label)).toHaveLength(LABEL_MAX)
    expect(label.endsWith('…')).toBe(true)
    expect(Array.from(item(t, 'Notice 1').sublabel!)).toHaveLength(LABEL_MAX)
  })
})

describe('attentionOf and menuBarTooltip', () => {
  it('a Needs you card is needs-you; unread notifications are news, a Needs you one too (its card answered); read ones and nothing are none', () => {
    expect(attentionOf({ needsYou: [], notifications: [] })).toBeNull()
    expect(attentionOf({ needsYou: [], notifications: [release({ read: true }), session(1, { needsYou: true, read: true })] })).toBeNull()
    expect(attentionOf({ needsYou: [], notifications: [release()] })).toBe('news')
    expect(attentionOf({ needsYou: [], notifications: [session(1)] })).toBe('news')
    // Its notice still unread once the card has left Needs you: nothing waits, so it is news.
    expect(attentionOf({ needsYou: [], notifications: [release(), session(1, { needsYou: true })] })).toBe('news')
    expect(attentionOf({ needsYou: [card('a', 'run:a')], notifications: [] })).toBe('needs-you')
    expect(attentionOf({ needsYou: [card('a', 'run:a')], notifications: [release()] })).toBe('needs-you')
  })

  it('says what waits, in counts', () => {
    expect(menuBarTooltip({ needsYou: [], notifications: [] })).toBe('Orbit')
    expect(menuBarTooltip({ needsYou: [card('a', 'run:a')], notifications: [session(1)] })).toBe('Orbit: 1 session needs you, 1 new notification')
    expect(menuBarTooltip({ needsYou: [card('a', 'run:a'), card('b', 'run:b')], notifications: [session(1), session(2), release({ read: true })] })).toBe(
      'Orbit: 2 sessions need you, 2 new notifications',
    )
  })
})

/** A tray recording what was done to it, with its click listeners to fire. */
function fakeTray() {
  let clicked: (() => void) | null = null
  const tray = {
    setAttention: vi.fn<(attention: Attention) => void>(),
    setToolTip: vi.fn<(text: string) => void>(),
    onClick: vi.fn((cb: () => void) => void (clicked = cb)),
    popUp: vi.fn<(template: MenuItemConstructorOptions[]) => void>(),
    destroy: vi.fn<() => void>(),
  } satisfies MenuBarTray
  return { tray, fire: () => clicked!() }
}

describe('MenuBar', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function setup(initial: MenuBarState, start = true) {
    let state = initial
    const read = vi.fn(() => state)
    const { tray, fire } = fakeTray()
    const log = vi.fn<(message: string) => void>()
    const actions = fakeActions()
    const onRead = vi.fn<(state: MenuBarState) => void>()
    const bar = new MenuBar({ tray, state: read, onRead, actions, log })
    if (start) bar.start()
    return { bar, tray, fire, read, onRead, log, actions, set: (next: MenuBarState) => (state = next) }
  }

  it('reads nothing until started, changes included, then shows the dot and says what waits', () => {
    const { bar, tray, read } = setup({ needsYou: [], notifications: [session(1)] }, false)
    bar.changed({ kind: 'sessions' })
    vi.advanceTimersByTime(SETTLE_MS * 2)
    expect(read).not.toHaveBeenCalled()
    bar.start()
    bar.start()
    expect(read).toHaveBeenCalledTimes(1)
    expect(tray.setAttention).toHaveBeenLastCalledWith('news')
    expect(tray.setToolTip).toHaveBeenLastCalledWith('Orbit: 1 new notification')
  })

  it('tells onRead each read that succeeded, with what it read, and not a failed one', () => {
    const first: MenuBarState = { needsYou: [card('a', 'run:a')], notifications: [] }
    const { bar, read, onRead, set } = setup(first)
    expect(onRead).toHaveBeenCalledExactlyOnceWith(first)
    const second: MenuBarState = { needsYou: [], notifications: [] }
    set(second)
    bar.refresh()
    expect(onRead).toHaveBeenLastCalledWith(second)
    read.mockImplementation(() => {
      throw new Error('database is locked')
    })
    bar.refresh()
    expect(onRead).toHaveBeenCalledTimes(2)
  })

  it('drops the dot once nothing waits', () => {
    const { bar, tray, set } = setup({ needsYou: [], notifications: [session(1)] })
    set({ needsYou: [], notifications: [session(1, { read: true })] })
    bar.refresh()
    expect(tray.setAttention).toHaveBeenLastCalledWith(null)
    expect(tray.setToolTip).toHaveBeenLastCalledWith('Orbit')
  })

  it('reads again once a burst of changes that can move what waits settles, once, and ignores other changes', () => {
    const { bar, read, tray, set } = setup({ needsYou: [], notifications: [] })
    expect(read).toHaveBeenCalledTimes(1)
    set({ needsYou: [card('a', 'run:a')], notifications: [] })
    bar.changed({ kind: 'usage' })
    bar.changed({ kind: 'themes' })
    bar.changed({ kind: 'outside', outsideIds: ['a'], listOnly: true, seenOnly: true })
    vi.advanceTimersByTime(SETTLE_MS)
    expect(read).toHaveBeenCalledTimes(1)
    bar.changed({ kind: 'sessions' })
    bar.changed({ kind: 'outside' })
    bar.changed({ kind: 'notifications' })
    vi.advanceTimersByTime(SETTLE_MS - 1)
    expect(read).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(read).toHaveBeenCalledTimes(2)
    expect(tray.setAttention).toHaveBeenLastCalledWith('needs-you')
  })

  it('reads again every minute with nothing changing, so a card aging out of Needs you drops the dot', () => {
    const { read, tray, set } = setup({ needsYou: [card('a', 'run:a')], notifications: [] })
    expect(tray.setAttention).toHaveBeenLastCalledWith('needs-you')
    set({ needsYou: [], notifications: [] })
    vi.advanceTimersByTime(TICK_MS)
    expect(read).toHaveBeenCalledTimes(2)
    expect(tray.setAttention).toHaveBeenLastCalledWith(null)
  })

  it('a click opens the menu as things stand at that moment, each time', () => {
    const { fire, tray, set } = setup({ needsYou: [], notifications: [] })
    set({ needsYou: [card('Just now', 'run:j')], notifications: [] })
    fire()
    expect(labels(tray.popUp.mock.calls[0]![0])).toContain('Just now')
    fire()
    expect(tray.popUp).toHaveBeenCalledTimes(2)
  })

  it('opening the menu marks what it listed read, through its newest notification, after counting them as new', () => {
    const notifications = [session(7), release(), session(5, { read: true })]
    const { fire, tray, read, actions, set } = setup({ needsYou: [], notifications })
    // What a read after the marking returns: nothing unread any more.
    actions.markRead.mockImplementation(() => set({ needsYou: [], notifications: notifications.map((n) => ({ ...n, read: true })) }))
    fire()
    expect(actions.markRead).toHaveBeenCalledWith({ sessions: 7, update: null })
    expect(labels(tray.popUp.mock.calls[0]![0])).toContain('Notifications (2 new)')
    // Read again at once, so the dot goes as the menu opens rather than at the next change.
    expect(read).toHaveBeenCalledTimes(3)
    expect(tray.setAttention).toHaveBeenLastCalledWith(null)
    // Nothing unread: opening it marks nothing.
    fire()
    expect(actions.markRead).toHaveBeenCalledTimes(1)
  })

  it('marks nothing read when an unread notification is past what the menu lists, leaving them for the bell', () => {
    const notifications = Array.from({ length: MENU_ITEMS_MAX + 1 }, (_, i) => session(MENU_ITEMS_MAX + 1 - i))
    const { fire, actions, tray } = setup({ needsYou: [], notifications })
    fire()
    expect(actions.markRead).not.toHaveBeenCalled()
    expect(tray.popUp).toHaveBeenCalledTimes(1)
    // The one past the list already read: what it lists is marked, through its newest.
    const { fire: fire2, actions: actions2 } = setup({
      needsYou: [],
      notifications: notifications.map((n, i) => (i === MENU_ITEMS_MAX ? { ...n, read: true } : n)),
    })
    fire2()
    expect(actions2.markRead).toHaveBeenCalledWith({ sessions: MENU_ITEMS_MAX + 1, update: null })
  })

  it('a failed mark is logged and the menu still opens', () => {
    const { fire, actions, tray, log } = setup({ needsYou: [], notifications: [session(1)] })
    actions.markRead.mockImplementation(() => {
      throw new Error('disk full')
    })
    fire()
    expect(log).toHaveBeenCalledWith('[orbit] the menu bar could not mark its notifications read: disk full')
    expect(labels(tray.popUp.mock.calls[0]![0])).toContain('Notice 1')
  })

  it('marks the update it listed read by its version', () => {
    const update = updateNotification('0.2.0', false)
    const { fire, actions } = setup({ needsYou: [], notifications: [update, session(3)] })
    fire()
    expect(actions.markRead).toHaveBeenCalledWith({ sessions: 3, update: '0.2.0' })
  })

  it('lists an unread plugin update as news, marks it read by its id, and opens Settings at Plugins', () => {
    const update: PluginUpdateNotification = {
      id: 'plugin-update:8',
      kind: 'plugin-update',
      title: 'Sample 1.2.0 is available',
      version: '1.2.0',
      section: 'plugins',
      at: ago(0),
      read: false,
    }
    const { fire, actions, tray } = setup({ needsYou: [], notifications: [update] })
    expect(tray.setAttention).toHaveBeenLastCalledWith('news')
    fire()
    const menu = tray.popUp.mock.calls[0]![0]
    expect(labels(menu)).toContain('Notifications (1 new)')
    expect(actions.markRead).toHaveBeenCalledExactlyOnceWith({ sessions: 8, update: null })
    click(item(menu, update.title))
    expect(actions.settings).toHaveBeenCalledExactlyOnceWith('plugins')
  })

  it('marks releases read with no session notification listed (none through), so a session one sent since stays unread', () => {
    const { fire, actions } = setup({ needsYou: [], notifications: [release()] })
    fire()
    expect(actions.markRead).toHaveBeenCalledWith({ sessions: null, update: null })
  })

  it('a failed read is logged and leaves the icon as it was; the menu then says so and still opens and quits Orbit', () => {
    const { fire, tray, read, log, actions } = setup({ needsYou: [card('a', 'run:a')], notifications: [] })
    read.mockImplementation(() => {
      throw new Error('database is locked')
    })
    fire()
    expect(log).toHaveBeenCalledWith('[orbit] the menu bar could not read what waits on you: database is locked')
    expect(tray.setAttention).toHaveBeenCalledTimes(1)
    const menu = tray.popUp.mock.calls[0]![0]
    expect(labels(menu)).toEqual(['Orbit could not read what waits on you', '---', 'Open Orbit', '---', 'Quit Orbit'])
    click(item(menu, 'Open Orbit'))
    click(item(menu, 'Quit Orbit'))
    expect(actions.show).toHaveBeenCalledTimes(1)
    expect(actions.quit).toHaveBeenCalledTimes(1)
  })

  it('dispose removes the icon and stops reading: no settle, no tick, no menu', () => {
    const { bar, tray, read, fire } = setup({ needsYou: [], notifications: [] })
    bar.changed({ kind: 'outside' })
    bar.dispose()
    bar.dispose()
    expect(tray.destroy).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(TICK_MS * 2)
    bar.changed({ kind: 'outside' })
    vi.advanceTimersByTime(SETTLE_MS)
    fire()
    bar.start()
    expect(read).toHaveBeenCalledTimes(1)
    expect(tray.popUp).not.toHaveBeenCalled()
  })
})
