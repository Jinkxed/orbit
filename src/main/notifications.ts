import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { gt } from 'semver'
import { errorMessage } from '../shared/errors'
import { isRecord, isStrings } from '../shared/guards'
import { versionOrder } from '../shared/models'
import {
  type KeptNotification,
  keptNoticeId,
  type OrbitNotification,
  pluginUpdateTitle,
  type Release,
  type ReleaseNotification,
  type ReleaseNotes,
  releaseTitle,
  type SendingNotification,
  type ShownThrough,
  type UpdateNotification,
  updateNotification,
} from '../shared/notifications'
import { parseOrbitUrl } from '../shared/orbitLinks'
import { isSendingId, SENDING } from '../shared/sending'
import type { SettingKey } from '../shared/settingKeys'
import { readTextSync } from './jsonl'
import type { SessionNotice } from './notices'
import { afterCommit, stmt, transaction } from './store/db'
import { keepNotice, MAX_NOTIFICATIONS } from './store/sessionNotices'
import { getSetting, setSetting } from './store/settings'

export { MAX_NOTIFICATIONS }

/** A released build's version: X.Y.Z, no prerelease part. */
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/
/** A version in the bundled history: X.Y.Z, or a dry run's X.Y.Z-prerelease (0.0.0-dryrun). */
const HISTORY_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/
const DAY = /^\d{4}-\d{2}-\d{2}$/
const PLUGIN_UPDATE_LINK = 'plugin-update:'

/** The first released version that launched on this Mac: releases after it are news. */
export const FIRST_SEEN_VERSION_KEY = 'notifications.firstSeenVersion'
/** The newest release whose notification has been read: releases after it are unread. */
export const LAST_READ_VERSION_KEY = 'notifications.lastReadVersion'
/** The downloaded update whose notification has been read (the bell or the menu showed it). */
export const LAST_READ_UPDATE_KEY = 'notifications.lastReadUpdate'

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

const releaseTime = (r: Release): string | undefined => typeof r.at === 'string' && Number.isFinite(Date.parse(r.at)) ? r.at : undefined

/** Only older release histories lack the time of day. */
const orderOf = (n: OrbitNotification): number => Date.parse(n.kind === 'release' ? n.at ?? n.date : n.at)

/** Removing an alert never answers its request. A later notice from the same session starts fresh. */
export function clearSessionNotices(db: DatabaseSync, link: string): boolean {
  return Number(stmt(db, 'DELETE FROM session_notices WHERE link = ?').run(link).changes) > 0
}

interface NoticeRow {
  id: number
  title: string
  body: string
  session: string
  link: string
  read: number
  created_at: number
  needs_you: number
  sending: string | null
}

/**
 * Orbit's notifications, newest first, at most MAX_NOTIFICATIONS.
 *
 * Releases are derived when read: one per release in the bundled history after the first version seen here, up to the
 * running one. A release is unread until its version passes the last read. Only those two versions are kept (in the
 * data root's settings table), so a note rewritten in a later history shows its new text. Neither ever moves back, so a
 * dev build (version 0.1.0) changes nothing.
 *
 * Sessions' notifications (the notify tool, and a session entering Needs you) are kept as sent in the session_notices
 * table, the newest MAX_NOTIFICATIONS of them, each unread until marked read. A session's Needs you notices are one: each
 * new one replaces its older ones, so the bell says what waits on Chad rather than every approval a session ever asked
 * for. Orbit's notices of a setting starting to send session content (setSetting keeps them) share that table and its
 * numbering, with no session. Plugin updates share it too, one per installed plugin.
 *
 * A downloaded update waiting for a restart (`ready`) is listed from when it became ready, unread until marked read (the
 * version read is kept in the settings table), and goes once the restart installs it.
 *
 * `onChange` hears when notifications are kept, removed, or marked read.
 */
export class Notifications {
  constructor(
    private readonly db: DatabaseSync,
    /** The running Orbit's version. */
    private readonly version: string,
    private readonly history: () => ReleaseNotes,
    private readonly hooks: {
      /** Hears when notifications are kept, removed, or marked read. */
      onChange?: () => void
    } = {},
  ) {}

  private onChange(): void {
    this.hooks.onChange?.()
  }

  private installedAt?: string
  private ready: { version: string; at: string } | null = null

  /** Other updater progress must not bump a waiting download back to the top. */
  setReady(version: string | null, at = Date.now()): void {
    if (version === (this.ready?.version ?? null)) return
    this.ready = version === null ? null : { version, at: new Date(at).toISOString() }
    this.onChange()
  }

  /**
   * At launch: the first launch of a released build (a plain X.Y.Z version whose own release is in the history it
   * carries) records its version as the first seen, so nothing before it is news. A dev build carries no history (or a
   * stale one without its version) and a dry run's build is 0.0.0-dryrun, so neither takes that place.
   * Return whether this is the first release seen here so other launch work can tell an upgrade from a new install.
   */
  noteLaunch(now = Date.now()): 'first' | 'returning' | undefined {
    // Only a strictly later visit or done mark can retire a saved notice. Neither the bell's read bit
    // nor a run's output_seen_at (also set while the window is hidden) proves a visit.
    transaction(this.db, () => {
      const remove = stmt(this.db, `DELETE FROM session_notices WHERE link = ?1 AND (
        EXISTS (SELECT 1 FROM runs WHERE provider = ?2 AND native_ref = ?3
          AND managed_result IS NOT 'done' AND done_at > session_notices.created_at)
        OR EXISTS (SELECT 1 FROM external_sessions WHERE provider = ?2 AND native_ref = ?3
          AND (marked_done_at > session_notices.created_at OR seen_at > session_notices.created_at))
      )`)
      for (const { link } of stmt(this.db, 'SELECT DISTINCT link FROM session_notices').all()) {
        if (typeof link !== 'string') continue
        const session = parseOrbitUrl(link)
        if (session) remove.run(link, session.provider, session.ref)
      }
    })
    if (!RELEASE_VERSION.test(this.version)) return
    const current = this.history().releases?.find((r) => r.version === this.version)
    if (!current) return
    const first = getSetting(this.db, FIRST_SEEN_VERSION_KEY) === null
    if (first) setSetting(this.db, FIRST_SEEN_VERSION_KEY, this.version)
    // The build precedes publication. Its own bell entry arrives on the first launch of this version.
    // A later bundle knows the actual publication time. Date-only histories keep their original day.
    if (releaseTime(current)) {
      const key: SettingKey = `notifications.installed.${this.version}`
      const at = getSetting(this.db, key)
      if (at && Number.isFinite(Date.parse(at))) this.installedAt = at
      else {
        this.installedAt = new Date(now).toISOString()
        setSetting(this.db, key, this.installedAt)
      }
    }
    return first ? 'first' : 'returning'
  }

  /**
   * Keeps a notification about a session, unread, letting the oldest past MAX_NOTIFICATIONS go. A Needs you notice
   * replaces the session's (its link's) older ones.
   */
  addSessionNotice(notice: SessionNotice, at: number = Date.now()): void {
    transaction(this.db, () => {
      if (notice.needsYou) stmt(this.db, 'DELETE FROM session_notices WHERE needs_you = 1 AND link = ?').run(notice.link)
      keepNotice(this.db, { ...notice, at })
    })
    this.onChange()
  }

  /** Keeps the latest available plugin version. Returns true when a new unread notice was added. */
  pluginUpdate(key: string, name: string, version: string | null): boolean {
    const link = PLUGIN_UPDATE_LINK + key
    if (version === null) {
      if (clearSessionNotices(this.db, link)) afterCommit(this.db, () => this.onChange())
      return false
    }
    const added = transaction(this.db, () => {
      const existing = stmt(this.db, 'SELECT body FROM session_notices WHERE link = ?').get(link)
      if (typeof existing?.body === 'string' && !gt(version, existing.body)) return false
      clearSessionNotices(this.db, link)
      keepNotice(this.db, { title: pluginUpdateTitle(name, version), body: version, session: '', link, at: Date.now() })
      return true
    })
    if (added) afterCommit(this.db, () => this.onChange())
    return added
  }

  /**
   * The sending notices (store/settings.ts setSetting keeps them, in the bell from then on) not yet shown on the desktop,
   * oldest first, each marked shown as it is taken, so each is shown once: at the turn-on, or at the next launch when
   * it came before the app could show it (a write at startup, or the last run quit first). Hears onChange, so the bell lists any taken.
   */
  takeUnshownSending(): SendingNotification[] {
    const taken = transaction(this.db, () => {
      const rows = stmt(this.db, 'SELECT * FROM session_notices WHERE shown = 0 AND sending IS NOT NULL ORDER BY id').all() as unknown as NoticeRow[]
      stmt(this.db, 'UPDATE session_notices SET shown = 1 WHERE shown = 0').run()
      return rows.map(keptNotice).filter((n) => n.kind === 'sending')
    })
    if (taken.length) this.onChange()
    return taken
  }

  /** Apply the limit after merging all kinds by time. */
  list(): OrbitNotification[] {
    const update = this.update()
    const list = [...(update ? [update] : []), ...this.releases(), ...this.keptNotices()]
    return list.sort((a, b) => orderOf(b) - orderOf(a)).slice(0, MAX_NOTIFICATIONS)
  }

  /**
   * Marks the notifications a list showed (`shown`; everything when not given) read: the newest release listed (or the
   * running version) becomes the last read, never an older one; the waiting update, when it is the one shown; and the
   * kept notices up to the newest shown. One that arrived since stays unread.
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
    if (!this.ready) return null
    const { version, at } = this.ready
    return updateNotification(version, getSetting(this.db, LAST_READ_UPDATE_KEY) === version, at)
  }

  private releases(): ReleaseNotification[] {
    const first = getSetting(this.db, FIRST_SEEN_VERSION_KEY)
    if (first === null) return []
    const lastRead = getSetting(this.db, LAST_READ_VERSION_KEY)
    return (this.history().releases ?? [])
      .filter((r) => versionOrder(r.version, first) > 0 && versionOrder(r.version, this.version) <= 0)
      .map((r) => ({
        id: `release:${r.version}`,
        kind: 'release',
        title: releaseTitle(r.version),
        version: r.version,
        notes: r.notes,
        date: r.date,
        at: r.version === this.version && this.installedAt ? this.installedAt : releaseTime(r),
        read: lastRead !== null && versionOrder(r.version, lastRead) <= 0,
      }))
  }

  private keptNotices(): KeptNotification[] {
    const rows = stmt(this.db, 'SELECT * FROM session_notices ORDER BY id DESC').all() as unknown as NoticeRow[]
    return rows.map(keptNotice)
  }
}

/** A session_notices row as the bell lists it. */
function keptNotice(r: NoticeRow): KeptNotification {
  const at = new Date(r.created_at).toISOString()
  const read = r.read === 1
  if (isSendingId(r.sending)) {
    return { id: keptNoticeId('sending', r.id), kind: 'sending', title: r.title, body: r.body, section: SENDING[r.sending].section, at, read }
  }
  if (r.session === '' && r.link.startsWith(PLUGIN_UPDATE_LINK)) {
    return { id: keptNoticeId('plugin-update', r.id), kind: 'plugin-update', title: r.title, version: r.body, section: 'plugins', at, read }
  }
  return { id: keptNoticeId('session', r.id), kind: 'session', title: r.title, body: r.body, session: r.session, link: r.link, at, read, needsYou: r.needs_you === 1 }
}
