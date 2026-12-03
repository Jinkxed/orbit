// node scripts/release-notes.mjs <tag> [version]: prints the Markdown notes for one GitHub Release. origin's main is a
// squashed mirror with one commit per ship, whose message is the ship summary, so a release's changes are the commit
// messages since the previous published release. That is not always the previous version tag: a tag whose release run
// was cancelled (a newer release replaced it in the queue) or never got a runner has no release, and its changes belong
// to the next one. The release workflow publishes this as the release body; run in a checkout with origin's tags, it
// also prints the notes for an existing release.
import { execFileSync } from 'node:child_process'
import { originRepo } from './githubRepo.mjs'

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const git = (args) => run('git', args)

/** The tags with a published GitHub release on `repo`, or null (said on stderr) when gh cannot list them. */
function releasedTags(repo) {
  try {
    return new Set(run('gh', ['release', 'list', '-R', repo, '--exclude-drafts', '-L', '1000', '--json', 'tagName', '-q', '.[].tagName']).split('\n').filter(Boolean))
  } catch (err) {
    console.error(`release-notes: listing ${repo}'s releases failed, so the notes start at the previous version tag: ${String(err?.stderr ?? err).trim()}`)
    return null
  }
}

/**
 * The newest version tag in `ref`'s history before `ref` that was released (any version tag when `released` is null),
 * or null for the first release.
 */
function previousRelease(ref, released) {
  let tags
  try {
    tags = git(['tag', '--merged', `${ref}^`, '--list', 'v*', '--sort=-v:refname']).split('\n')
  } catch {
    return null // `ref` is the first commit
  }
  return tags.find((tag) => /^v\d+\.\d+\.\d+$/.test(tag) && (!released || released.has(tag))) ?? null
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
  console.error('usage: node scripts/release-notes.mjs <tag> [version]')
  process.exit(1)
}
const [tag, version = tag.replace(/^v/, '')] = process.argv.slice(2)

const repo = repoName()
const previous = previousRelease(tag, repo ? releasedTags(repo) : null)
const lines = changes(previous ? `${previous}..${tag}` : tag)
const notes = [
  `Orbit ${version} for macOS 26 on Apple silicon.`,
  '## Changes',
  lines.length ? lines.map((line) => `- ${line}`).join('\n') : 'No changes since the previous release.',
]
if (repo && previous) notes.push(`**Full changelog**: https://github.com/${repo}/compare/${previous}...${tag}`)
console.log(notes.join('\n\n'))
