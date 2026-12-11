/**
 * Orbit's own notifications (the bell in the navigation), and the release history the packaged app carries. Each
 * notification has a kind: `release` (what a newly installed version brought), `update` (a downloaded update waiting for
 * a restart) and `session` (a notification about a session: one it sent, or one entering Needs you, the same one macOS
 * shows).
 */

/** A release Orbit was updated to since it was first installed here, with its notes from the bundled history. */
export interface ReleaseNotification {
  /** `release:<version>`, so a version is never announced twice. */
  id: string
  kind: 'release'
  /** "What's new in Orbit 0.1.110" */
  title: string
  version: string
  /** The release's notes, one line each. */
  notes: string[]
  /** The release's date, YYYY-MM-DD. */
  date: string
  read: boolean
}

/** A downloaded update, which a restart installs: listed while it waits, unread until the bell or menu showed it. */
export interface UpdateNotification {
  /** `update:<version>` */
  id: string
  kind: 'update'
  /** "Orbit 0.1.150 is ready to install" */
  title: string
  version: string
  read: boolean
}

/** An update notification's title. */
export const updateTitle = (version: string): string => `Orbit ${version} is ready to install`

/** The notification for downloaded update `version`. */
export const updateNotification = (version: string, read: boolean): UpdateNotification => ({
  id: `update:${version}`,
  kind: 'update',
  title: updateTitle(version),
  version,
  read,
})

/**
 * A notification about a session (the notify tool, or the session entering Needs you): what it says, the session it is
 * about, and the link that opens it.
 */
export interface SessionNotification {
  /** `session:<n>`, n counting up as they are sent. */
  id: string
  kind: 'session'
  title: string
  /** '' when it said only its title. */
  body: string
  /** The sending session's title when it was sent. */
  session: string
  /** The orbit:// link that opens the session. */
  link: string
  /** When it was sent, ISO. */
  at: string
  read: boolean
  /** Orbit's notice of the session entering Needs you, not something the session sent. */
  needsYou: boolean
}

const SESSION_PREFIX = 'session:'

/** A session notification's id: `session:<n>`. */
export const sessionNoticeId = (n: number): string => `${SESSION_PREFIX}${n}`

/** A session notification's number, the n in its id (sessionNoticeId). */
export const sessionNoticeNumber = (n: SessionNotification): number => Number(n.id.slice(SESSION_PREFIX.length))

/**
 * What a list of notifications showed, so marking it read stops there and what arrived since stays unread: its newest
 * session notification's number, and its update's version (each null when it showed none).
 */
export interface ShownThrough {
  sessions: number | null
  update: string | null
}

/** What `list` shows (ShownThrough). */
export function shownThrough(list: readonly OrbitNotification[]): ShownThrough {
  let sessions: number | null = null
  let update: string | null = null
  for (const n of list) {
    if (n.kind === 'session') sessions = Math.max(sessions ?? 0, sessionNoticeNumber(n))
    else if (n.kind === 'update') update = n.version
  }
  return { sessions, update }
}

/** Every kind of notification the bell lists. */
export type OrbitNotification = ReleaseNotification | UpdateNotification | SessionNotification

/**
 * How a notification looks in the bell and the menu bar's menu, so what waits on Chad stands apart from news: a session
 * waiting on him (`needs-you`), any other session's (`session`), a downloaded update and a release.
 */
export type NoticeTone = 'needs-you' | 'session' | 'update' | 'release'

export const noticeTone = (n: OrbitNotification): NoticeTone => (n.kind === 'session' ? (n.needsYou ? 'needs-you' : 'session') : n.kind)

/** One published release in the bundled history. */
export interface Release {
  version: string
  /** YYYY-MM-DD */
  date: string
  /** Its notes, one line each; a release with nothing to tell says "Behind-the-scenes fixes and improvements.". */
  notes: string[]
}

/**
 * The release history this copy of Orbit carries (out/release-notes.json, written by the release build), newest first.
 * `releases` is null when there is none to show: the file is not there (a dev build), or `error` says why it did not read.
 */
export interface ReleaseNotes {
  releases: Release[] | null
  error: string | null
}

/** A release notification's title. */
export const releaseTitle = (version: string): string => `What's new in Orbit ${version}`
