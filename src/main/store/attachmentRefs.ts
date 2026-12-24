import type { DatabaseSync } from 'node:sqlite'
import { stmt } from './sqlite'
import { getSetting, setSetting } from './settings'

/** The setting that keeps when the record of named attachments began (epoch ms). */
export const ATTACHMENT_REFS_SINCE_KEY = 'retention.attachmentRefsSince'

/**
 * Notes saved attachments, by id (the uuid a file is saved under), as named: a reply's files as it goes into a live
 * session (which no event records), and the files the retention sweep found a stored message event to name (so it does
 * not read the events for them again).
 */
export function noteAttachmentRefs(db: DatabaseSync, ids: readonly string[]): void {
  if (ids.length > 0) stmt(db, 'INSERT OR IGNORE INTO attachment_refs (id) SELECT value FROM json_each(?)').run(JSON.stringify(ids))
}

/** Which of these saved attachments (by id) the record names. */
export function attachmentRefsAmong(db: DatabaseSync, ids: readonly string[]): Set<string> {
  const rows = stmt(db, 'SELECT id FROM attachment_refs WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as { id: string }[]
  return new Set(rows.map((r) => r.id))
}

/**
 * The next `rows` events after rowid `after` (fewer at the end): the payloads of the message events among them that
 * contain `fragment` (what every saved path contains), and the rowid of the last. Null when no event comes after
 * `after`. Message events only: the one kind that records what Orbit sent. By rowid, so however long one run is, a read
 * visits at most `rows` events.
 */
export function messagesNaming(db: DatabaseSync, fragment: string, after: number, rows: number): { payloads: string[]; through: number } | null {
  const slice = stmt(
    db,
    `SELECT rowid AS through, CASE WHEN type = 'message' AND instr(payload, ?) > 0 THEN payload END AS payload
     FROM events WHERE rowid > ? ORDER BY rowid LIMIT ?`,
  ).all(fragment, after, rows) as { through: number; payload: string | null }[]
  const last = slice.at(-1)
  return last ? { payloads: slice.flatMap((r) => r.payload ?? []), through: last.through } : null
}

/**
 * When the record began (epoch ms), set to `now` when the setting holds no time yet (the first pass, or the setting was
 * lost). Nothing saved before then is ever taken as unnamed: a reply sent into a live session before replies were noted
 * is named nowhere Orbit can read.
 */
export function getOrSetAttachmentRefsSince(db: DatabaseSync, now: number): number {
  const kept = Number(getSetting(db, ATTACHMENT_REFS_SINCE_KEY))
  if (Number.isFinite(kept) && kept > 0) return kept
  setSetting(db, ATTACHMENT_REFS_SINCE_KEY, String(now))
  return now
}
