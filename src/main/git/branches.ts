/**
 * What a local branch holds that nothing else does: the checks Home's Done (outside/worktreeCleanup.ts) and the shifts
 * sweep (shifts/tidy.ts) make before deleting a branch.
 */
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { isMissing } from '../fsErrors'
import { git, type GitOptions, gitRecords, squashMerged } from './cli'

/** Untracked files shown to a status or a worktree remove's own, whatever the repository sets: hidden, they go unsaved. */
export const SHOW_UNTRACKED: readonly (readonly [string, string])[] = [['status.showUntrackedFiles', 'normal']]

/**
 * How many files of the worktree whose root is `root` git status cannot see changed: each marked assume-unchanged (every
 * file, under core.ignoreStat) and each marked skip-worktree that is on disk (a sparse checkout keeps the rest off it);
 * rejects when one cannot be looked for.
 * An edit to one shows in no status, so a plain worktree remove deletes it and `git add --all` leaves it out. Read as git
 * lists it, so a huge tree's listing is never held whole.
 */
export async function hiddenFromStatus(root: string, options: GitOptions = {}): Promise<number> {
  let hidden = 0
  const skipped: string[] = []
  // Each entry is `<tag> <path>`: a lowercase tag is assume-unchanged, S skip-worktree.
  await gitRecords(root, ['ls-files', '-v', '-z'], options, (entry) => {
    const tag = entry[0]
    if (tag && entry[1] === ' ') {
      if (tag !== tag.toUpperCase()) hidden++
      else if (tag === 'S') skipped.push(entry.slice(2))
    }
    return false
  })
  for (let i = 0; i < skipped.length; i += LSTAT_BATCH) {
    const there = await Promise.all(skipped.slice(i, i + LSTAT_BATCH).map((path) => lstat(join(root, path)).then(() => true, offDisk)))
    hidden += there.filter(Boolean).length
  }
  return hidden
}

/** How many skip-worktree files hiddenFromStatus looks for on disk at once. */
const LSTAT_BATCH = 64

/** A file's lstat failure as hiddenFromStatus reads it: off disk when it is not there; any other failure rejects. */
const offDisk = (err: unknown): false => {
  if (isMissing(err)) return false
  throw err
}

/** The commit `git branch -D` says it deleted a branch at (abbreviated). */
const DELETED_AT = /\(was ([0-9a-f]+)\)/

/**
 * Deletes `branch` as it stood at `tip`, the commit the checks passed; false, the branch left as it is, when it moved on
 * meanwhile (a commit made on it between the checks and the delete). One that moves in the moment between that read and
 * the delete is made again at the commit it was on (its upstream setting and reflog do not come back). git refuses, and
 * this rejects, while a worktree has it checked out. git's words are read in English, whatever language it speaks.
 */
export async function deleteBranchAt(common: string, branch: string, tip: string, options: GitOptions = {}): Promise<boolean> {
  const inC = { ...options, env: { ...options.env, LC_ALL: 'C' } }
  if ((await git(common, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], inC)) !== tip) return false
  const was = DELETED_AT.exec(await git(common, ['branch', '-D', branch], inC))?.[1]
  if (was === undefined) throw new Error(`git branch -D said nothing of the commit it deleted ${branch} at`)
  if (tip.startsWith(was)) return true
  await git(common, ['branch', branch, was], inC)
  return false
}

/** A branch's upstream as for-each-ref reports it; null when none is configured. */
export interface Upstream {
  /** The remote-tracking ref, e.g. refs/remotes/origin/feature. */
  ref: string
  remote: string
  /** The branch's ref on the remote, e.g. refs/heads/feature. */
  remoteRef: string
  /** The remote branch was deleted (a merged PR whose branch went away). */
  gone: boolean
}

/**
 * A local branch's commit and its upstream (null when it has none); null when there is no such branch. One git start.
 */
export async function readBranch(cwd: string, branch: string, options: GitOptions = {}): Promise<{ tip: string; upstream: Upstream | null } | null> {
  const line = await git(
    cwd,
    ['for-each-ref', '--format=%(objectname)%09%(upstream)%09%(upstream:remotename)%09%(upstream:remoteref)%09%(upstream:track)', `refs/heads/${branch}`],
    options,
  )
  if (!line) return null
  const [tip = '', ref, remote, remoteRef, track] = line.split('\t')
  return { tip, upstream: ref && remote && remoteRef ? { ref, remote, remoteRef, gone: track === '[gone]' } : null }
}

/**
 * The remote's default branch as a remote-tracking ref (refs/remotes/origin/main); null when the clone never learned
 * it, or when origin/HEAD names a ref that is gone (the remote renamed its default branch and a fetch pruned the old).
 */
export async function remoteDefault(cwd: string, remote: string, options: GitOptions = {}): Promise<string | null> {
  let ref: string
  try {
    ref = await git(cwd, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`], options)
  } catch {
    return null
  }
  try {
    await git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], options)
    return ref
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return null
    throw err
  }
}

/**
 * Commits reachable from `tip` that no branch but `branch` and no remote ref holds, so removing the worktree and branch
 * would lose them. A branch whose upstream is gone (its remote branch deleted, as after a merged PR) counts none only
 * when its change is on the remote's default branch as a squash; otherwise every commit held nowhere else counts.
 */
export async function unsavedCommits(
  cwd: string,
  common: string,
  branch: string | null,
  upstream: Upstream | null,
  tip = 'HEAD',
  options: GitOptions = {},
): Promise<number> {
  if (upstream?.gone) {
    const defaultRef = await remoteDefault(cwd, upstream.remote, options)
    if (defaultRef && (await squashMerged(cwd, common, defaultRef, { ...options, commit: tip }))) return 0
  }
  // --exclude takes the name without refs/heads/ when it applies to --branches.
  const others = branch ? [`--exclude=${branch}`, '--branches'] : ['--branches']
  return Number(await git(cwd, ['rev-list', '--count', tip, '--not', ...others, '--remotes'], options))
}
