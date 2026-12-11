import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../shared/errors'
import { isRecord, isStrings } from '../shared/guards'
import { versionOrder } from '../shared/models'
import {
  type OrbitNotification,
  type Release,
  type ReleaseNotification,
  type ReleaseNotes,
  releaseTitle,
  sessionNoticeId,
  type SessionNotification,
  type ShownThrough,
  type UpdateNotification,
  updateNotification,
} from '../shared/notifications'
import { readTextSync } from './jsonl'
import type { SessionNotice } from './notices'
import { stmt, transaction } from './store/db'
import { getSetting, setSetting } from './store/settings'

/** A released build's version: X.Y.Z, no prerelease part. */
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/
/** A version in the bundled history: X.Y.Z, or a dry run's X.Y.Z-prerelease (0.0.0-dryrun). */
const HISTORY_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/
const DAY = /^\d{4}-\d{2}-\d{2}$/

/** The first released version that launched on this Mac: releases after it are news. */
export const FIRST_SEEN_VERSION_KEY = 'notifications.firstSeenVersion'
/** The newest release whose notification has been read: releases after it are unread. */
export const LAST_READ_VERSION_KEY = 'notifications.lastReadVersion'
/** The downloaded update whose notification has been read (the bell or the menu showed it). */
export const LAST_READ_UPDATE_KEY = 'notifications.lastReadUpdate'
/** The most notifications listed (and session notifications kept); older ones are left out. */
export const MAX_NOTIFICATIONS = 50

/**
 * The bundled release history: out/release-notes.json, beside the main bundle's folder (`mainDir`, out/main: the app
 * entry's own __dirname, as the preload's path is found, since a shared chunk may sit deeper), so the same path holds in
 * the packaged app (inside app.asar, which Electron's fs reads) and in a build run from the repo. The release build
 * writes it; a dev build has none.
 */
export const releaseNotesFile = (mainDir: string): string => join(mainDir, '..', 'release-notes.json')

/** A release as the history must give it: a dotted version, a YYYY-MM-DD date, and at least one note. */
const isRelease = (v: unknown): v is Release =>
  isRecord(v) &&
  typeof v['version'] === 'string' &&
  HISTORY_VERSION.test(v['version']) &&
  typeof v['date'] === 'string' &&
  DAY.test(v['date']) &&
  isStrings(v['notes']) &&
  v['notes'].length > 0

/**
 * The release history at `file`. A missing file is no history (`releases` null, no error); one that is there but cannot
 * be read, or is not JSON of the history's shape, is an error that names the file and says why.
 */
export function readReleaseNotes(file: string): ReleaseNotes {
  try {
    const text = readTextSync(file)
    if (text === null) return { releases: null, error: null }
    const parsed: unknown = JSON.parse(text)
    const releases: unknown = isRecord(parsed) ? parsed['releases'] : undefined
    if (!Array.isArray(releases)) throw new Error('no releases list')
    const bad = releases.findIndex((r) => !isRelease(r))
    if (bad >= 0) throw new Error(`release ${bad + 1} is not an X.Y.Z version, a YYYY-MM-DD date and a list of notes`)
    return { releases: releases as Release[], error: null }
  } catch (err) {
    return { releases: null, error: `The release notes at ${file} do not read: ${errorMessage(err)}` }
  }
}

/**
 * The history at `file`, read the first time it is asked for and kept: it cannot change while Orbit runs. An error is
 * logged once, when it is read.
 */
export function releaseNotesLoader(file: string): () => ReleaseNotes {
  let notes: ReleaseNotes | undefined
  return () => {
    if (notes) return notes
    notes = readReleaseNotes(file)
    if (notes.error) console.error(`[orbit] ${notes.error}`)
    return notes
  }
}

/** When a notification happened, to order the list: a session's when it was sent, a release's the start of its day (UTC). */
const orderOf = (n: ReleaseNotification | SessionNotification): number => Date.parse(n.kind === 'session' ? n.at : `${n.date}T00:00:00Z`)

interface NoticeRow {
  id: number
  title: string
  body: string
  session: string
  link: string
  read: number
  created_at: number
  needs_you: number
}

/**
 * Orbit's notifications, newest first, at most MAX_NOTIFICATIONS, of two kinds.
 *
 * Releases are derived when read: one per release in the bundled history after the first version seen here, up to the
 * running one. A release is unread until its version passes the last read. Only those two versions are kept (in the
 * data root's settings table), so a note rewritten in a later history shows its new text. Neither ever moves back, so a
 * dev build (version 0.1.0) changes nothing.
 *
 * Sessions' notifications (the notify tool, and a session entering Needs you) are kept as sent in the session_notices
 * table, the newest MAX_NOTIFICATIONS of them, each unread until marked read.
 *
 * A downloaded update waiting for a restart (`ready`) is listed first while it waits, unread until marked read (the
 * version read is kept in the settings table), and goes once the restart installs it.
 *
 * `onChange` hears a notification kept and marking read, so the bell can follow them.
 */
export class Notifications {
  constructor(
    private readonly db: DatabaseSync,
    /** The running Orbit's version. */
    private readonly version: string,
    private readonly history: () => ReleaseNotes,
    private readonly hooks: {
      /** Hears a notification kept, and marking read. */
      onChange?: () => void
      /** The downloaded update a restart installs, or null when none waits. */
      ready?: () => string | null
    } = {},
  ) {}

  private onChange(): void {
    this.hooks.onChange?.()
  }

  private ready(): string | null {
    return this.hooks.ready?.() ?? null
  }

  /**
   * At launch: the first launch of a released build (a plain X.Y.Z version whose own release is in the history it
   * carries) records its version as the first seen, so nothing before it is news. A dev build carries no history (or a
   * stale one without its version) and a dry run's build is 0.0.0-dryrun, so neither takes that place.
   */
  noteLaunch(): void {
    if (
      getSetting(this.db, FIRST_SEEN_VERSION_KEY) === null &&
      RELEASE_VERSION.test(this.version) &&
      this.history().releases?.some((r) => r.version === this.version)
    ) {
      setSetting(this.db, FIRST_SEEN_VERSION_KEY, this.version)
    }
  }

  /** Keeps a notification about a session, unread, letting the oldest past MAX_NOTIFICATIONS go. */
  addSessionNotice(notice: SessionNotice, at: number = Date.now()): void {
    transaction(this.db, () => {
      const { lastInsertRowid } = stmt(this.db, 'INSERT INTO session_notices (title, body, session, link, created_at, needs_you) VALUES (?, ?, ?, ?, ?, ?)').run(
        notice.title,
        notice.body,
        notice.session,
        notice.link,
        at,
        notice.needsYou ? 1 : 0,
      )
      // Ids only count up (AUTOINCREMENT), so the newest MAX_NOTIFICATIONS are the ids above this.
      stmt(this.db, 'DELETE FROM session_notices WHERE id <= ?').run(Number(lastInsertRowid) - MAX_NOTIFICATIONS)
    })
    this.onChange()
  }

  /**
   * Every notification, newest first: a waiting update, then the releases since the first version seen (none before one
   * is, or without a readable history) and the sessions'.
   */
  list(): OrbitNotification[] {
    const update = this.update()
    const rest = [...this.releases(), ...this.sessionNotices()].sort((a, b) => orderOf(b) - orderOf(a))
    return [...(update ? [update] : []), ...rest].slice(0, MAX_NOTIFICATIONS)
  }

  /**
   * Marks the notifications a list showed (`shown`; everything when not given) read: the newest release listed (or the
   * running version) becomes the last read, never an older one; the waiting update, when it is the one shown; and the
   * sessions' up to the newest shown. One that arrived since stays unread.
   */
  markAllRead(shown?: ShownThrough): void {
    const sessionsThrough = shown?.sessions
    const update = this.update()
    const updateRead = update !== null && !update.read && (shown === undefined || shown.update === update.version)
    if (updateRead) setSetting(this.db, LAST_READ_UPDATE_KEY, update.version)
    const newest = this.releases()[0]?.version ?? this.version
    const lastRead = getSetting(this.db, LAST_READ_VERSION_KEY)
    const releasesRead = lastRead === null || versionOrder(newest, lastRead) > 0
    if (releasesRead) setSetting(this.db, LAST_READ_VERSION_KEY, newest)
    const noticesRead =
      sessionsThrough !== null &&
      Number(
        (sessionsThrough === undefined
          ? stmt(this.db, 'UPDATE session_notices SET read = 1 WHERE read = 0').run()
          : stmt(this.db, 'UPDATE session_notices SET read = 1 WHERE read = 0 AND id <= ?').run(sessionsThrough)
        ).changes,
      ) > 0
    if (updateRead || releasesRead || noticesRead) this.onChange()
  }

  private update(): UpdateNotification | null {
    const version = this.ready()
    if (version === null) return null
    return updateNotification(version, getSetting(this.db, LAST_READ_UPDATE_KEY) === version)
  }

  private releases(): ReleaseNotification[] {
    const first = getSetting(this.db, FIRST_SEEN_VERSION_KEY)
    if (first === null) return []
    const lastRead = getSetting(this.db, LAST_READ_VERSION_KEY)
    return (this.history().releases ?? [])
      .filter((r) => versionOrder(r.version, first) > 0 && versionOrder(r.version, this.version) <= 0)
      .slice(0, MAX_NOTIFICATIONS)
      .map((r) => ({
        id: `release:${r.version}`,
        kind: 'release',
        title: releaseTitle(r.version),
        version: r.version,
        notes: r.notes,
        date: r.date,
        read: lastRead !== null && versionOrder(r.version, lastRead) <= 0,
      }))
  }

  private sessionNotices(): SessionNotification[] {
    const rows = stmt(this.db, 'SELECT * FROM session_notices ORDER BY id DESC').all() as unknown as NoticeRow[]
    return rows.map((r) => ({
      id: sessionNoticeId(r.id),
      kind: 'session',
      title: r.title,
      body: r.body,
      session: r.session,
      link: r.link,
      at: new Date(r.created_at).toISOString(),
      read: r.read === 1,
      needsYou: r.needs_you === 1,
    }))
  }
}
