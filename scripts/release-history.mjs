// node scripts/release-history.mjs <version> <commit> [date]: prints, as JSON, every release's notes, newest first: the history
// the app shows in its bell and in Settings > Release notes. The release workflow writes it to out/release-notes.json
// before packaging, so each build carries the history up to itself.
//
//   {"releases":[{"version":"0.1.110","date":"2026-12-10","notes":["...","..."]},...]}
//
// The releases are every version tag in `commit`'s history with a published GitHub release, then the one being built,
// `version` at `commit`, which may have no tag yet. A published release is dated by the day (UTC) GitHub published it,
// the date its GitHub Release shows, which never changes once published; the one being built by `date`, its build day.
// Each release's notes are its entry in changeNotes.mjs's releaseEntries, the same lines
// its GitHub Release lists (release-notes.mjs); a release with none says NO_NOTES as its one note. One git log reads the whole history, so a checkout needs it all (the workflow checks
// out with fetch-depth 0; locally, after `git fetch --tags origin`, name `origin/main`).
import { commitOf, NO_NOTES, releaseEntries } from './changeNotes.mjs'
import { originRepo, publishedReleases, reason } from './githubRepo.mjs'

const fail = (message) => {
  console.error(`release-history: ${message}`)
  process.exit(1)
}

// The build day, UTC today unless given (tests give it, so no case depends on the day it runs).
const [version, commit, date = new Date().toISOString().slice(0, 10)] = process.argv.slice(2)
if (!version || !commit) fail('usage: node scripts/release-history.mjs <version> <commit> [date]')
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(`${date} is not a YYYY-MM-DD date`)
const end = commitOf(commit)
if (!end) fail(`${commit} names no commit in this checkout`)

let released
try {
  released = publishedReleases(originRepo(process.cwd()))
} catch (err) {
  // A history that starts at the wrong tag would ship inside the app, so there is no history without the releases.
  fail(`listing the published releases failed, so no history was written: ${reason(err)}`)
}

const entries = releaseEntries({ end, tag: `v${version}`, version, released, date })
const releases = entries.reverse().map(({ version: v, date, notes }) => ({ version: v, date, notes: notes.length ? notes : [NO_NOTES] }))
console.log(JSON.stringify({ releases }))
