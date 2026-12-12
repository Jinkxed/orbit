import { constants, existsSync } from 'node:fs'
import { open, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { errorMessage } from '../../shared/errors'
import { isMissing } from '../fsErrors'
import type { ShiftChanges } from '../../shared/shifts'
import { firstLine, oneLine } from '../../shared/text'
import { deleteBranchAt, hiddenFromStatus, readBranch, SHOW_UNTRACKED, unsavedCommits } from '../git/branches'
import { ceilingAbove, configEnv, git, ORBIT_IDENTITY_ENV } from '../git/cli'
import { readGitPointerAsync } from '../git/pointer'
import { commitLanded } from '../git/probe'
import { inWorktreeTurn } from '../git/worktreeTurn'
import { isInside, orbitHome, realOrResolved } from '../paths'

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
const noLimit = (config: readonly (readonly [string, string])[] = []) => ({ timeout: 0, env: { ...configEnv([...NO_HOOKS, ...config]), LC_ALL: 'C' } })

const shiftsDir = (): string => join(orbitHome(), 'shifts')
export const workspacesDir = (): string => join(shiftsDir(), 'work')
/** Where items' check logs are kept. */
export const evidenceDir = (): string => join(shiftsDir(), 'evidence')
/** Where the check an item ran at `at` (epoch ms) writes its log. */
export const checkLogPath = (itemId: string, at: number): string => join(evidenceDir(), `${itemId}-${at}.log`)

/** Removes every check log of an item (checkLogPath). */
export async function removeCheckLogs(itemId: string): Promise<void> {
  // No folder yet means no logs; any other failure leaves the item to tidy again.
  const names = await readdir(evidenceDir()).catch((err: unknown) => {
    if (isMissing(err)) return [] as string[]
    throw err
  })
  await Promise.all(names.filter((n) => n.startsWith(`${itemId}-`)).map((n) => rm(join(evidenceDir(), n), { force: true })))
}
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
  /** The repository's common git dir, where the branch lives; null when the new worktree's pointer could not be read. */
  common: string | null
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
  await inWorktreeTurn(await commonOf(realRoot), async () => {
    try {
      await add().catch(async (err: unknown) => {
        if (!/already exists/.test(errorMessage(err))) throw err
        await removeNow(source.root, root, branch)
        await add()
      })
    } catch (err) {
      // A checkout that fails (a required filter, a full disk) leaves the branch it made.
      await removeNow(source.root, root, branch).catch(() => {})
      throw err
    }
  })
  if (!(await stat(folder).catch(() => null))?.isDirectory()) {
    await removeWorkspace(source.root, root, branch).catch(() => {})
    throw new Error(`The worktree has no ${relative(root, folder)}: it is not in the repository's last commit, so commit it first`)
  }
  // Kept with the item, so its branch is found once its worktree and the folder it came from are both gone.
  const read = await readGitPointerAsync(root)
  return { root, folder, branch, common: read.refused ? null : (read.pointer?.commonDir ?? null) }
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
  await inWorktreeTurn(await commonOf(sourceRoot), () => removeNow(sourceRoot, root, branch))
}

/** removeWorkspace inside its repository's turn (inWorktreeTurn), already taken. */
async function removeNow(sourceRoot: string, root: string, branch: string): Promise<void> {
  await git(sourceRoot, ['worktree', 'remove', '--force', '--force', root], noLimit()).catch(() => rm(root, { recursive: true, force: true }))
  await git(sourceRoot, ['branch', '-D', branch], noLimit()).catch(() => {})
}

/** The common git dir of the repository `root` (a worktree's root) belongs to, for its turn; `root` when unread. */
async function commonOf(root: string): Promise<string> {
  const read = await readGitPointerAsync(root)
  return (read.refused ? null : read.pointer?.commonDir) ?? root
}

/** The longest first line of the commit that saves an item's leftover work. */
const SAVE_SUBJECT_CHARS = 72

/** The message of the commit that saves an item's leftover work: its task's first line, then what the commit is. */
export function saveMessage(task: string): string {
  return [
    oneLine(`Shift leftovers: ${firstLine(task) ?? ''}`, SAVE_SUBJECT_CHARS),
    '',
    "What a shift item's session left uncommitted, saved by Orbit before it removed the item's worktree.",
  ].join('\n')
}

/** What git says when a plain worktree remove finds modified or untracked files in it. */
const FILES_LEFT = /contains modified or untracked files/

/**
 * Removes an item's worktree for good, keeping its work. A worktree git removes plainly (nothing modified or untracked
 * in it, untracked files listed whatever the repository sets) just goes. Otherwise what is there (untracked files not
 * ignored included) is committed onto its own branch (`branch`), by Orbit, with no hooks and unsigned, as nobody is
 * there to answer a hook or a signing prompt, and the worktree goes the same plain way, so a file written since, or a
 * submodule or lock in it, keeps it. Refused, the worktree untouched, when no branch is checked out there (a commit then
 * would be held by nothing once it went), when what is left would go onto another branch checked out there (the
 * user's own), when it has files git status cannot see changed (hiddenFromStatus), and when it is no worktree at all
 * (its .git gone), never read, or committed to, as a repository above it. `idle` is asked right before each step that
 * removes or stages (a remove, in the repository's turn): once it says no (its session started meanwhile, or a process
 * in it), what was done so far stays and null is returned. Which branch is checked out there is read again right before
 * staging and before committing: another checked out meanwhile refuses. Returns the repository's common git dir, and
 * whether it committed.
 */
export async function retireWorkspace(
  itemId: string,
  task: string,
  branch: string,
  idle: () => Promise<boolean>,
): Promise<{ common: string; committed: boolean } | null> {
  const root = workspaceRoot(itemId)
  const limit = noLimit()
  // Every start in the worktree stops looking for a repository at its root: one whose .git went meanwhile fails.
  const inTree = { ...limit, env: { ...limit.env, ...ceilingAbove(root) } }
  const out = await git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--symbolic-full-name', 'HEAD'], inTree)
  // HEAD's full name is the last line (`HEAD` itself when detached); the common dir is everything before it.
  const at = out.lastIndexOf('\n')
  /**
   * Refuses unless its own branch is the one checked out (HEAD's full name, `HEAD` itself when detached): a commit made
   * there with none would be held by nothing, and another branch is the user's.
   */
  const onOwnBranch = (checkedOut: string): void => {
    if (checkedOut === `refs/heads/${branch}`) return
    if (!checkedOut.startsWith('refs/heads/')) throw new Error('Its worktree has no branch checked out, so a commit of its work would be held by nothing')
    throw new Error(`Its worktree has ${checkedOut.slice('refs/heads/'.length)} checked out, not its own branch ${branch}, so what is left there stays as it is`)
  }
  onOwnBranch(out.slice(at + 1))
  const common = out.slice(0, at)
  if ((await hiddenFromStatus(root, inTree)) > 0) {
    throw new Error('Its worktree has files git is told not to check for changes (assume-unchanged or skip-worktree), so what is left there stays as it is')
  }
  const checkedOut = () => git(root, ['rev-parse', '--symbolic-full-name', 'HEAD'], inTree)
  /**
   * Removes the worktree plainly, in its repository's turn; false, nothing done, once it is no longer idle. Its own
   * branch is read again there: one checked out since stays.
   */
  const remove = (): Promise<boolean> =>
    inWorktreeTurn(common, async () => {
      if (!(await idle())) return false
      onOwnBranch(await checkedOut())
      await git(common, ['worktree', 'remove', root], noLimit(SHOW_UNTRACKED))
      return true
    })
  try {
    return (await remove()) ? { common, committed: false } : null
  } catch (err) {
    if (!FILES_LEFT.test(errorMessage(err))) throw err
  }
  if (!(await idle())) return null
  onOwnBranch(await checkedOut())
  await git(root, ['add', '--all'], inTree)
  onOwnBranch(await checkedOut())
  await git(root, ['-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', saveMessage(task)], { ...inTree, env: { ...inTree.env, ...ORBIT_IDENTITY_ENV } })
  return (await remove()) ? { common, committed: true } : null
}

/**
 * Deletes an item's branch once nothing on it would be lost: by the check Home's Done makes (no commit on it that no
 * other branch or remote holds, or, its remote branch gone, its whole change on its remote's default branch as a
 * squash), or once its work is on the base branch as the git chip calls it merged (a merge, a rebase or a squash).
 * 'removed' once deleted (or already gone), 'kept' while it holds work or a worktree has it checked out. `common` is its
 * repository's common git dir and `root` its worktree, gone by now: an entry git still keeps for it (its folder deleted
 * by hand) refuses the delete, so it goes first, with nothing of it left to lose. Checked out in any other worktree (the
 * user looking at it there), it stays, and so does the entry git keeps for its own (what that has checked out is
 * nothing of the branch's).
 */
export async function tidyBranch(common: string, branch: string, root: string): Promise<'removed' | 'kept'> {
  const read = await readBranch(common, branch, noLimit())
  if (!read) return 'removed'
  const { tip, upstream } = read
  if ((await unsavedCommits(common, common, branch, upstream, tip, noLimit())) > 0 && !(await commitLanded(common, tip, noLimit()))) return 'kept'
  return inWorktreeTurn(common, async () => {
    for (let ownGone = false; ; ownGone = true) {
      try {
        return (await deleteBranchAt(common, branch, tip, noLimit())) ? 'removed' : 'kept'
      } catch (err) {
        const at = CHECKED_OUT.exec(errorMessage(err))?.[1]
        if (at === undefined || existsSync(root)) throw err
        // git names a worktree by its real path; the root's is gone, so its folder's is read.
        if (ownGone || (at !== root && at !== join(await realOrResolved(dirname(root)), basename(root)))) return 'kept'
        await git(common, ['worktree', 'remove', '--force', '--force', root], noLimit())
      }
    }
  })
}

/**
 * What git says when it will not delete a branch a worktree has checked out (`used by worktree at` since git 2.42), and
 * that worktree's path.
 */
const CHECKED_OUT = /(?:checked out|used by worktree) at '(.*)'/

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
