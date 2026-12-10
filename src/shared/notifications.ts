/**
 * Orbit's own notifications (the bell in the navigation), and the release history the packaged app carries. Each
 * notification has a kind; `release` (what a newly installed version brought) is the first, and more kinds join the
 * union as they come.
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

/** Every kind of notification the bell lists. */
export type OrbitNotification = ReleaseNotification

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
