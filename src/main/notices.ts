import { trimmedText } from '../shared/guards'
import { errorMessage } from '../shared/errors'

/**
 * Sessions' notifications (the `orbit` server's notify tool) as macOS shows them: the session's title under the
 * notification's, and a click that opens the session in Orbit.
 */

/** A notification a session asked for: what it says, which session it is from, and the orbit:// link a click opens. */
export interface SessionNotice {
  title: string
  body: string
  /** The session's title, as its card shows it. */
  session: string
  link: string
  /** True only for Orbit's own notice of a session entering Needs you; what a session sends never is. */
  needsYou?: boolean
}

/**
 * How a notification Orbit sent stands when the notify call answers: shown, or `waiting` when macOS neither showed nor
 * refused it within SHOW_WAIT_MS (most often it is asking the user to allow Orbit's notifications).
 */
export type NoticeOutcome = 'shown' | 'waiting'

/** Shows a session's notification and says how it stands; rejects with why when it cannot (none in this launch, or macOS refused it). */
export type ShowNotice = (notice: SessionNotice) => Promise<NoticeOutcome>

/**
 * Each notice listed by `keep` (Orbit's bell) first, then shown by `show`: so one macOS does not show is still listed,
 * and the refusal says so, so the agent does not send it again. A failure to list it is logged and never stops it
 * showing. Without `show` (this Mac shows no notifications from Orbit), the call says Orbit cannot show them.
 */
export function listedNotices(keep: (notice: SessionNotice) => void, show?: ShowNotice): ShowNotice {
  return async (notice) => {
    let listed = true
    try {
      keep(notice)
    } catch (err) {
      listed = false
      console.error('[orbit] a notification could not be listed in the bell:', err)
    }
    try {
      if (!show) throw new Error('Orbit cannot show notifications in this launch.')
      return await show(notice)
    } catch (err) {
      if (!listed) throw err
      throw new Error(`${errorMessage(err)} It is listed in Orbit's notifications (the bell) all the same, so do not send it again.`)
    }
  }
}

const GRAPHEMES = new Intl.Segmenter()
export const NOTICE_TITLE_CHARS = 100
export const NOTICE_BODY_CHARS = 500

/** A notification field as text: trimmed, '' when absent (or null) or blank, refused when not text or past `max` characters (graphemes, as the user sees them). */
export function noticeText(value: unknown, name: string, max: number): string {
  if (value != null && typeof value !== 'string') throw new Error(`${name} must be text`)
  const text = trimmedText(value) ?? ''
  // Text never has more graphemes than UTF-16 units, so only longer text is counted, and only up to one past `max`.
  if (text.length > max) {
    let count = 0
    for (const _ of GRAPHEMES.segment(text)) if (++count > max) throw new Error(`${name} is longer than ${max} characters; shorten it`)
  }
  return text
}

/** The part of Electron's Notification Orbit uses, so tests can pass a fake. */
export interface NativeNotice {
  on(event: 'show' | 'click' | 'close', listener: () => void): unknown
  on(event: 'failed', listener: (event: unknown, error: string) => void): unknown
  show(): void
}

export interface NoticeDeps {
  create(options: { title: string; subtitle: string; body: string }): NativeNotice
  /** Opens the session a link names, as a link from outside Orbit does (DeepLinks.open: logged, never thrown). */
  open(link: string): void
}

/**
 * The most notifications held at once. macOS may never say a notification left Notification Center (Electron's `close`
 * is not promised), so the oldest are let go past this, and macOS then drops one let go from Notification Center once
 * it is garbage collected (Electron: only getHistory() notifications outlive their object).
 */
export const HELD_NOTICES = 50

/**
 * How long a notification waits for macOS to show or refuse it before the call answers waiting. macOS holds the first
 * one until the user answers its "Allow notifications?" prompt, which can take any time, and the agent must not stall on it.
 */
export const SHOW_WAIT_MS = 5_000

/** What the agent is told when macOS refuses a notification: most often, Orbit's notifications are turned off. */
const refused = (error: string): Error =>
  new Error(`macOS did not show the notification (${error}). Notifications from Orbit may be off: the user can turn them on in System Settings > Notifications > Orbit.`)

/**
 * Shows each notice as a native notification, settled once macOS shows it or refuses it (a refusal rejects with why, so
 * the agent can tell the user), or as waiting after SHOW_WAIT_MS. Each one is held (up to HELD_NOTICES) until it is
 * clicked or closed: Electron drops a notification's click handler once nothing references it. `held` is the set that
 * keeps them, passed in only by tests, which watch it.
 */
export function nativeNotices(deps: NoticeDeps, held = new Set<NativeNotice>()): ShowNotice {
  return (notice) =>
    new Promise<NoticeOutcome>((resolve, reject) => {
      const n = deps.create({ title: notice.title, subtitle: notice.session, body: notice.body })
      const release = () => held.delete(n)
      held.add(n)
      // One is added at a time, so at most the oldest (a Set iterates oldest first) goes.
      if (held.size > HELD_NOTICES) held.delete(held.values().next().value!)
      // Settling twice is a no-op, so a show or refusal after the wait only releases the notification.
      let settled = false
      const waited = setTimeout(() => {
        settled = true
        resolve('waiting')
      }, SHOW_WAIT_MS)
      n.on('show', () => {
        settled = true
        clearTimeout(waited)
        resolve('shown')
      })
      n.on('failed', (_event, error) => {
        clearTimeout(waited)
        release()
        // Refused after the call answered waiting (most often the user chose Don't Allow): say so in the log, at least.
        if (settled) console.warn(`[orbit] macOS refused a notification after it was sent: ${error}`)
        reject(refused(error))
      })
      n.on('close', release)
      n.on('click', () => {
        release()
        deps.open(notice.link)
      })
      try {
        n.show()
      } catch (err) {
        clearTimeout(waited)
        release()
        throw err
      }
    })
}
