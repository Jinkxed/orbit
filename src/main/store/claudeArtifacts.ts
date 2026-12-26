import type { DatabaseSync } from 'node:sqlite'
import type { ArtifactFinds } from '../tickets/claudeArtifacts'
import { stmt, transaction } from './sqlite'

/** A published Claude artifact as stored: its newest publish, the session that made it, and its newest title. */
export interface StoredArtifact {
  url: string
  title: string | null
  /** Epoch ms of its newest publish. */
  publishedAt: number
  /** The Claude session whose line published it last; null when the line named none. */
  sessionId: string | null
}

/**
 * Stores what one record's artifact results showed, each kept only when newer than what is stored (by its result
 * line's time), so records read in any order leave the newest: a publish moves published_at and its session, a title
 * (a publish's or a read's) moves the title, a delete moves deleted_at. A read or a delete of an artifact never
 * published here is kept for a publish read later, and lists nothing. True when what the tab lists changed.
 */
export function recordArtifacts(db: DatabaseSync, finds: ArtifactFinds): boolean {
  if (finds.published.length === 0 && finds.titles.length === 0 && finds.deleted.length === 0) return false
  const urls = [...new Set([...finds.published, ...finds.titles, ...finds.deleted].map((f) => f.url))]
  return transaction(db, () => {
    const before = JSON.stringify(listed(db, urls))
    const titled = (url: string, title: string | null, at: number) => {
      if (title === null) return
      stmt(
        db,
        `INSERT INTO claude_artifacts (url, title, title_at) VALUES (?, ?, ?)
         ON CONFLICT (url) DO UPDATE SET title = excluded.title, title_at = excluded.title_at
         WHERE title_at IS NULL OR excluded.title_at > title_at`,
      ).run(url, title, at)
    }
    for (const { url, title, at, by } of finds.published) {
      stmt(
        db,
        `INSERT INTO claude_artifacts (url, published_at, session_id) VALUES (?, ?, ?)
         ON CONFLICT (url) DO UPDATE SET published_at = excluded.published_at, session_id = excluded.session_id
         WHERE published_at IS NULL OR excluded.published_at > published_at`,
      ).run(url, at, by)
      titled(url, title, at)
    }
    for (const { url, title, at } of finds.titles) titled(url, title, at)
    for (const { url, at } of finds.deleted) {
      stmt(
        db,
        `INSERT INTO claude_artifacts (url, deleted_at) VALUES (?, ?)
         ON CONFLICT (url) DO UPDATE SET deleted_at = excluded.deleted_at WHERE deleted_at IS NULL OR excluded.deleted_at > deleted_at`,
      ).run(url, at)
    }
    return JSON.stringify(listed(db, urls)) !== before
  })
}

/** Which artifacts are listed, and as what. */
export const LISTED = 'published_at IS NOT NULL AND (deleted_at IS NULL OR deleted_at < published_at)'

/** How `urls` list now (those listed, with what a row shows), to tell whether a record's finds changed the tab. */
const listed = (db: DatabaseSync, urls: string[]): unknown[] =>
  stmt(db, `SELECT url, title, published_at, session_id FROM claude_artifacts WHERE url IN (SELECT value FROM json_each(?)) AND ${LISTED} ORDER BY url`).all(
    JSON.stringify(urls),
  )

/** The artifacts published and not deleted since, newest publish first. */
export function storedArtifacts(db: DatabaseSync): StoredArtifact[] {
  const rows = stmt(
    db,
    `SELECT url, title, published_at, session_id FROM claude_artifacts
     WHERE ${LISTED}
     ORDER BY published_at DESC, url`,
  ).all() as { url: string; title: string | null; published_at: number; session_id: string | null }[]
  return rows.map((r) => ({ url: r.url, title: r.title, publishedAt: r.published_at, sessionId: r.session_id }))
}
