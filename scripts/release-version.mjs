// What the Release workflow and its tick (release-tick.yml) ask about origin, run in a checkout of this repo
// (.github/workflows/release.yml says why the version is picked there and not by `pnpm release`). Every answer comes
// from GitHub's API, never from the checkout's own tags: a checkout without them would read as a repo without releases.
//
//   node scripts/release-version.mjs next <patch|minor|major>      prints the version to build
//   node scripts/release-version.mjs released                      prints the released version tag on main's head, if any
//   node scripts/release-version.mjs unused <vX.Y.Z>               fails when origin already has that tag
//   node scripts/release-version.mjs due                           prints main's head when the release tick should release it
//   node scripts/release-version.mjs tick                          starts a patch release when `due` prints a head (the release tick)
import { readFileSync } from 'node:fs'
import { lines, originRepo, publishedTags, reason, run } from './githubRepo.mjs'
import { activeRelease, BUMPS, docsOnly, failedReleases, highestVersion, isVersionTag, raise, releasedAt } from './versioning.mjs'

const fail = (message) => {
  console.error(`release-version: ${message}`)
  process.exit(1)
}

/** origin's tags, each with the commit it is on (an annotated tag's own commit, not its tag object). */
const originTags = (repo) =>
  lines(run('gh', ['api', '--paginate', `repos/${repo}/tags?per_page=100`, '--jq', '.[] | "\\(.name) \\(.commit.sha)"'])).map((line) => {
    const [name, sha] = line.split(' ')
    return { name, sha }
  })

/** The commit origin's main is on; throws when GitHub answers anything but a commit id. */
function mainHead(repo) {
  const head = run('gh', ['api', `repos/${repo}/git/ref/heads/main`, '--jq', '.object.sha'])
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error(`main's head read as "${head}"`)
  return head
}

/** Prints the version to build: origin's highest version tag raised by `bump`, or package.json's for the first release. */
function next(repo, bump) {
  let highest
  try {
    highest = highestVersion(originTags(repo).map((tag) => tag.name))
  } catch (err) {
    // Not a fallback to package.json: tags that could not be read are not a repo without releases.
    fail(`reading ${repo}'s tags failed, so no version was picked: ${reason(err)}`)
  }
  if (!highest) {
    const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
    console.error(`release-version: ${repo} has no version tag yet; the first release is package.json's version, ${version}`)
    console.log(version)
    return
  }
  const version = raise(highest, bump)
  console.error(`release-version: ${highest} is the highest tag on ${repo}; a ${bump} release is ${version}`)
  console.log(version)
}

/** Prints the version tag origin's main head is already released as, or nothing. */
function released(repo) {
  let tag
  try {
    tag = releasedAt(mainHead(repo), originTags(repo), publishedTags(repo))
  } catch (err) {
    fail(`could not tell whether ${repo}'s main is already released: ${reason(err)}`)
  }
  if (tag) console.log(tag)
}

/** Says on stderr why the tick starts no release, and returns `due`'s answer for that: null. */
function notDue(why) {
  console.error(`release-version: ${why}`)
  return null
}

/** The paths a compare touched, a renamed file's old name included. */
const COMPARE_PATHS = '.files[] | .filename, (.previous_filename // empty)'

/** How many release runs of one main head may fail in a build step before the tick stops starting more for it. */
const FAILURES_PER_HEAD = 3

/**
 * main's head when the release tick should start a patch release of it, else null (saying why on stderr): none while a
 * release run is queued or running (the tick never replaces one, a minor or major included), none when the head is
 * released, none when everything since the last published release is docs, and none once FAILURES_PER_HEAD runs of the
 * head failed in a step (a broken build or an expired certificate fails the same way every time). A run that never got
 * a macOS runner failed in no step, so it does not count: the next tick starts it again. A new commit on main, or
 * `pnpm release` by hand, starts again after a failure.
 */
function due(repo) {
  const runs = JSON.parse(
    run('gh', ['api', `repos/${repo}/actions/workflows/release.yml/runs?per_page=30`, '--jq', '[.workflow_runs[] | {id, status, conclusion, head_sha, display_title}]']),
  )
  const active = activeRelease(runs)
  if (active) return notDue(`a release run is ${active}, so the tick starts none`)
  const head = mainHead(repo)
  const tags = originTags(repo)
  const published = publishedTags(repo)
  const tag = releasedAt(head, tags, published)
  if (tag) return notDue(`main's head is already released as ${tag}`)
  let failed = 0
  for (const id of failedReleases(runs, head)) {
    // A job that never got a runner has no steps (GitHub marks it cancelled, and the run failed): only one that ran counts.
    const jobs = run('gh', ['api', `repos/${repo}/actions/runs/${id}/jobs`, '--jq', '[.jobs[] | select(.conclusion == "failure" and (.steps | length) > 0)] | length'])
    if (Number(jobs) > 0) failed++
    if (failed === FAILURES_PER_HEAD) {
      return notDue(`${failed} release runs of main's head failed in a step, so the tick starts no more: fix it on main, or run \`pnpm release\``)
    }
  }
  const last = highestVersion(published)
  const from = tags.find((t) => t.name === last)?.sha
  if (from) {
    // A renamed file counts by both names (code moved to a .md path removed code), and GitHub lists at most 300 files:
    // a longer list cannot show the change is docs only.
    const files = lines(run('gh', ['api', `repos/${repo}/compare/${from}...${head}`, '--jq', COMPARE_PATHS]))
    if (files.length === 0) return notDue(`nothing changed since ${last}`)
    if (files.length < 300 && docsOnly(files)) return notDue(`only docs changed since ${last}, so nothing is released`)
  }
  console.error(`release-version: main's head is not released${last ? ` (the last release is ${last})` : ''}: a patch release is due`)
  return head
}

/** `due`, printing main's head when a release is due. */
function printDue(repo) {
  try {
    const head = due(repo)
    if (head) console.log(head)
  } catch (err) {
    fail(`could not tell whether a release of ${repo} is due: ${reason(err)}`)
  }
}

/** What the release tick runs: starts a patch release of main when `due` says one is due. */
function tick(repo) {
  let head
  try {
    head = due(repo)
  } catch (err) {
    fail(`could not tell whether a release of ${repo} is due, so none was started: ${reason(err)}`)
  }
  if (!head) return
  try {
    run('gh', ['workflow', 'run', 'release.yml', '-R', repo, '-f', 'bump=patch'])
  } catch (err) {
    fail(`starting a patch release of ${repo} failed: ${reason(err)}. The next tick tries again.`)
  }
  console.log(`Started a patch release of main at ${head}.`)
}

/** Fails when origin already has `tag`: gh would publish onto that tag's commit, not the one built. */
function unused(repo, tag) {
  let taken
  try {
    taken = originTags(repo).some((existing) => existing.name === tag)
  } catch (err) {
    fail(`could not check whether ${tag} exists on ${repo}, so nothing was published: ${reason(err)}`)
  }
  if (taken) fail(`${tag} already exists on ${repo}, so nothing was published onto it. Start the release again: it takes the next version.`)
}

const commands = {
  next: { takes: (args) => args.length === 1 && BUMPS.includes(args[0]), run: next },
  released: { takes: (args) => args.length === 0, run: released },
  unused: { takes: (args) => args.length === 1 && isVersionTag(args[0]), run: unused },
  due: { takes: (args) => args.length === 0, run: printDue },
  tick: { takes: (args) => args.length === 0, run: tick },
}
const [name, ...args] = process.argv.slice(2)
const command = Object.hasOwn(commands, name ?? '') ? commands[name] : null
if (!command?.takes(args)) {
  console.error(`usage: node scripts/release-version.mjs next <${BUMPS.join('|')}> | released | unused <vX.Y.Z> | due | tick`)
  process.exit(1)
}
let repo
try {
  repo = originRepo(process.cwd())
} catch (err) {
  fail(reason(err))
}
command.run(repo, ...args)
