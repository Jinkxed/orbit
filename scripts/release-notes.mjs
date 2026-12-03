// node scripts/release-notes.mjs <tag> [version]: prints the Markdown notes for one GitHub Release. origin's main is a
// squashed mirror with one commit per ship, whose message is the ship summary, so a release's changes are the commit
// messages since the previous version tag. The release workflow publishes this as the release body; run in a checkout
// with origin's tags, it also prints the notes for an existing release.
import { execFileSync } from 'node:child_process'
import { originRepo } from './githubRepo.mjs'

const git = (args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/** The version tag nearest before `ref` in its history, or null when `ref` is the first release (or the first commit). */
function previousTag(ref) {
  try {
    return git(['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', `${ref}^`])
  } catch {
    return null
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
  console.error('usage: node scripts/release-notes.mjs <tag> [version]')
  process.exit(1)
}
const [tag, version = tag.replace(/^v/, '')] = process.argv.slice(2)

const previous = previousTag(tag)
const lines = changes(previous ? `${previous}..${tag}` : tag)
const repo = repoName()
const notes = [
  `Orbit ${version} for macOS 26 on Apple silicon.`,
  '## Changes',
  lines.length ? lines.map((line) => `- ${line}`).join('\n') : 'No changes since the previous release.',
]
if (repo && previous) notes.push(`**Full changelog**: https://github.com/${repo}/compare/${previous}...${tag}`)
console.log(notes.join('\n\n'))
