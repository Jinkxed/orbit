// What the Release workflow asks about origin, run in a checkout of this repo (.github/workflows/release.yml says why
// the version is picked there and not by `pnpm release`). Every answer comes from GitHub's API, never from the
// checkout's own tags: a checkout without them would read as a repo without releases.
//
//   node scripts/release-version.mjs next <patch|minor|major>      prints the version to build
//   node scripts/release-version.mjs released                      prints the released version tag on main's head, if any
//   node scripts/release-version.mjs unused <vX.Y.Z>               fails when origin already has that tag
import { readFileSync } from 'node:fs'
import { lines, originRepo, publishedTags, reason, run } from './githubRepo.mjs'
import { BUMPS, highestVersion, isVersionTag, raise, releasedAt } from './versioning.mjs'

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
    const head = run('gh', ['api', `repos/${repo}/git/ref/heads/main`, '--jq', '.object.sha'])
    if (!/^[0-9a-f]{40}$/.test(head)) throw new Error(`main's head read as "${head}"`)
    const tags = originTags(repo)
    tag = releasedAt(head, tags, publishedTags(repo))
  } catch (err) {
    fail(`could not tell whether ${repo}'s main is already released: ${reason(err)}`)
  }
  if (tag) console.log(tag)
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
}
const [name, ...args] = process.argv.slice(2)
const command = Object.hasOwn(commands, name ?? '') ? commands[name] : null
if (!command?.takes(args)) {
  console.error(`usage: node scripts/release-version.mjs next <${BUMPS.join('|')}> | released | unused <vX.Y.Z>`)
  process.exit(1)
}
let repo
try {
  repo = originRepo(process.cwd())
} catch (err) {
  fail(reason(err))
}
command.run(repo, ...args)
