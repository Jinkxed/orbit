import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../shared/errors'
import { isRecord, isStrings } from '../shared/guards'
import { versionOrder } from '../shared/models'
import { type OrbitNotification, type Release, type ReleaseNotes, releaseTitle } from '../shared/notifications'
import { readTextSync } from './jsonl'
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
/** The most notifications listed; older releases are left out. */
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

/**
 * Orbit's notifications, derived when read: one `release` notification per release in the bundled history after the
 * first version seen here, up to the running one, newest first, at most MAX_NOTIFICATIONS. A release is unread until
 * its version passes the last read. Only those two versions are kept (in the data root's settings table), so a note
 * rewritten in a later history shows its new text. Neither ever moves back, so a dev build (version 0.1.0) changes
 * nothing. `onChange` hears marking read, so the bell can follow it.
 */
export class Notifications {
  constructor(
    private readonly db: DatabaseSync,
    /** The running Orbit's version. */
    private readonly version: string,
    private readonly history: () => ReleaseNotes,
    private readonly onChange: () => void = () => {},
  ) {}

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

  /** Every notification, newest first; none before a first version is seen, or without a readable history. */
  list(): OrbitNotification[] {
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

  /** Marks every notification read: the newest listed (or the running version) becomes the last read, never an older one. */
  markAllRead(): void {
    const newest = this.list()[0]?.version ?? this.version
    const lastRead = getSetting(this.db, LAST_READ_VERSION_KEY)
    if (lastRead !== null && versionOrder(newest, lastRead) <= 0) return
    setSetting(this.db, LAST_READ_VERSION_KEY, newest)
    this.onChange()
  }
}
