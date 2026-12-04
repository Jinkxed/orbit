// node scripts/release-notes.mjs <tag> [version] [commit]: prints the Markdown notes for one GitHub Release. origin's
// main is a squashed mirror with one commit per ship, whose message is the ship summary, so a release's changes are the
// commit messages since the previous published release. That is not always the previous version tag: tags from before
// the workflow tagged at publish (.github/workflows/release.yml) can have no release, and their changes belong to the
// next one. The workflow writes the notes before its tag exists, so it names the `commit` the tag will be on. Without
// `commit`, in a checkout that has origin's tags, this prints the notes of an existing release.
import { originRepo, publishedTags, reason, run } from './githubRepo.mjs'
import { isVersionTag } from './versioning.mjs'

const git = (args) => run('git', args)

/**
 * The tags with a published GitHub release on `repo`. When gh cannot list them: null (said on stderr) for the notes of
 * an existing release, which are only printed, and an exit when `publishing`, since notes that start at the wrong tag
 * would go out with the release.
 */
function releasedTags(repo, publishing) {
  try {
    return new Set(publishedTags(repo))
  } catch (err) {
    if (publishing) {
      console.error(`release-notes: listing ${repo}'s releases failed, so no notes were written: ${reason(err)}`)
      process.exit(1)
    }
    console.error(`release-notes: listing ${repo}'s releases failed, so the notes start at the previous version tag: ${reason(err)}`)
    return null
  }
}

/** The newest version tag in `commit`'s history that was released (any version tag when `released` is null), or null. */
const previousRelease = (commit, released) =>
  git(['tag', '--merged', commit, '--list', 'v*', '--sort=-v:refname'])
    .split('\n')
    .find((tag) => isVersionTag(tag) && (!released || released.has(tag))) ?? null

/** The commit `name` (a tag or a commit) is, or an exit saying it names none: a typo must not read as a first release. */
function commitOf(name) {
  try {
    return git(['rev-parse', '--verify', '--quiet', `${name}^{commit}`])
  } catch {
    console.error(`release-notes: ${name} names no commit in this checkout`)
    process.exit(1)
  }
}

/** One line per commit in `range`, oldest first: each message with its whitespace and line breaks collapsed. */
function changes(range) {
  return git(['log', '--reverse', '--format=%B%x00', range])
    .split('\0')
    .map((message) => message.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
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

const end = commitOf(commit ?? tag)
// A tag still to come is on no commit: every released tag in `commit`'s history is before it, one on `commit` itself
// included. An existing tag is not its own previous release, so the search starts at its parent; the first commit has
// none, and nothing before it.
const before = commit ? end : git(['rev-list', '--parents', '-n', '1', end]).split(' ')[1]
const repo = repoName()
const previous = before ? previousRelease(before, repo ? releasedTags(repo, Boolean(commit)) : null) : null
const lines = changes(previous ? `${previous}..${end}` : end)
const notes = [
  `Orbit ${version} for macOS 26 on Apple silicon.`,
  '## Changes',
  lines.length ? lines.map((line) => `- ${line}`).join('\n') : 'No changes since the previous release.',
]
if (repo && previous) notes.push(`**Full changelog**: https://github.com/${repo}/compare/${previous}...${tag}`)
console.log(notes.join('\n\n'))
