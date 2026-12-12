import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { Worktree, WorktreeCleanup } from '../../shared/types'
import { deleteBranchAt, hiddenFromStatus, readBranch, remoteDefault, SHOW_UNTRACKED, type Upstream, unsavedCommits } from '../git/branches'
import { configEnv, git } from '../git/cli'
import { inWorktreeTurn } from '../git/worktreeTurn'
import { processesIn } from './liveness'

/** How long a remote branch delete may take before it counts as failed. */
const PUSH_TIMEOUT_MS = 20_000

/**
 * Deletes the branch on its remote only when that is safe to do unasked: the upstream still exists, carries the same
 * name as the local branch (never someone else's branch, or the default branch a worktree was cut from), and is
 * already in the remote's default branch, so no open PR can be on it. Returns git's error when the delete fails.
 */
async function deleteMergedRemote(common: string, branch: string, upstream: Upstream | null): Promise<void> {
  if (!upstream || upstream.gone || upstream.remoteRef !== `refs/heads/${branch}`) return
  const defaultRef = await remoteDefault(common, upstream.remote)
  // The remote's default branch unknown here, nothing can be shown merged.
  if (!defaultRef || defaultRef === upstream.ref) return
  try {
    await git(common, ['merge-base', '--is-ancestor', upstream.ref, defaultRef])
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return // not merged
    throw err
  }
  // The lease pins the delete to the tip checked above: if someone pushed to the branch since the last fetch, the
  // remote refuses rather than dropping commits this clone has never seen.
  const checked = await git(common, ['rev-parse', upstream.ref])
  await git(
    common,
    ['push', `--force-with-lease=${upstream.remoteRef}:${checked}`, upstream.remote, '--delete', upstream.remoteRef],
    { timeout: PUSH_TIMEOUT_MS },
  )
}

/**
 * Removes the linked git worktree at `path` with its branch, and the branch's remote copy once that is merged into the
 * remote's default branch. Unless `force`, a worktree with uncommitted files, commits held nowhere else, or a process
 * running inside it is kept untouched and reported. Refuses (throws) anything but a linked worktree's root, so a main
 * checkout is never removed. The branch goes only at the commit the checks passed: one committed to meanwhile stays
 * (`branch` null). A remote delete that fails after the local removal throws, saying what was removed. `running`
 * counts the processes inside; the default reads every process's working directory (a system-wide lsof).
 */
export async function cleanUpWorktree(
  { name, path }: Worktree,
  force: boolean,
  running: (path: string) => Promise<number> = processesIn,
): Promise<WorktreeCleanup> {
  if (!existsSync(path)) return { status: 'none' }
  const real = realpathSync(path) // git and lsof report resolved paths
  const [gitDir, common, top] = (
    await git(real, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'])
  ).split('\n')
  if (!gitDir || !common || gitDir === common) throw new Error(`${path} is not a linked git worktree`)
  if (top !== real) throw new Error(`${path} is not the root of its git worktree`)

  let upstream = null as Upstream | null
  // The checks through the removal run in the repository's turn (inWorktreeTurn): a shift item's worktree being made
  // there meanwhile is not half made (git's listing of worktrees, which unlock and remove read, would fail on it), and
  // nothing Orbit does to the repository's worktrees comes between what the checks passed and what is removed.
  const done = await inWorktreeTurn(common, async (): Promise<WorktreeCleanup> => {
    // Removed while this waited for the turn (the shift sweep, another Done): nothing is left to remove.
    if (!existsSync(real)) return { status: 'none' }
    const branch = (await git(real, ['branch', '--show-current'])) || null
    const read = branch ? await readBranch(real, branch) : null
    upstream = read?.upstream ?? null
    /** The reason of a lock this cleanup took off (git keeps it as the file `locked`), to put back if the remove fails. */
    let lockReason: string | null = null
    if (!force) {
      // Untracked files listed whatever the repository sets, and the files status cannot see changed counted with them.
      const [status, hidden, unsaved] = await Promise.all([
        git(real, ['status', '--porcelain', '--untracked-files=normal']),
        hiddenFromStatus(real),
        unsavedCommits(real, common, branch, upstream, read?.tip),
      ])
      // After the git checks, not beside them: their own git processes run inside the worktree and would count.
      const inside = await running(real)
      const uncommitted = (status ? status.split('\n').length : 0) + hidden
      if (uncommitted || unsaved || inside) return { status: 'kept', name, branch, uncommitted, unsaved, running: inside }
      // Claude Code locks the worktrees it makes for agents and background sessions (a `claude -p` run leaves the
      // lock), and a plain remove refuses a locked one. Unlocked only now that nothing would be lost and nothing runs
      // inside; a forced remove's double --force passes a lock itself.
      const lockFile = join(gitDir, 'locked')
      if (existsSync(lockFile)) {
        lockReason = readFileSync(lockFile, 'utf8')
        await git(common, ['worktree', 'unlock', real])
      }
    }
    // Run from the repo's own git dir: never from inside the folder being removed.
    try {
      await git(common, ['worktree', 'remove', ...(force ? ['--force', '--force'] : []), real], { env: configEnv(SHOW_UNTRACKED) })
    } catch (err) {
      // A refused remove (one holding submodules, say) leaves the worktree as it was, lock and all.
      if (lockReason !== null) {
        await git(common, ['worktree', 'lock', ...(lockReason ? ['--reason', lockReason] : []), real]).catch((lockErr: Error) => {
          throw new Error(`${(err as Error).message}; locking the worktree again failed too: ${lockErr.message}`)
        })
      }
      throw err
    }
    if (!branch) return { status: 'removed', name, branch }
    // -D: the check above is the safety, and -d wrongly refuses a squash-merged branch. Checked, it goes at the commit
    // the check passed: one committed to since (from outside the worktree) stays.
    if (force || !read) await git(common, ['branch', '-D', branch])
    else if (!(await deleteBranchAt(common, branch, read.tip))) return { status: 'removed', name, branch: null }
    return { status: 'removed', name, branch }
  })
  if (done.status === 'removed' && done.branch) {
    try {
      await deleteMergedRemote(common, done.branch, upstream)
    } catch (err) {
      throw new Error(
        `Removed the worktree ${name} and its branch ${done.branch}, but deleting the branch on ${upstream?.remote} failed: ${(err as Error).message}`,
      )
    }
  }
  return done
}
