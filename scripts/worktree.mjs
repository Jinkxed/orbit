// The worktree lifecycle from AGENTS.md as one command per step.
//   node scripts/worktree.mjs new <slug>                           worktree + claude/<slug> branch from local main, deps installed
//   node scripts/worktree.mjs ship <slug> [--internal] "<summary>"   --no-ff merge into main, publish it, remove the worktree and branch, stop what it left running, tidy Codex
//   node scripts/worktree.mjs clean                                remove every worktree and branch already merged into main, and stop what removed worktrees left running
//   node scripts/worktree.mjs publish [--internal] "<summary>"      publish main to origin (what ship does after its merge; a retry)
//
// origin (the public Jinkxed/orbit) is a squashed mirror of local main: local main keeps its full history and is never
// pushed. Publishing makes one new commit per ship origin lacks, each with that ship's merged tree and summary, on top of
// origin's main, with ORBIT_PUBLIC_AUTHOR ("Name <email>", default Chad's GitHub noreply address) as author and committer,
// and pushes them: a ship whose publish failed goes out with the next one as its own commit, so its note is kept. Where
// the published part of main ends is kept in refs/orbit/published, a local ref that is never pushed.
//
// The summary is the public commit's message and the release note people using Orbit read (the app's bell and Settings,
// and the GitHub Release; changeNotes.mjs), so ship and publish refuse one that is long, more than two sentences, or has
// an em dash, before touching main. --internal is for a change with nothing they can see or use (tests, refactors,
// tooling, CI): the merge commit and the public commit get a `Release-note: none` paragraph, which leaves it out of the
// notes. Docs-only changes are left out without it.
import { execFileSync } from 'node:child_process'
import { closeSync, constants, existsSync, ftruncateSync, openSync, readFileSync, realpathSync, writeSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { INTERNAL_TRAILER, summaryProblem } from './changeNotes.mjs'
import { publicationCheck } from './publicPrivacy.mjs'
import { pushEnv } from './pushEnv.mjs'

const run = (cmd, args, cwd, opts) => execFileSync(cmd, args, { cwd, encoding: 'utf8', ...opts }).trim()
const git = (args, cwd = root, opts) => run('git', args, cwd, opts)
const fail = (message) => {
  console.error(`worktree: ${message}`)
  process.exit(1)
}
/** A step after the merge: the merge has happened, so a failure only says so and how to retry it. */
const bestEffort = (fn, retryHint) => {
  try {
    fn()
  } catch (err) {
    // A failed command already wrote its own stderr above; any other error says why here.
    if (typeof err?.status !== 'number') console.log(String(err?.message ?? err))
    console.log(`${retryHint} (its message is above)`)
  }
}

/**
 * How long ship's push to origin may take before it is stopped and ship goes on to remove the worktree; tests shorten
 * it (WORKTREE_PUSH_TIMEOUT_MS).
 */
const PUSH_TIMEOUT_MS = Number(process.env.WORKTREE_PUSH_TIMEOUT_MS) || 120_000

const gitDir = run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'])
const root = dirname(gitDir)
const worktreesRoot = join(root, '.claude', 'worktrees')
const worktreeDir = (slug) => join(worktreesRoot, slug)
const hasOrigin = () => git(['remote']).split('\n').includes('origin')
/** origin's URL, read once per run. */
let originUrl
const origin = () => (originUrl ??= git(['remote', 'get-url', 'origin']))

let inspectPublication
function checkPublic(tree, summary, env) {
  inspectPublication ??= publicationCheck(gitDir, [origin(), ...git(['remote', 'get-url', '--push', '--all', 'origin']).split('\n')])
  inspectPublication(tree, summary, `${env.GIT_AUTHOR_NAME} <${env.GIT_AUTHOR_EMAIL}>`)
}

/** The public mirror's author and committer, as commit-tree's environment; fails on a malformed ORBIT_PUBLIC_AUTHOR. */
function publicAuthorEnv() {
  const author = process.env.ORBIT_PUBLIC_AUTHOR || 'Chad Upton <6853614+Jinkxed@users.noreply.github.com>'
  const match = /^([^<>]+?)\s*<([^<>\s]+)>$/.exec(author.trim())
  if (!match) fail(`ORBIT_PUBLIC_AUTHOR must look like "Name <email>", got ${author}`)
  const [, name, email] = match
  return { ...process.env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email }
}

/** A git call that talks to origin: it never prompts, and one that gives no answer is stopped after PUSH_TIMEOUT_MS. */
function remoteGit(args) {
  try {
    return git(args, root, { timeout: PUSH_TIMEOUT_MS, env: pushEnv(origin()) })
  } catch (err) {
    if (err.code === 'ETIMEDOUT') console.log(`git ${args[0]} gave no answer within ${PUSH_TIMEOUT_MS / 1000}s, so it was stopped`)
    throw err
  }
}

/** Whether this clone holds `sha`; its stderr is dropped, since "no" is an answer here, not a failure. */
const hasObject = (sha) => {
  try {
    git(['cat-file', '-e', sha], root, { stdio: ['ignore', 'pipe', 'ignore'] })
    return true
  } catch {
    return false
  }
}

/** `text` as one single-quoted shell word, so a pasted retry command runs exactly that text. */
const shellQuote = (text) => `'${text.replaceAll("'", "'\\''")}'`

/** Whether commit `a` is in `b`'s history (merge-base --is-ancestor answers with its exit code). */
const isAncestor = (a, b) => {
  try {
    git(['merge-base', '--is-ancestor', a, b], root, { stdio: ['ignore', 'pipe', 'ignore'] })
    return true
  } catch {
    return false
  }
}

/**
 * A ship's merge commit `message` (`Merge <branch>: <summary>`, with INTERNAL_TRAILER as its last paragraph when it
 * shipped --internal): its { summary, internal }, or null for any other commit.
 */
function shipOf(message) {
  const paragraphs = message.trim().split(/\n\s*\n/)
  const internal = paragraphs.length > 1 && paragraphs.at(-1).trim() === INTERNAL_TRAILER
  const match = /^Merge (\S+): ([\s\S]+)$/.exec((internal ? paragraphs.slice(0, -1) : paragraphs).join('\n\n'))
  return match ? { summary: match[2], internal } : null
}

/** The local ref naming the commit on main whose tree was last published: local only, never pushed. */
const PUBLISHED_REF = 'refs/orbit/published'

/** The commit PUBLISHED_REF names, or null when there is none yet. */
const publishedCommit = () => {
  try {
    return git(['rev-parse', '--verify', '--quiet', `${PUBLISHED_REF}^{commit}`], root, { stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return null
  }
}

/**
 * The public commits origin's main lacks, oldest first, as { tree, summary, internal }: one per commit on main's
 * first-parent line after the last one published, each ship's with its own summary, so a ship whose publish failed keeps
 * its note. Any other commit there (a commit made on main by hand) goes out with the next ship, or, last on the line, as
 * its own commit with `fallback`'s summary.
 *
 * The last one published is PUBLISHED_REF's commit, when it is on the line and has origin's tree (`published`): a tree
 * alone cannot say, since a revert gives a later commit an earlier tree. Without it (a clone that never published, or
 * main rewritten under it) the newest commit with origin's tree stands in, said on stderr. When no commit on the line has
 * that tree (origin was edited, or main was rewritten), main goes out as one commit with `fallback`'s summary, said too.
 */
function unpublished(published, fallback) {
  // A NUL before each sha, tree and message (no message holds one): after the leading empty field, three per commit.
  const fields = git(['log', '--first-parent', '--format=%x00%H%x00%T%x00%B', 'main'], root, { maxBuffer: LISTING_BYTES }).split('\0').slice(1)
  const line = []
  for (let i = 0; i + 2 < fields.length; i += 3) line.push({ sha: fields[i], tree: fields[i + 1], message: fields[i + 2] })
  const marker = publishedCommit()
  let at = marker ? line.findIndex((commit) => commit.sha === marker && commit.tree === published) : -1
  if (at === -1) {
    const why = marker ? `${PUBLISHED_REF} (${marker.slice(0, 7)}) is not on main's first-parent line with origin's tree` : `there is no ${PUBLISHED_REF} yet`
    at = line.findIndex((commit) => commit.tree === published)
    if (at === -1) {
      console.error(`${why}, and no commit on main's first-parent line has origin's tree, so main goes out as one commit: ${fallback.summary}`)
      return [{ tree: line[0].tree, ...fallback }]
    }
    console.error(`${why}, so the ships after ${line[at].sha.slice(0, 7)}, the newest commit with origin's tree, go out`)
  }
  const pending = line.slice(0, at).reverse()
  return pending.flatMap((commit, i) => {
    const ship = shipOf(commit.message)
    if (ship) return [{ tree: commit.tree, ...ship }]
    return i === pending.length - 1 ? [{ tree: commit.tree, ...fallback }] : []
  })
}

/**
 * Publishes main to origin: each ship origin lacks as its own commit (unpublished), on top of origin's main, or main as
 * one root commit when origin has none, unless origin's main already has main's tree. Never pushes local history: only
 * the new commits and the objects their trees need, in one push. The last commit pushed is recorded as origin/main
 * locally, so release.mjs sees it, and the next publish needs no fetch. `summary` and `internal` name a commit that is
 * no ship's merge (see unpublished); internal commits carry the trailer that leaves them out of the release notes.
 */
function publish(summary, internal, authorEnv) {
  const main = git(['rev-parse', 'main'])
  const parent = remoteGit(['ls-remote', 'origin', 'refs/heads/main']).split('\t')[0] || null
  let tree = null // the public head's tree
  if (parent) {
    if (!hasObject(parent)) remoteGit(['fetch', '--quiet', '--no-tags', 'origin', 'refs/heads/main'])
    // A public commit is never in local history. If origin's main is, origin holds the private history, and a commit
    // on top of it would make all of that reachable from the public branch.
    if (isAncestor(parent, 'main')) {
      throw new Error(`origin's main (${parent.slice(0, 7)}) is part of local main's history: publishing on top of it would expose that history. Point origin at a fresh repository first.`)
    }
    git(['update-ref', 'refs/remotes/origin/main', parent])
    tree = git(['rev-parse', `${parent}^{tree}`])
    if (tree === git(['rev-parse', `${main}^{tree}`])) {
      git(['update-ref', PUBLISHED_REF, main])
      console.log("origin's main already has main's tree: nothing to publish")
      return
    }
  }
  const fallback = { summary, internal }
  const pending = parent ? unpublished(tree, fallback) : [{ tree: git(['rev-parse', `${main}^{tree}`]), ...fallback }]
  let head = parent
  const made = []
  for (const commit of pending) {
    // A ship that changed nothing (its tree is the one before it) gets no commit, so no release note for nothing.
    if (commit.tree === tree) continue
    checkPublic(commit.tree, commit.summary, authorEnv)
    const message = ['-m', commit.summary, ...(commit.internal ? ['-m', INTERNAL_TRAILER] : [])] // each -m is a paragraph
    head = git(['commit-tree', commit.tree, ...(head ? ['-p', head] : []), ...message], root, { env: authorEnv })
    tree = commit.tree
    made.push({ ...commit, sha: head })
  }
  remoteGit(['push', 'origin', `${head}:refs/heads/main`])
  git(['update-ref', 'refs/remotes/origin/main', head])
  git(['update-ref', PUBLISHED_REF, main]) // only once the push has landed
  for (const commit of made) {
    const note = commit.internal ? ' (internal: no release note)' : ''
    console.log(`published main to origin as ${commit.sha.slice(0, 7)}${parent ? '' : ' (its first commit)'}: ${commit.summary}${note}`)
  }
}

/** Worktrees other than the main checkout, with their branch (null when detached). */
function worktrees() {
  return git(['worktree', 'list', '--porcelain'])
    .split('\n\n')
    .map((block) => ({
      path: /^worktree (.+)$/m.exec(block)[1],
      branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? null,
    }))
    .filter((w) => w.path !== root)
}

/**
 * Branches whose commits came into main through a merge. A branch whose tip sits on main's first-parent line
 * has no work of its own yet (a worktree created a minute ago looks exactly like that), so it never counts.
 */
function mergedBranches() {
  const firstParent = new Set(git(['rev-list', '--first-parent', 'main']).split('\n'))
  const merged = git(['branch', '--format=%(refname:short) %(objectname)', '--merged', 'main'])
    .split('\n')
    .map((line) => line.split(' '))
    .filter(([name, tip]) => name && name !== 'main' && !firstParent.has(tip))
  return new Set(merged.map(([name]) => name))
}

/** Processes outside this command's own ancestry whose working directory is inside `worktree`. */
function processesIn(worktree) {
  const path = realpathSync(worktree) // lsof reports resolved paths
  return foreignCwds()
    .filter(({ cwd }) => cwd === path || cwd.startsWith(path + sep))
    .map(({ pid }) => pid)
}

/** Room for the whole process list: full command lines of a thousand processes pass execFileSync's default megabyte. */
const LISTING_BYTES = 64 * 1024 * 1024

/** Every process now: pid, parent and full command line. */
const readProcesses = () =>
  run('ps', ['-A', '-ww', '-o', 'pid=,ppid=,command='], undefined, { maxBuffer: LISTING_BYTES })
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter(Boolean)
    .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }))

/** This command and its ancestors among `all`. */
function ancestry(all) {
  const parents = new Map(all.map(({ pid, ppid }) => [pid, ppid]))
  const ours = new Set()
  for (let pid = process.pid; pid > 1; pid = parents.get(pid) ?? 0) ours.add(pid)
  return ours
}

/** Every process's working directory, minus this command and its ancestors. One lsof per reading. */
let cwdCache
function foreignCwds() {
  if (cwdCache) return cwdCache
  const ours = ancestry(readProcesses())
  let listing
  try {
    // From /, or lsof would find itself inside the worktree.
    listing = run('lsof', ['-d', 'cwd', '-Fpn'], '/', { maxBuffer: LISTING_BYTES })
  } catch (error) {
    if (error.status !== 1) throw error // anything but lsof's partial-read exit must not pass as "nothing running"
    listing = error.stdout
  }
  cwdCache = []
  let pid = 0
  for (const line of listing.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n') && !ours.has(pid)) cwdCache.push({ pid, cwd: line.slice(1) })
  }
  return cwdCache
}

/** Sleeps without yielding: this script is synchronous from end to end. */
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

/**
 * Stops the parentless processes a removed worktree left running, each with everything it started. A test run or dev
 * server killed mid-run leaves what it started detached (a fake server, a watcher, a dev build of the app); launchd
 * adopts those, and with their worktree gone nothing else would ever stop them.
 *
 * A stray is named by its command line: it holds a path inside a worktree that is gone, and none inside one that is
 * still there (that worktree's session may want the process). A working directory alone names nothing: a daemon that
 * merely started there (tmux, pm2) serves other work too. An app that lives outside this repository is spared, since
 * it was only opened on the folder (an editor). Reads the processes itself, since ship gets here minutes after its
 * in-use check. Recheck commands before both signals to catch pids reassigned since the previous snapshot.
 */
function stopStrays() {
  const base = worktreesRoot + sep
  /** The worktrees `command` names, by slug. A slug ends where its characters do, so a quote or colon after a path is not part of it. */
  const slugsIn = (command) =>
    command
      .split(base)
      .slice(1)
      .map((rest) => /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/.exec(rest)?.[0])
      .filter(Boolean)
  /** Whether `command` runs from an app bundle outside this repository: the bundle's path is what precedes `.app/Contents/`, with no second path before it. */
  const appElsewhere = (command) => {
    const at = command.indexOf('.app/Contents/')
    if (at === -1) return false
    const bundle = command.slice(0, at)
    return !bundle.includes(' /') && !bundle.startsWith(root + sep)
  }
  const all = readProcesses()
  const ours = ancestry(all)
  const roots = all
    .filter(({ pid, ppid, command }) => ppid === 1 && !ours.has(pid) && !appElsewhere(command))
    .map(({ pid, command }) => ({ pid, slugs: slugsIn(command) }))
    .filter(({ slugs }) => slugs.length > 0 && slugs.every((slug) => !existsSync(worktreeDir(slug))))
  if (!roots.length) return
  const children = new Map()
  for (const { pid, ppid } of all) children.set(ppid, [...(children.get(ppid) ?? []), pid])
  const commands = new Map(all.map(({ pid, command }) => [pid, command]))
  /** Each stray after everything it started, so no child is left for launchd to adopt in its turn. */
  const targets = []
  const visit = (pid, tree) => {
    const command = commands.get(pid)
    if (slugsIn(command).some((slug) => existsSync(worktreeDir(slug)))) return false
    for (const child of children.get(pid) ?? []) if (!visit(child, tree)) return false
    tree.push({ pid, command })
    return true
  }
  // A surviving worktree anywhere below a parent protects its runner too.
  for (const { pid } of roots) {
    const tree = []
    if (visit(pid, tree)) targets.push(...tree)
  }
  if (!targets.length) return
  /** The targets still running as the processes they were when found. */
  const left = (candidates) => {
    const now = new Map(readProcesses().map(({ pid, command }) => [pid, command]))
    return candidates.filter(({ pid, command }) => now.get(pid) === command)
  }
  const refused = new Set()
  const signal = (name, to) => {
    for (const { pid } of to) {
      try {
        process.kill(pid, name)
      } catch (err) {
        if (err.code !== 'ESRCH') refused.add(pid) // ESRCH: it ended meanwhile
      }
    }
  }
  const confirmed = left(targets)
  if (!confirmed.length) return
  signal('SIGTERM', confirmed)
  for (let waited = 0; waited < 2000 && confirmed.some(({ pid }) => pidAlive(pid)); waited += 100) pause(100)
  signal('SIGKILL', left(confirmed))
  pause(200)
  const remaining = left(confirmed)
  const stopped = confirmed.length - remaining.length
  const slugs = [...new Set(roots.flatMap(({ slugs }) => slugs))].sort().join(', ')
  if (stopped) console.log(`stopped ${stopped} ${stopped === 1 ? 'process' : 'processes'} left by removed worktrees (${slugs})`)
  if (remaining.length) {
    const why = refused.size ? ' (the system refused the signal)' : ''
    console.log(`could not stop pid ${remaining.map(({ pid }) => pid).join(', ')}, left by removed worktrees (${slugs})${why}`)
  }
}

// Not named *.lock: a habit of clearing git's stale `.git/*.lock` files must never take this one while it is held.
const MAIN_LOCK = join(gitDir, 'orbit-main-mutex')
/** macOS open(2)'s O_EXLOCK: the open takes an exclusive flock on the file. Node passes it through but does not name it. */
const O_EXLOCK = 0x20

/**
 * Takes the lock on main and returns its release. Ship holds it from its "main has moved" check through its merge and
 * publish, and `publish` while it publishes, so two of them at once can never both pass the check and merge two
 * branches verified apart (untested together), nor publish one merge with another's tree or summary. A run started
 * meanwhile waits on the one holding it, then checks main itself.
 *
 * The lock is the kernel's (an flock taken as the file opens; macOS's open flag, so it is refused elsewhere): the
 * kernel drops it at the release or when its holder ends in any way, killed included, so a lock never outlives its
 * run. The file stays.
 */
function lockMain() {
  if (process.platform !== 'darwin') fail('the lock on main needs macOS (open with O_EXLOCK)')
  const flags = constants.O_RDWR | constants.O_CREAT | O_EXLOCK
  let fd
  try {
    fd = openSync(MAIN_LOCK, flags | constants.O_NONBLOCK)
  } catch (err) {
    if (err.code !== 'EAGAIN') throw err
    console.log(`waiting for the ship or publish running as pid ${readFileSync(MAIN_LOCK, 'utf8') || '(starting)'} to finish`)
    fd = openSync(MAIN_LOCK, flags) // blocks until that run ends
  }
  ftruncateSync(fd, 0)
  writeSync(fd, String(process.pid), 0) // for a waiting run to name
  return () => closeSync(fd)
}

/** Why `path` can't be removed yet, or null when it can. */
function blocker(path) {
  const busy = processesIn(path)
  if (busy.length) return `${path} is in use by pid ${busy.join(', ')}; stop those first (dev servers, watchers, sessions)`
  const dirty = git(['status', '--porcelain'], path) // node_modules is ignored, so it never shows here
  return dirty ? `${path} has uncommitted changes:\n${dirty}` : null
}

function remove({ path, branch }) {
  git(['worktree', 'remove', path]) // no --force: git itself refuses untracked or modified files
  git(['branch', '-d', branch]) // -d refuses an unmerged branch
  console.log(`removed ${path} and ${branch}`)
}

const args = process.argv.slice(2)
const internal = args.includes('--internal')
const [command, slug, summary] = args.filter((arg) => arg !== '--internal')
const branch = `claude/${slug}`
/** Refuses a summary that cannot be a release note, before anything touches main. */
const checkSummary = (text) => {
  const problem = summaryProblem(text)
  if (problem) fail(problem)
}
/** The publish command that retries this one, for a person to paste. */
const retryPublish = (text) => `node scripts/worktree.mjs publish ${internal ? '--internal ' : ''}${shellQuote(text)}`

if (command === 'new' && slug) {
  const path = worktreeDir(slug)
  if (existsSync(path)) fail(`${path} already exists`)
  git(['worktree', 'add', path, '-b', branch, 'main'])
  execFileSync('pnpm', ['install'], { cwd: path, stdio: 'inherit' })
  console.log(path)
} else if (command === 'ship' && slug && summary) {
  checkSummary(summary)
  const target = worktrees().find((w) => w.branch === branch)
  if (!target) fail(`no worktree on ${branch}`)
  const authorEnv = hasOrigin() ? publicAuthorEnv() : null
  // Every refusal comes before the merge, so a refused ship leaves main untouched.
  const counts = () => git(['rev-list', '--left-right', '--count', `main...${branch}`]).split(/\s+/)
  // Main only moves on, so a branch with nothing beyond it is refused at once, never after a wait.
  if (counts()[1] === '0') fail(`${branch} has no commits beyond main`)
  // The rest is checked under the lock, after any wait for another ship, the slow process scan last.
  const unlock = lockMain()
  if (git(['branch', '--show-current']) !== 'main') fail(`the main checkout at ${root} is not on main`)
  const [behind] = counts()
  // The merged tree then equals the tree that passed the gate in the worktree, so main needs no second test run.
  if (behind !== '0') fail(`main has moved: run \`git merge main\` in ${target.path}, re-verify, rerun the gate, then ship`)
  const blocked = blocker(target.path)
  if (blocked) fail(blocked)
  if (authorEnv) {
    try {
      checkPublic(git(['rev-parse', `${branch}^{tree}`]), summary, authorEnv)
    } catch (err) {
      fail(err.message)
    }
  }
  try {
    // The trailer paragraph records --internal on main too, so a later publish that replays this ship knows (unpublished).
    // --no-log: a user's merge.log would append the branch's commit subjects after the trailer, and publish would read
    // them as part of the summary.
    git(['merge', '--no-ff', '--no-log', branch, '-m', `Merge ${branch}: ${summary}`, ...(internal ? ['-m', INTERNAL_TRAILER] : [])])
  } catch {
    // The branch contains main, so this is never a conflict: it is the main checkout's own uncommitted edits.
    fail(`git refused to merge into ${root} (its message is above); if another session's edits are in the way, tell Chad`)
  }
  console.log(git(['log', '--oneline', '-1']))
  // origin (Jinkxed/orbit) is the public source the release workflow builds from. Ship starts no release: the release
  // tick (.github/workflows/release-tick.yml) releases what this publishes. Skipped in a repo without origin
  // (worktree.test.ts ships in throwaway repos).
  if (authorEnv) {
    bestEffort(
      () => publish(summary, internal, authorEnv),
      `publishing to origin failed: the next ship publishes this change too, or run \`${retryPublish(summary)}\` from the main checkout`,
    )
  }
  unlock()
  try {
    remove(target)
  } catch {
    fail(`merged, but removing ${target.path} failed (above); stop what holds it, then run \`node scripts/worktree.mjs clean\``)
  }
  // What the worktree's last test run or dev server left detached (its folder was /, so the check above never saw it).
  bestEffort(stopStrays, 'could not look for processes left by removed worktrees')
  console.log(git(['worktree', 'list']))
  // Checking a change against real Codex leaves threads in Chad's Codex app; archiving them is part of finishing it.
  // Skipped in a repo without the script (worktree.test.ts ships in throwaway repos).
  if (existsSync(join(root, 'scripts', 'codex-tidy.ts'))) {
    bestEffort(
      () => execFileSync('pnpm', ['--silent', 'codex:tidy'], { cwd: root, stdio: 'inherit', timeout: 120_000 }),
      'codex tidy did not finish: run `pnpm codex:tidy` from the main checkout',
    )
  }
} else if (command === 'clean') {
  git(['worktree', 'prune']) // forget worktrees whose directory was deleted by hand; their branches are swept below
  const merged = mergedBranches()
  const all = worktrees()
  /** One leftover's failure is reported and the sweep goes on to the rest. */
  const attempt = (name, fn) => {
    try {
      fn()
    } catch (error) {
      console.log(`kept ${name}: ${(error.stderr || error.message).trim()}`)
    }
  }
  for (const w of all.filter((w) => merged.has(w.branch))) {
    const blocked = blocker(w.path)
    if (blocked) console.log(`kept ${w.branch}: ${blocked}`)
    else attempt(w.branch, () => remove(w))
  }
  const attached = new Set(all.map((w) => w.branch)) // removed above, or kept with its worktree
  for (const b of merged) {
    if (!attached.has(b))
      attempt(b, () => {
        git(['branch', '-d', b])
        console.log(`removed ${b}`)
      })
  }
  bestEffort(stopStrays, 'could not look for processes left by removed worktrees')
  console.log(git(['worktree', 'list']))
} else if (command === 'publish' && slug) {
  // The second argument is the summary here: publish takes no slug.
  checkSummary(slug)
  if (!hasOrigin()) fail('this repo has no origin to publish to')
  const authorEnv = publicAuthorEnv()
  lockMain() // released as this run ends
  try {
    publish(slug, internal, authorEnv)
  } catch (err) {
    fail(`publish failed: ${err.message}`)
  }
} else {
  fail('usage: new <slug> | ship <slug> [--internal] "<summary>" | clean | publish [--internal] "<summary>"')
}
