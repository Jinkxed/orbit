// node scripts/release-notes.mjs <tag> [version] [commit]: prints the Markdown notes for one GitHub Release. origin's
// main is a squashed mirror with one commit per ship, whose message is the ship summary, so a release's changes are the
// notes of the commits since the previous published release: its entry in changeNotes.mjs's releaseEntries, the same
// one the app's history (release-history.mjs) shows. The previous published release is not always the previous version
// tag: tags from before the workflow tagged at publish (.github/workflows/release.yml) can have no release, and their
// changes belong to the next one. The workflow writes the notes before its tag exists, so it names the `commit` the tag
// will be on. Without `commit`, in a checkout that has origin's tags, this prints the notes of an existing release.
import { commitOf, NO_NOTES, releaseEntries } from './changeNotes.mjs'
import { originRepo, publishedReleases, reason } from './githubRepo.mjs'

/**
 * The published GitHub releases on `repo`, by tag (publishedReleases). When gh cannot list them: null (said on stderr) for the notes of
 * an existing release, which are only printed, and an exit when `publishing`, since notes that start at the wrong tag
 * would go out with the release.
 */
function releasedTags(repo, publishing) {
  try {
    return publishedReleases(repo)
  } catch (err) {
    if (publishing) {
      console.error(`release-notes: listing ${repo}'s releases failed, so no notes were written: ${reason(err)}`)
      process.exit(1)
    }
    console.error(`release-notes: listing ${repo}'s releases failed, so the notes start at the previous version tag: ${reason(err)}`)
    return null
  }
}

/** origin's GitHub repo (the one actions/checkout cloned, or this checkout's), or null when there is none. */
function repoName() {
  try {
    return originRepo(process.cwd())
  } catch {
    return null
  }
}

if (!process.argv[2]) {
  console.error('usage: node scripts/release-notes.mjs <tag> [version] [commit]')
  process.exit(1)
}
const [tag, version = tag.replace(/^v/, ''), commit] = process.argv.slice(2)

// A typo must not read as a first release.
const end = commitOf(commit ?? tag)
if (!end) {
  console.error(`release-notes: ${commit ?? tag} names no commit in this checkout`)
  process.exit(1)
}
const repo = repoName()
const released = repo ? releasedTags(repo, Boolean(commit)) : null
const { notes, previousTag } = releaseEntries({ end, tag, version, released }).at(-1)
const body = [`Orbit ${version} for macOS 26 on Apple silicon.`, '## Changes', notes.length ? notes.map((note) => `- ${note}`).join('\n') : NO_NOTES]
if (repo && previousTag) body.push(`**Full changelog**: https://github.com/${repo}/compare/${previousTag}...${tag}`)
console.log(body.join('\n\n'))
