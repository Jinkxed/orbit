// pnpm release [patch|minor|major]: tags origin/main with the next version and starts this repo's Release workflow
// (.github/workflows/release.yml) on origin, which builds, signs, notarizes and publishes it as a GitHub Release there,
// the feed installed copies update from. origin is Jinkxed/orbit here and a fork's own repo in a fork. The version
// lives only in the tag: the workflow stamps it into package.json for the build, so nothing is committed and the
// shared main checkout is never touched.
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { originRepo, reason } from './githubRepo.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8' }).trim()

const bump = process.argv[2] ?? 'patch'
if (!['patch', 'minor', 'major'].includes(bump)) {
  console.error('usage: pnpm release [patch|minor|major]')
  process.exit(1)
}

let repo
try {
  repo = originRepo(root)
} catch (err) {
  console.error(`release: ${reason(err)}`)
  process.exit(1)
}

run('git', ['fetch', '--tags', 'origin', 'main'])
const tags = run('git', ['tag', '--list', 'v*', '--sort=-v:refname'])
  .split('\n')
  .filter((t) => /^v\d+\.\d+\.\d+$/.test(t))

let version
if (tags.length === 0) {
  // The first release is the version package.json already names.
  version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
} else {
  const [major, minor, patch] = tags[0].slice(1).split('.').map(Number)
  version = bump === 'major' ? `${major + 1}.0.0` : bump === 'minor' ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`
}
const tag = `v${version}`

// origin's main is a squashed mirror of local main (worktree.mjs ship publishes one commit per merge), so the two
// never share commits: what must match is the tree. The tag goes on origin's commit, the one the workflow checks out.
if (run('git', ['rev-parse', 'main^{tree}']) !== run('git', ['rev-parse', 'origin/main^{tree}'])) {
  console.error('main and origin/main have different trees: publish main first (node scripts/worktree.mjs publish "<summary>").')
  process.exit(1)
}
const remote = run('git', ['rev-parse', 'origin/main'])
// A public commit is never in local history; one that is means origin still holds the private history, which a tag
// on it would publish.
if (spawnSync('git', ['merge-base', '--is-ancestor', remote, 'main'], { cwd: root }).status === 0) {
  console.error(`origin/main (${remote.slice(0, 7)}) is part of local main's history: releasing it would publish that history. Point origin at a fresh repository first.`)
  process.exit(1)
}

run('git', ['tag', '-a', tag, remote, '-m', `Orbit ${version}`])
try {
  run('git', ['push', 'origin', tag])
} catch (err) {
  // Unpushed, the tag is only local: deleted, so the next run makes the same version again.
  let left = 'the local tag was deleted'
  try {
    run('git', ['tag', '-d', tag])
  } catch (deleteErr) {
    left = `deleting the local tag failed too (${reason(deleteErr)}): run git tag -d ${tag} before trying again`
  }
  console.error(`Pushing ${tag} failed, so nothing was released and ${left}: ${reason(err)}`)
  process.exit(1)
}
// The tag is pushed: a failed start is retried for that tag, never by running this again (that would bump the version).
const dispatch = ['workflow', 'run', 'release.yml', '-R', repo, '-f', `tag=${tag}`]
try {
  run('gh', dispatch)
} catch (err) {
  console.error(`${tag} is pushed, but starting the Release workflow failed: ${reason(err)}`)
  console.error(`Start it for the same tag (do not run pnpm release again, which would tag the next version):\n  gh ${dispatch.join(' ')}`)
  process.exit(1)
}
console.log(`Tagged ${tag} at ${remote.slice(0, 7)} and started the Release workflow on ${repo}.`)
console.log(`Watch it: gh run watch -R ${repo} $(gh run list -R ${repo} -w release.yml -L 1 --json databaseId -q '.[0].databaseId')`)
