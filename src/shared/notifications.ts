/**
 * Orbit's own notifications (the bell in the navigation), and the release history the packaged app carries. Each
 * notification has a kind: `release` (what a newly installed version brought) and `session` (a notification a session
 * sent, the same one macOS shows).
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

/** A notification a session sent (the notify tool): what it says, the session it is from, and the link that opens it. */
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
}

const SESSION_PREFIX = 'session:'

/** A session notification's id: `session:<n>`. */
export const sessionNoticeId = (n: number): string => `${SESSION_PREFIX}${n}`

/** A session notification's number, the n in its id (sessionNoticeId). */
export const sessionNoticeNumber = (n: SessionNotification): number => Number(n.id.slice(SESSION_PREFIX.length))

/** The newest session notification in `list` by its number, or null when it has none. */
export function newestSessionNotice(list: readonly OrbitNotification[]): number | null {
  let newest: number | null = null
  for (const n of list) if (n.kind === 'session') newest = Math.max(newest ?? 0, sessionNoticeNumber(n))
  return newest
}

/** Every kind of notification the bell lists. */
export type OrbitNotification = ReleaseNotification | SessionNotification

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
