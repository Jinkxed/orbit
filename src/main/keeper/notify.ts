import { execFile } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import { workNoticeEnabled, type WorkNoticeKey } from '../../shared/workNotices'
import { dbPath } from '../paths'
import { getSetting } from '../store/settings'

/**
 * The longest run title a keeper's notification carries, in characters: a longer one is cut (clipTitle), so the titles a
 * keeper's config holds stay within its size limit (trust.ts CONFIG_MAX_BYTES).
 */
export const TITLE_MAX_CHARS = 200

/** `title` cut to TITLE_MAX_CHARS characters, its last one an ellipsis, when it is longer. */
export function clipTitle(title: string): string {
  const chars = [...title]
  return chars.length <= TITLE_MAX_CHARS ? title : `${chars.slice(0, TITLE_MAX_CHARS - 1).join('')}\u2026`
}

/** A keeper's automatic macOS notification. Injectable, so tests post none. */
export type Notify<Body = string> = (title: string, body: Body, key: WorkNoticeKey) => void

/** A detached process reads the current preference only when an alert is due. */
export function keeperNotices(
  log: (message: string) => void,
  show = (title: string, body: string) => notify(title, body, log),
): Notify<string | (() => string)> {
  return (title, body, key) => {
    let value: string | null = null
    try {
      const db = new DatabaseSync(dbPath(), { readOnly: true })
      try {
        value = getSetting(db, key)
      } finally {
        db.close()
      }
    } catch (err) {
      log(`[keeper] could not read notification preference: ${errorMessage(err)}`)
    }
    if (workNoticeEnabled(key, value)) show(title, typeof body === 'function' ? body() : body)
  }
}

/**
 * A macOS notification through `osascript`, fire and forget. Title and body go in as script arguments, never spliced
 * into the script, so no text in them can change what runs. A failure is logged, not thrown: a missed notification
 * must not end the keeper.
 */
export function notify(title: string, body: string, log: (message: string) => void = console.error): void {
  const script = ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run']
  execFile('/usr/bin/osascript', [...script, title, body], { timeout: 10_000 }, (err) => {
    if (err) log(`[keeper] notification failed: ${errorMessage(err)}`)
  })
}
