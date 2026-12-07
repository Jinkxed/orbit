// pnpm release [patch|minor|major]: starts this repo's Release workflow (.github/workflows/release.yml) on origin for
// that bump, once main is published there. origin is Jinkxed/orbit here and a fork's own repo in a fork. It tags
// nothing and cannot name the version: the workflow's header says why both happen there. Nothing is committed either,
// so the shared main checkout is never touched.
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { originRepo, reason, run } from './githubRepo.mjs'
import { BUMPS } from './versioning.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const git = (args) => run('git', args, root)

const bump = process.argv[2] ?? 'patch'
if (!BUMPS.includes(bump)) {
  console.error(`usage: pnpm release [${BUMPS.join('|')}]`)
  process.exit(1)
}

let repo
try {
  repo = originRepo(root)
} catch (err) {
  console.error(`release: ${reason(err)}`)
  process.exit(1)
}

// origin's main is a squashed mirror of local main (worktree.mjs ship publishes one commit per merge), so the two
// never share commits: what must match is the tree. The workflow builds origin's commit.
let published
let remote
try {
  git(['fetch', 'origin', 'main'])
  published = git(['rev-parse', 'main^{tree}']) === git(['rev-parse', 'origin/main^{tree}'])
  remote = git(['rev-parse', 'origin/main'])
} catch (err) {
  console.error(`Reading origin's main failed, so nothing was released or tagged: ${reason(err)}`)
  console.error(`Run it again: pnpm release ${bump}`)
  process.exit(1)
}
if (!published) {
  console.error('main and origin/main have different trees: publish main first (node scripts/worktree.mjs publish "<summary>").')
  process.exit(1)
}
// A public commit is never in local history; one that is means origin still holds the private history, which a
// release of it would publish.
if (spawnSync('git', ['merge-base', '--is-ancestor', remote, 'main'], { cwd: root }).status === 0) {
  console.error(`origin/main (${remote.slice(0, 7)}) is part of local main's history: releasing it would publish that history. Point origin at a fresh repository first.`)
  process.exit(1)
}

// Nothing exists until the workflow publishes, so a start that fails is retried by running this again.
try {
  run('gh', ['workflow', 'run', 'release.yml', '-R', repo, '-f', `bump=${bump}`], root)
} catch (err) {
  console.error(`Starting the Release workflow on ${repo} failed, so nothing was released or tagged: ${reason(err)}`)
  console.error(`Run it again: pnpm release ${bump}`)
  process.exit(1)
}
console.log(`Started a ${bump} release of origin's main on ${repo}: its run picks the version, and tags it when it publishes.`)
// gh does not say which run it started, and the newest run in the list is not necessarily it.
console.log(`Its runs: gh run list -R ${repo} -w release.yml`)
// The queue holds one waiting run: another started while this waits takes its place. The release tick starts none while
// a run is queued, so it can only when both start in the same moment; one started by hand is the likely cause.
if (bump !== 'patch') console.log(`A release started by hand while this run waits replaces it in the queue. If its run shows as cancelled, run this again: pnpm release ${bump}`)
