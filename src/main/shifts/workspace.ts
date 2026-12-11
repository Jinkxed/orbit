import { constants } from 'node:fs'
import { open, mkdir, realpath, rm, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { errorMessage } from '../../shared/errors'
import type { ShiftChanges } from '../../shared/shifts'
import { configEnv, git } from '../git/cli'
import { isInside, orbitHome } from '../paths'

/**
 * A shift item's working copy: a linked Git worktree of its folder's repository at the HEAD it had when the item
 * started, on a local branch of its own, under Orbit's data root, so the user's checkout is never touched while the
 * item's session works. Git runs with no time limit: on Chad's Mac every process start queues on the endpoint-security
 * agent, so a start waits on the process, not a clock, and each git start saved here is time saved.
 */

/**
 * Config every git start here runs with (command-line scope, over the repository's own): no hooks and no fsmonitor.
 * Orbit makes the worktree and reads its changes on its own, with nobody there: a source's post-checkout hook (a husky
 * install, say) would hold the item at its start while it hangs and fail the start when it fails, and an fsmonitor
 * program would start with every read.
 */
const NO_HOOKS: readonly (readonly [string, string])[] = [
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', 'false'],
]

/**
 * A git start on a shift's project: NO_HOOKS, no time limit, and the C locale, so what git says is read the same
 * whatever language a git built with translations (Homebrew's) would say it in.
 */
const noLimit = () => ({ timeout: 0, env: { ...configEnv(NO_HOOKS), LC_ALL: 'C' } })

const shiftsDir = (): string => join(orbitHome(), 'shifts')
export const workspacesDir = (): string => join(shiftsDir(), 'work')
/** Where items' check logs are kept. */
export const evidenceDir = (): string => join(shiftsDir(), 'evidence')
/** An item's worktree root, under Orbit's data root. */
export const workspaceRoot = (itemId: string): string => join(workspacesDir(), itemId)

/** The project a folder belongs to: its repository root and its HEAD commit. */
export interface SourceHead {
  root: string
  head: string
}

/** What git says for a folder in no repository. */
const NO_REPOSITORY = /not a git repository/
/** What git says for HEAD naming no commit: none made yet (rev-parse prints the root, then fails on HEAD), or one it cannot read. */
const NO_COMMIT = /Needed a single revision/

/**
 * The project's root and HEAD; null when the folder is not in a Git repository or its branch has no commit yet (the
 * item then works in the folder itself). Any other failure (a checkout git refuses, a broken HEAD or config, a HEAD
 * naming a commit git cannot read) rejects with git's reason, so an item never works in the user's own checkout because
 * its worktree could not be made. One git start; a second only when HEAD names no commit.
 */
export async function sourceHead(folder: string): Promise<SourceHead | null> {
  let out: string
  try {
    out = await git(folder, ['rev-parse', '--show-toplevel', '--verify', 'HEAD^{commit}'], noLimit())
  } catch (err) {
    const message = errorMessage(err)
    if (NO_REPOSITORY.test(message)) return null
    if (!NO_COMMIT.test(message)) throw err
    // A branch with no commit has no ref for HEAD to name; a commit git cannot read still has one.
    const named = await git(folder, ['rev-parse', '-q', '--verify', 'HEAD'], noLimit()).catch(() => '')
    if (named) throw err
    // And HEAD names that branch: a branch ref git cannot read fails here, worded as the rest.
    await git(folder, ['symbolic-ref', '-q', 'HEAD'], noLimit()).catch(() => {
      throw err
    })
    return null
  }
  // The commit is the last line; the root is everything before it, a newline in its name included.
  const at = out.lastIndexOf('\n')
  if (at <= 0) throw new Error(`git rev-parse printed no root and commit: ${out}`)
  return { root: out.slice(0, at), head: out.slice(at + 1) }
}

export interface Workspace {
  /** The worktree's root. */
  root: string
  /** Where the session works: the source folder's place inside the worktree (the root when the folder is the repo root). */
  folder: string
  branch: string
}

/** The local branch an item's worktree is on. */
/** An item's branch, named by its whole id: items run once, so a branch of this name is only ever this item's. */
const shiftBranch = (itemId: string): string => `orbit/shift-${itemId}`

/**
 * Makes an item's workspace: a linked worktree of `source.root` at `baseCommit`, on its own new branch, under Orbit's
 * data root. What a start cut off before its session took it left (the item waits for a slot again), its worktree or
 * only its branch, is removed first. A folder the commit does not hold (one never committed, or all ignored), where the
 * session would have nothing to work in, and a checkout that fails, remove what this made.
 */
export async function allocateWorkspace(sourceFolder: string, source: Pick<SourceHead, 'root'>, itemId: string, baseCommit: string): Promise<Workspace> {
  const root = workspaceRoot(itemId)
  // The folder's place in the repository, by real paths: git names the root by its real path, the item names the
  // folder as the user picked it (/tmp for /private/tmp, a linked parent, another case), and a relative path between
  // two spellings climbs out of the worktree, as far as the user's own checkout. Refused before anything is made.
  const [realRoot, realFolder] = await Promise.all([realpath(source.root), realpath(sourceFolder)])
  const folder = join(root, relative(realRoot, realFolder))
  if (!isInside(root, folder)) throw new Error(`The folder ${sourceFolder} is not inside its repository ${source.root}`)
  await mkdir(workspacesDir(), { recursive: true })
  const branch = shiftBranch(itemId)
  // The path and the branch are the item's whole id, so what is there is this item's: no session took it, or it would
  // not start again. Removed (its worktree, or only its branch: a quit between removing the two), then made again.
  const add = () => git(source.root, ['worktree', 'add', '--quiet', '-b', branch, root, baseCommit], noLimit())
  try {
    await add().catch(async (err: unknown) => {
      if (!/already exists/.test(errorMessage(err))) throw err
      await removeWorkspace(source.root, root, branch)
      await add()
    })
  } catch (err) {
    // A checkout that fails (a required filter, a full disk) leaves the branch it made.
    await removeWorkspace(source.root, root, branch).catch(() => {})
    throw err
  }
  if (!(await stat(folder).catch(() => null))?.isDirectory()) {
    await removeWorkspace(source.root, root, branch).catch(() => {})
    throw new Error(`The worktree has no ${relative(root, folder)}: it is not in the repository's last commit, so commit it first`)
  }
  return { root, folder, branch }
}

/**
 * Removes what an item's start left when a quit or a crash cut it off before its session took it: its worktree and its
 * branch, each if there. A folder outside a repository had nothing made for it.
 */
export async function removeLeftover(folder: string, itemId: string): Promise<void> {
  const source = await sourceHead(folder)
  if (source) await removeWorkspace(source.root, workspaceRoot(itemId), shiftBranch(itemId))
}

/**
 * Removes a workspace allocateWorkspace made that no session took: the worktree and its branch. Only this worktree's
 * entry goes, its folder gone or its checkout cut off (git locks it then) included; a prune would drop every worktree
 * git cannot see now, one on a disk not mounted included. A folder git does not list is deleted as a folder.
 */
export async function removeWorkspace(sourceRoot: string, root: string, branch: string): Promise<void> {
  await git(sourceRoot, ['worktree', 'remove', '--force', '--force', root], noLimit()).catch(() => rm(root, { recursive: true, force: true }))
  await git(sourceRoot, ['branch', '-D', branch], noLimit()).catch(() => {})
}

/** Untracked files whose lines are counted; the rest count as files only. */
const COUNTED_FILES = 500
/** How much of an untracked file is read to count its lines. */
const COUNTED_BYTES = 1_000_000

/**
 * Opened only as a file of the worktree's own: never through a link (ELOOP), so a link a session left cannot have a file
 * elsewhere read, and never waiting (a FIFO opens at once, then is not a regular file).
 */
const COUNT_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

/**
 * The lines of a regular text file (its first COUNTED_BYTES), read into `buf`; 0 for a binary one (a NUL in what was
 * read), anything that is not a regular file (a link, a FIFO, a socket), or one that could not be read. git lists no
 * FIFO, but the session's file can be swapped for one between that listing and this open.
 */
export async function lineCount(path: string, buf: Buffer): Promise<number> {
  let file
  try {
    file = await open(path, COUNT_FLAGS)
    if (!(await file.stat()).isFile()) return 0
    const { bytesRead } = await file.read(buf, 0, buf.length, 0)
    const text = buf.subarray(0, bytesRead)
    if (text.includes(0)) return 0
    let lines = 0
    for (const byte of text) if (byte === 10) lines++
    return bytesRead > 0 && text[bytesRead - 1] !== 10 ? lines + 1 : lines
  } catch {
    return 0
  } finally {
    await file?.close()
  }
}

/**
 * What changed in the worktree at `root` against `base`, committed or not: the tracked diff as `git diff --numstat`
 * reports it (a binary file counts, with no lines), plus untracked files not ignored (`git ls-files --others
 * --exclude-standard`), each counted as added lines (a link, a FIFO or another file that is not regular counts, with
 * no lines). Two git starts, side by side.
 */
export async function workspaceChanges(root: string, base: string): Promise<ShiftChanges> {
  const [numstat, untracked] = await Promise.all([
    git(root, ['diff', '--numstat', '-z', '--no-renames', base], noLimit()),
    git(root, ['ls-files', '--others', '--exclude-standard', '-z'], noLimit()),
  ])
  let files = 0
  let added = 0
  let removed = 0
  // Each entry is `<added>\t<removed>\t<path>`, ending in a NUL; a binary file's counts are `-`.
  for (const entry of numstat.split('\0')) {
    const [a, r] = entry.split('\t')
    if (r === undefined) continue
    files++
    added += Number(a) || 0
    removed += Number(r) || 0
  }
  const paths = untracked.split('\0').filter(Boolean)
  files += paths.length
  // One at a time through one buffer, so a worktree of large new files never holds more than one read in memory.
  const buf = Buffer.alloc(COUNTED_BYTES)
  for (const path of paths.slice(0, COUNTED_FILES)) added += await lineCount(join(root, path), buf)
  return { files, added, removed }
}
