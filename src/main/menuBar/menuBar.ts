import type { MenuItemConstructorOptions } from 'electron'
import { arrangeBoard, boardFamilies, cardTitle, parseCardKey, sessionToOpen } from '../../shared/board'
import { errorMessage } from '../../shared/errors'
import { type OrbitNotification, type ShownThrough, shownThrough } from '../../shared/notifications'
import { sessionLink } from '../../shared/orbitLinks'
import { NEEDS_YOU_LABEL } from '../../shared/status'
import { oneLine, plural } from '../../shared/text'
import { sessionKey } from '../../shared/thread'
import type { BoardLayout, ChangeEvent, NeedsYouReason, OutsideRow } from '../../shared/types'
import { throttle } from '../throttle'

/** A card in the board's Needs you column, as the menu lists it. */
export interface NeedsYouItem {
  /** The card's board key, which stays while the card does (BoardCard.key). */
  card: string
  title: string
  /** Why it waits, when known. */
  reason?: NeedsYouReason
  /** The session key (`outside:<id>` or `run:<id>`) of the session a click on its card opens. */
  opens: string
  /** The orbit:// link of that session; null while it has no provider session (a run just started). */
  link: string | null
  /** The card's newest activity (epoch ms, BoardCard.at). */
  since: number
}

/** What the menu shows: the board's Needs you cards and the bell's notifications, newest first. */
export interface MenuBarState {
  needsYou: NeedsYouItem[]
  notifications: OrbitNotification[]
}

/** What the menu's items do. */
export interface MenuBarActions {
  /** Shows a session by its session key. */
  session(key: string): void
  /** Shows the session an orbit:// link names (a notification's). */
  link(href: string): void
  /** Shows Settings > Release notes. */
  releaseNotes(): void
  /** Restarts Orbit into the downloaded update. */
  installUpdate(): void
  /** Brings Orbit's window forward, opening one when none is. */
  show(): void
  /** Marks the notifications the menu showed read (Notifications.markAllRead). */
  markRead(shown: ShownThrough): void
  quit(): void
}

/** The most Needs you cards and notifications the menu lists; the rest are in Orbit. */
export const MENU_ITEMS_MAX = 6
/** The longest label, in characters, before it is cut with an ellipsis. */
export const LABEL_MAX = 60
/**
 * How long the icon waits after a change before it reads the board again. A running turn changes the board many times a
 * second; the dot is not urgent, so a burst is read once.
 */
export const SETTLE_MS = 2_000
/** How often the icon reads the board with nothing changing, so a card aging out of Needs you drops its dot. */
export const TICK_MS = 60_000
/** The changes that can move a card into or out of Needs you, or change the bell's list. */
const CHANGES = new Set<ChangeEvent['kind']>(['outside', 'sessions', 'board', 'shifts', 'dot', 'notifications'])

/** The board's Needs you cards, in the board's order, arranged from the same families the window's board arranges. */
export function needsYouItems(rows: OutsideRow[], layout: BoardLayout, now: number): NeedsYouItem[] {
  return arrangeBoard(boardFamilies(rows, layout, now), layout).flatMap((card) => {
    const opens = sessionToOpen(card)
    if (card.column !== 'needs_you' || !opens) return []
    // A session's board key is `<provider>:<native ref>`, its link's parts; a run with no provider session yet has none.
    const key = parseCardKey(opens.cardKey)
    return [
      {
        card: card.key,
        title: cardTitle(card).trim() || 'Untitled session',
        ...(card.reason ? { reason: card.reason } : {}),
        opens: sessionKey({ type: opens.kind, id: opens.id }),
        link: key?.kind === 'session' ? sessionLink(key.provider, key.nativeRef) : null,
        since: card.at,
      },
    ]
  })
}

/** How many Needs you cards and unread notifications there are. */
const counts = (state: MenuBarState): { waiting: number; unread: number } => ({
  waiting: state.needsYou.length,
  unread: state.notifications.filter((n) => !n.read).length,
})

/** Whether anything waits on Chad: a card in Needs you or an unread notification. */
export function needsAttention(state: MenuBarState): boolean {
  const { waiting, unread } = counts(state)
  return waiting + unread > 0
}

/** The icon's tooltip: what waits, or just Orbit. */
export function menuBarTooltip(state: MenuBarState): string {
  const { waiting, unread } = counts(state)
  const parts = [waiting && `${plural(waiting, 'session needs', 'sessions need')} you`, unread && plural(unread, 'new notification', 'new notifications')]
  const said = parts.filter(Boolean)
  return said.length ? `Orbit: ${said.join(', ')}` : 'Orbit'
}

/** A section heading: a disabled item, as macOS menus title their sections. */
const heading = (label: string): MenuItemConstructorOptions => ({ label, enabled: false })

/** "N more in Orbit", opening the window, when a section lists only its first MENU_ITEMS_MAX. */
const more = (count: number, actions: MenuBarActions): MenuItemConstructorOptions[] =>
  count > MENU_ITEMS_MAX ? [{ label: `${count - MENU_ITEMS_MAX} more in Orbit…`, click: () => actions.show() }] : []

/** What every menu ends with: Open Orbit and Quit Orbit. */
const footer = (actions: MenuBarActions): MenuItemConstructorOptions[] => [
  { type: 'separator' },
  { label: 'Open Orbit', click: () => actions.show() },
  { type: 'separator' },
  { label: 'Quit Orbit', click: () => actions.quit() },
]

/**
 * The menu: Needs you (each card opens its session), Notifications (each opens its session, Settings > Release notes
 * for a release, or restarts into a downloaded update; how many were new when it opened), then Open Orbit and Quit Orbit. A section with nothing in it
 * says so rather than disappearing, so the menu keeps its shape. With no state (the read failed) it says so above the
 * footer.
 */
export function menuBarTemplate(state: MenuBarState | null, actions: MenuBarActions): MenuItemConstructorOptions[] {
  if (!state) return [heading('Orbit could not read what waits on you'), ...footer(actions)]
  const { unread } = counts(state)
  const needs = state.needsYou.slice(0, MENU_ITEMS_MAX).map(
    (item): MenuItemConstructorOptions => ({
      label: oneLine(item.title, LABEL_MAX),
      ...(item.reason ? { sublabel: NEEDS_YOU_LABEL[item.reason] } : {}),
      click: () => actions.session(item.opens),
    }),
  )
  const notices = state.notifications.slice(0, MENU_ITEMS_MAX).map((n): MenuItemConstructorOptions => {
    const label = oneLine(n.title, LABEL_MAX)
    if (n.kind === 'update') return { label, sublabel: 'Restart to update', click: () => actions.installUpdate() }
    if (n.kind === 'release') return { label, click: () => actions.releaseNotes() }
    // What it said and the session it is about, so two alike (Needs you, Approval) tell their sessions apart.
    return { label, sublabel: oneLine([n.body, n.session].filter(Boolean).join(' · '), LABEL_MAX), click: () => actions.link(n.link) }
  })
  return [
    heading('Needs you'),
    ...(needs.length ? needs : [heading('Nothing waiting on you')]),
    ...more(state.needsYou.length, actions),
    { type: 'separator' },
    heading(unread ? `Notifications (${unread} new)` : 'Notifications'),
    ...(notices.length ? notices : [heading('No notifications')]),
    ...more(state.notifications.length, actions),
    ...footer(actions),
  ]
}

/** The menu bar's icon, as Electron's Tray backs it (app.ts), so tests can pass a fake. */
export interface MenuBarTray {
  /** Shows the icon with its attention dot or without. */
  setAttention(attention: boolean): void
  setToolTip(text: string): void
  /** Calls `listener` when the icon is clicked or right-clicked. */
  onClick(listener: () => void): void
  /** Opens a menu built from `template` under the icon. */
  popUp(template: MenuItemConstructorOptions[]): void
  destroy(): void
}

export interface MenuBarDeps {
  tray: MenuBarTray
  /** Reads what the menu shows now; it may throw (the database), which is logged and leaves the icon as it was. */
  state(): MenuBarState
  /** Hears each read that succeeded, after the icon shows it (the Needs you notices follow the column through it). */
  onRead?(state: MenuBarState): void
  actions: MenuBarActions
  log(message: string): void
}

/**
 * Orbit's menu bar icon. Its dot says something waits on Chad (a Needs you card or an unread notification), and a
 * click opens the menu, built from the board and the bell as they are at that moment. The icon reads them again
 * SETTLE_MS after a change that can move them (changed), and every TICK_MS so a card aging out of Needs you drops the
 * dot. It reads them in the main process, so it stays right while Orbit has no window open. Only a click reads them
 * before start(), so the launch's first board read is the window's. Opening the menu shows its notifications, so, as
 * opening the bell does, it marks them read: through the newest it listed, so one sent since stays unread, and only
 * when it lists every unread one (the rest wait for the bell).
 */
export class MenuBar {
  private readonly settled = throttle(() => this.refresh(), SETTLE_MS)
  private tick: ReturnType<typeof setInterval> | null = null
  private disposed = false

  constructor(private readonly deps: MenuBarDeps) {
    deps.tray.onClick(() => this.open())
  }

  /** Reads what waits now and from then on every TICK_MS. */
  start(): void {
    if (this.disposed || this.tick) return
    this.tick = setInterval(() => this.refresh(), TICK_MS)
    this.refresh()
  }

  /** Orbit broadcast a change: one that can change what waits is read once the burst settles; none before start(). */
  changed(event: ChangeEvent): void {
    if (this.tick && !this.disposed && CHANGES.has(event.kind)) this.settled()
  }

  /** Reads the board and the bell and updates the icon's dot and tooltip; what it read, or null when the read failed. */
  refresh(): MenuBarState | null {
    if (this.disposed) return null
    let state: MenuBarState
    try {
      state = this.deps.state()
    } catch (err) {
      this.deps.log(`[orbit] the menu bar could not read what waits on you: ${errorMessage(err)}`)
      return null
    }
    this.deps.tray.setAttention(needsAttention(state))
    this.deps.tray.setToolTip(menuBarTooltip(state))
    this.deps.onRead?.(state)
    return state
  }

  private open(): void {
    if (this.disposed) return
    const state = this.refresh()
    const template = menuBarTemplate(state, this.deps.actions)
    // What it lists counts as seen; when an unread one is past what it lists, the bell marks them instead.
    const shown = state?.notifications.slice(0, MENU_ITEMS_MAX) ?? []
    if (state && shown.some((n) => !n.read) && !state.notifications.slice(MENU_ITEMS_MAX).some((n) => !n.read)) {
      try {
        this.deps.actions.markRead(shownThrough(shown))
        this.refresh()
      } catch (err) {
        this.deps.log(`[orbit] the menu bar could not mark its notifications read: ${errorMessage(err)}`)
      }
    }
    this.deps.tray.popUp(template)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.tick) clearInterval(this.tick)
    this.deps.tray.destroy()
  }
}
