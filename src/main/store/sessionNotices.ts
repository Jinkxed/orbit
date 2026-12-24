import type { DatabaseSync } from 'node:sqlite'
import type { SendingId } from '../../shared/sending'
import type { SessionNotice } from '../notices'
import { stmt } from './sqlite'

/** The most notifications listed (and session notifications kept); older ones are left out. */
export const MAX_NOTIFICATIONS = 50

/** A notice the bell keeps (session_notices), from when. A sending notice names its setting (SendingId) and waits to be shown on the desktop. */
export type KeptNotice = SessionNotice & { at: number; sending?: SendingId }

/** Keeps a notice in the bell, unread, letting the oldest past MAX_NOTIFICATIONS go. Run inside a transaction. */
export function keepNotice(db: DatabaseSync, notice: KeptNotice): void {
  stmt(db, 'INSERT INTO session_notices (title, body, session, link, created_at, needs_you, sending, shown) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    notice.title,
    notice.body,
    notice.session,
    notice.link,
    notice.at,
    notice.needsYou ? 1 : 0,
    notice.sending ?? null,
    notice.sending ? 0 : 1,
  )
  // Visits and replacement alerts leave gaps in the ids. Count only notices still in the bell.
  stmt(db, 'DELETE FROM session_notices WHERE id IN (SELECT id FROM session_notices ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?)').run(MAX_NOTIFICATIONS)
}
