// What a release says, shared by release-notes.mjs (one GitHub Release's body) and release-history.mjs (the history the
// app shows in its bell and Settings), so both list the same lines for a release: each reads them from releaseEntries.
// origin's main is a squashed mirror with one commit per ship whose message is the ship summary, so a commit's note is
// its summary, unless:
//   - release-note-rewrites.json (beside this file) maps its full SHA to a note, or to null to leave it out: summaries
//     written before ship checked them are rewritten there, since a published commit cannot change;
//   - its last paragraph is `Release-note: none` (`worktree.mjs ship --internal`): nothing a person using Orbit can see;
//   - it changed only docs, which are never released (versioning.mjs docsOnly).
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { lines, run } from './githubRepo.mjs'
import { byVersion, docsOnly, isVersionTag } from './versioning.mjs'

/** The last paragraph `ship --internal` adds to the public commit. */
export const INTERNAL_TRAILER = 'Release-note: none'

/** What a release with no notes says, on its GitHub Release and in the app (src/shared/notifications.ts says the same). */
export const NO_NOTES = 'Behind-the-scenes fixes and improvements.'

/** What a summary may be at most, in characters: it is shown as is in the app's bell. */
export const SUMMARY_LIMIT = 200

/** The rewrites file: { "<full sha>": "note" | null }. */
const REWRITES = new URL('./release-note-rewrites.json', import.meta.url)

/** The rewrites from release-note-rewrites.json; throws, saying so, when it does not read as an object. */
export function loadRewrites(file = REWRITES) {
  const rewrites = JSON.parse(readFileSync(file, 'utf8'))
  if (!rewrites || typeof rewrites !== 'object' || Array.isArray(rewrites)) throw new Error(`${file} must hold one object of { "<sha>": "note" | null }`)
  return rewrites
}

const collapse = (text) => text.replace(/\s+/g, ' ').trim()

/**
 * The note for one public commit ({ sha, message, files }), or null when it is left out: its rewrite when it has one,
 * none for an internal or docs-only commit, else its message with its whitespace collapsed. A commit that changed no
 * files is not docs only (a test repo's empty commits; the mirror publishes none).
 */
export function noteFor({ sha, message, files }, rewrites) {
  if (Object.hasOwn(rewrites, sha)) return rewrites[sha] === null ? null : collapse(String(rewrites[sha])) || null
  const paragraphs = message.trim().split(/\n\s*\n/)
  if (paragraphs.length > 1 && paragraphs.at(-1).trim() === INTERNAL_TRAILER) return null
  if (files.length > 0 && docsOnly(files)) return null
  return collapse(message) || null
}

/**
 * Every commit `git log <args>` lists, oldest first, in one git process: { sha, parents, message, files }. `files`
 * holds every path it touched, a rename by both names (--no-renames), so code
 * moved to a .md path is not docs only. Everything is framed by NUL alone, the one byte no message or path can hold:
 * paths come NUL-terminated (-z), so git never quotes one (a non-ASCII name, a quote or a tab in it) into something
 * docsOnly misreads, and each commit starts with an empty field, which no path is.
 */
export function commits(args, cwd) {
  const out = execFileSync(
    'git',
    ['log', '-z', '--reverse', '--no-renames', '--name-only', '--format=%x00%H%x00%P%x00%B', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 },
  )
  // Per commit: '', sha, parents, message, then (after -z's NUL) its paths, the first after a newline.
  const fields = out.split('\0')
  const list = []
  for (let i = 0; i + 3 < fields.length && fields[i] === ''; ) {
    const [sha, parents, message] = fields.slice(i + 1, i + 4)
    const files = []
    for (i += 4; i < fields.length && fields[i] !== ''; i++) files.push(files.length ? fields[i] : fields[i].replace(/^\n/, ''))
    list.push({ sha, parents: parents.split(' ').filter(Boolean), message, files })
  }
  return list
}

/** The notes of `list` (commits, oldest first), in that order, without the commits left out. */
export const notesOf = (list, rewrites) => list.map((commit) => noteFor(commit, rewrites)).filter((note) => note !== null)

/** The commit `name` (a tag or a commit) is, or null when it names none in the checkout at `cwd`. */
export function commitOf(name, cwd) {
  try {
    return run('git', ['rev-parse', '--verify', '--quiet', `${name}^{commit}`], cwd)
  } catch {
    return null
  }
}

/**
 * Every release up to `end` (a commit), oldest first: { tag, version, date, notes, previousTag }. The releases before it
 * are the version tags in `end`'s history that are in `released` (a Map of tag name to the day GitHub published it,
 * publishedReleases; any version tag when null) and, when `tag` is a version, below it; the last entry is `tag` itself
 * (`version` at `end`, which may have no tag yet). Each release's commits are git's `previous..tag`: those in its
 * history and not in an earlier release's, so a tag with no release has its changes in the next. A published release is
 * dated by the day GitHub published it, the date its GitHub Release shows, fixed once published; the one being built by
 * `date` (its build day); either is null when not known. Notes follow `rewrites`. One git log reads the whole history;
 * `notes` may be empty, which each output says as NO_NOTES.
 */
export function releaseEntries({ end, tag, version, released, date = null, rewrites = loadRewrites(), cwd }) {
  const history = commits([end], cwd)
  const index = new Map(history.map((commit, i) => [commit.sha, i]))
  const before = lines(run('git', ['for-each-ref', `--merged=${end}`, '--format=%(refname:short) %(objectname) %(*objectname)', 'refs/tags/v*'], cwd))
    .map((line) => {
      const [name, object, peeled] = line.split(' ')
      return { tag: name, sha: peeled || object } // an annotated tag's commit, not its tag object
    })
    // A target that is no version (HEAD, a dry run's) stands for whatever release sits on `end`, so a tag on `end` itself
    // is that release, not the one before it.
    .filter(
      ({ tag: name, sha }) =>
        name !== tag &&
        isVersionTag(name) &&
        (!released || released.has(name)) &&
        (isVersionTag(tag) ? byVersion(name, tag) < 0 : sha !== end),
    )
    .sort((a, b) => byVersion(a.tag, b.tag))
  const assigned = new Set()
  let previousTag = null
  return [...before, { tag, sha: end }].map(({ tag: name, sha }) => {
    // Walks back from the release's commit, stopping at commits an earlier release already holds.
    const own = []
    const stack = [sha]
    while (stack.length) {
      const next = stack.pop()
      if (assigned.has(next) || !index.has(next)) continue
      assigned.add(next)
      own.push(history[index.get(next)])
      stack.push(...history[index.get(next)].parents)
    }
    own.sort((a, b) => index.get(a.sha) - index.get(b.sha))
    const entry = { tag: name, version: name === tag ? version : name.slice(1), date: name === tag ? date : (released?.get(name) ?? null), notes: notesOf(own, rewrites), previousTag }
    previousTag = name
    return entry
  })
}

/**
 * Why `summary` cannot be a ship's summary, or null when it can: it is the release note people using Orbit read, so it
 * is one or two short sentences with no em dash.
 */
export function summaryProblem(summary) {
  const text = summary.trim()
  const problems = []
  if ([...text].length > SUMMARY_LIMIT) problems.push(`it is ${[...text].length} characters, over ${SUMMARY_LIMIT}`)
  // A sentence ends at . ! or ? before a capital letter, and never after an abbreviation inside one (e.g. Markdown,
  // vs. HTML). etc. is not one of those: it usually ends its sentence.
  const sentences = text.split(/(?<=[.!?])(?<!\b(?:[Ee]\.[Gg]|[Ii]\.[Ee]|[Vv]s|[Cc]f)\.)\s+(?=[A-Z])/).filter(Boolean).length
  if (sentences > 2) problems.push(`it is ${sentences} sentences, over two`)
  if (text.includes('\u2014')) problems.push('it has an em dash')
  if (!problems.length) return null
  return (
    `the summary is the release note people using Orbit read in the app's bell and Settings, and on the GitHub Release, ` +
    `but ${problems.join(', ')}. Write one or two short sentences (at most ${SUMMARY_LIMIT} characters) saying what they can ` +
    `now see or use, with no tool names, paths, commands, ticket ids or em dashes. A change with nothing they can see ` +
    `or use (tests, refactors, tooling, CI) ships with --internal.`
  )
}
