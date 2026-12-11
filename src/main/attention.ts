import { errorMessage } from '../shared/errors'
import { updateTitle } from '../shared/notifications'
import { NEEDS_YOU_LABEL } from '../shared/status'
import type { UpdateState } from '../shared/types'
import type { NeedsYouItem } from './menuBar/menuBar'
import type { SessionNotice, ShowNotice } from './notices'

/**
 * What Orbit tells Chad without being asked: a session entering Needs you, and a downloaded update waiting for a
 * restart. Each is always listed in the bell. An update is shown on the desktop too unless Orbit's window is in front (he
 * is looking at it). A session entering Needs you is shown on the desktop (with macOS's notification sound) unless
 * Orbit's window is in front showing that very session, since he works in Orbit and another session waiting is news even
 * then; while Orbit is not in front, its Dock icon bounces too.
 */

export interface AttentionDeps {
  /** Shows a notice on the desktop; absent when this Mac shows no notifications from Orbit. */
  show?: ShowNotice
  /** Whether one of Orbit's windows has the focus. */
  focused(): boolean
  log(message: string): void
}

/** Shows `notice` on the desktop; a refusal is logged, never thrown. */
function onDesktop(deps: AttentionDeps, notice: SessionNotice): void {
  deps.show?.(notice).catch((err: unknown) => deps.log(`[orbit] could not show "${notice.title}" on the desktop: ${errorMessage(err)}`))
}

/** The notice for a card entering Needs you: why it waits (when known), and the session it is. */
export const needsYouNotice = (item: NeedsYouItem, link: string): SessionNotice => ({
  title: 'Needs you',
  body: item.reason ? NEEDS_YOU_LABEL[item.reason] : '',
  session: item.title,
  link,
  needsYou: true,
})

export interface NeedsYouNoticeDeps extends AttentionDeps {
  /** Lists a notice in the bell (Notifications.addSessionNotice); it may throw (the database). */
  keep(notice: SessionNotice): void
  /** When this Orbit started (epoch ms): a card whose newest activity is older was waiting before, and is not told. */
  startedAt: number
  /** Whether the card's session is open in Orbit's thread view, under its key or any other it shows under; it may throw (the database). */
  viewing(item: NeedsYouItem): boolean
  /** Bounces Orbit's Dock icon once, asking for attention (macOS bounces only while Orbit is not in front). */
  bounce(): void
}

/** Whether he is looking at the card's thread; a check that fails is logged and counts as not, so the notice still shows. */
function viewing(deps: NeedsYouNoticeDeps, item: NeedsYouItem): boolean {
  try {
    return deps.viewing(item)
  } catch (err) {
    deps.log(`[orbit] could not tell whether a Needs you session is on screen: ${errorMessage(err)}`)
    return false
  }
}

/**
 * Notices for cards entering the board's Needs you column, read from each new read of the column (seen). A card is told
 * once each time it enters, never again while it stays: it stays the same card while either its board key or the
 * session it opens was waiting at the last read, so a group whose waiting member changes, a card grouped or ungrouped,
 * and a run given its provider session are not told again. A card with no link yet is told once it has one. One whose
 * newest activity is from before Orbit started (what waited across a restart) is not told.
 */
export class NeedsYouNotices {
  private waiting = new Set<string>()

  constructor(private readonly deps: NeedsYouNoticeDeps) {}

  seen(items: readonly NeedsYouItem[]): void {
    const before = this.waiting
    this.waiting = new Set()
    for (const item of items) {
      // Not noted until it has a link, so it is told once it does.
      if (!item.link) continue
      this.waiting.add(item.card).add(item.opens)
      if (before.has(item.card) || before.has(item.opens) || item.since < this.deps.startedAt) continue
      const notice = needsYouNotice(item, item.link)
      try {
        this.deps.keep(notice)
      } catch (err) {
        this.deps.log(`[orbit] a Needs you notification could not be listed in the bell: ${errorMessage(err)}`)
      }
      // Its thread open in Orbit's focused window: he is looking at it.
      const focused = this.deps.focused()
      if (!focused || !viewing(this.deps, item)) onDesktop(this.deps, notice)
      if (!focused) this.deps.bounce()
    }
  }
}

/** The settings key holding the update last shown on the desktop. */
export const UPDATE_SHOWN_KEY = 'notifications.updateShown'

export interface UpdateNoticeDeps extends AttentionDeps {
  /** The update last shown on the desktop, kept across launches; null when none was. */
  shown(): string | null
  markShown(version: string): void
}

/**
 * The desktop notice for a downloaded update, once per version (the bell lists it itself: Notifications). It names no
 * session: `show` is one whose click brings Orbit forward, where the update waits. The version is noted shown even while Orbit's window is in front, as
 * the window shows the update then.
 */
export function updateNotices(deps: UpdateNoticeDeps): (state: UpdateState) => void {
  return ({ ready }) => {
    if (ready === null) return
    // Its bookkeeping (the settings table) failing is logged, never thrown into the updater that told it.
    try {
      if (deps.shown() === ready) return
      deps.markShown(ready)
    } catch (err) {
      deps.log(`[orbit] could not note the update notification as shown: ${errorMessage(err)}`)
      return
    }
    if (!deps.focused()) onDesktop(deps, { title: updateTitle(ready), body: 'Restart Orbit to install it.', session: '', link: '' })
  }
}
