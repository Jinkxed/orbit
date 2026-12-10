import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { errorMessage } from '../../shared/errors'
import type { Worktree, WorktreeCleanup } from '../../shared/types'
import { git, squashMerged } from '../git/cli'
import { isInside, realOrSelf } from '../paths'
import { filledSubmodules, headSubmodules, workspaceGitEnv, workspacesDir } from '../shifts/workspace'
import { listProcesses } from './liveness'

/** How long a remote branch delete may take before it counts as failed. */
const PUSH_TIMEOUT_MS = 20_000

/** A branch's upstream as for-each-ref reports it; null when none is configured. */
interface Upstream {
  /** The remote-tracking ref, e.g. refs/remotes/origin/feature. */
  ref: string
  remote: string
  /** The branch's ref on the remote, e.g. refs/heads/feature. */
  remoteRef: string
  /** The remote branch was deleted (a merged PR whose branch went away). */
  gone: boolean
}

async function upstreamOf(cwd: string, branch: string): Promise<Upstream | null> {
  const line = await git(cwd, [
    'for-each-ref',
    '--format=%(upstream)%09%(upstream:remotename)%09%(upstream:remoteref)%09%(upstream:track)',
    `refs/heads/${branch}`,
  ])
  const [ref, remote, remoteRef, track] = line.split('\t')
  return ref && remote && remoteRef ? { ref, remote, remoteRef, gone: track === '[gone]' } : null
}

/**
 * The remote's default branch as a remote-tracking ref (refs/remotes/origin/main); null when the clone never learned
 * it, or when origin/HEAD names a ref that is gone (the remote renamed its default branch and a fetch pruned the old).
 */
async function remoteDefault(cwd: string, remote: string): Promise<string | null> {
  let ref: string
  try {
    ref = await git(cwd, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`])
  } catch {
    return null
  }
  try {
    await git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
    return ref
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return null
    throw err
  }
}

/**
 * Commits reachable from HEAD that no other branch or remote ref holds, so removing the worktree and branch would lose
 * them. A branch whose upstream is gone (its remote branch deleted, as after a merged PR) counts none only when its
 * change is on the remote's default branch as a squash; otherwise every commit held nowhere else counts.
 */
async function unsavedCommits(cwd: string, common: string, branch: string | null, upstream: Upstream | null): Promise<number> {
  if (upstream?.gone) {
    const defaultRef = await remoteDefault(cwd, upstream.remote)
    if (defaultRef && (await squashMerged(cwd, common, defaultRef))) return 0
  }
  // --exclude takes the name without refs/heads/ when it applies to --branches.
  const others = branch ? [`--exclude=${branch}`, '--branches'] : ['--branches']
  return Number(await git(cwd, ['rev-list', '--count', 'HEAD', '--not', ...others, '--remotes']))
}

/** How many processes outside Orbit's own ancestry have their working directory in `path` or below it. */
async function processesIn(path: string): Promise<number> {
  const { cwds, ours } = await listProcesses().catch((err: unknown) => {
    throw new Error(`Could not list processes to check that nothing runs in the worktree: ${errorMessage(err)}`)
  })
  return [...cwds].filter(([pid, cwd]) => !ours.has(pid) && isInside(path, cwd)).length
}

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
 * checkout is never removed. A remote delete that fails after the local removal throws, saying what was removed.
 * `running` counts the processes inside; the default reads every process's working directory (a system-wide lsof).
 * A shift's workspace (under Orbit's data root) is a folder a worker wrote, handed back or not: its status and its
 * removal (a plain remove runs a status of its own inside) run no hook, fsmonitor or filter program (workspaceGitEnv),
 * and no git inside its submodules (a submodule's own config can name a program git runs, as the user), so the check
 * skips submodules and counts each one holding anything as uncommitted, which leaves its removal to the forced remove,
 * which reads nothing inside it.
 */
export async function cleanUpWorktree(
  { name, path }: Worktree,
  force: boolean,
  running: (path: string) => Promise<number> = processesIn,
): Promise<WorktreeCleanup> {
  if (!existsSync(path)) return { status: 'none' }
  const real = realpathSync(path) // git and lsof report resolved paths
  const workerWritable = isInside(realOrSelf(workspacesDir()), real)
  /** For the git that reads the worktree's files: in a shift's workspace, none of the programs its config names. */
  const readsFiles = workerWritable ? { env: await workspaceGitEnv(real) } : {}
  const [gitDir, common, top] = (
    await git(real, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'])
  ).split('\n')
  if (!gitDir || !common || gitDir === common) throw new Error(`${path} is not a linked git worktree`)
  if (top !== real) throw new Error(`${path} is not the root of its git worktree`)

  const branch = (await git(real, ['branch', '--show-current'])) || null
  const upstream = branch ? await upstreamOf(real, branch) : null
  /** The reason of a lock this cleanup took off (git keeps it as the file `locked`), to put back if the remove fails. */
  let lockReason: string | null = null
  if (!force) {
    const [status, unsaved, filled] = await Promise.all([
      workerWritable ? git(real, ['status', '--porcelain', '--ignore-submodules=all'], readsFiles) : git(real, ['status', '--porcelain']),
      unsavedCommits(real, common, branch, upstream),
      workerWritable ? headSubmodules(real).then((submodules) => filledSubmodules(real, submodules)) : [],
    ])
    // After the git checks, not beside them: their own git processes run inside the worktree and would count.
    const inside = await running(real)
    const uncommitted = (status ? status.split('\n').length : 0) + filled.length
    if (uncommitted || unsaved || inside) return { status: 'kept', name, branch, uncommitted, unsaved, running: inside }
    // Claude Code locks the worktrees it makes for agents and background sessions (a `claude -p` run leaves the lock),
    // and a plain remove refuses a locked one. Unlocked only now that nothing would be lost and nothing runs inside; a
    // forced remove's double --force passes a lock itself.
    const lockFile = join(gitDir, 'locked')
    if (existsSync(lockFile)) {
      lockReason = readFileSync(lockFile, 'utf8')
      await git(common, ['worktree', 'unlock', real])
    }
  }

  // Run from the repo's own git dir: never from inside the folder being removed.
  try {
    await git(common, ['worktree', 'remove', ...(force ? ['--force', '--force'] : []), real], readsFiles)
  } catch (err) {
    // A refused remove (one holding submodules, say) leaves the worktree as it was, lock and all.
    if (lockReason !== null) {
      await git(common, ['worktree', 'lock', ...(lockReason ? ['--reason', lockReason] : []), real]).catch((lockErr: Error) => {
        throw new Error(`${(err as Error).message}; locking the worktree again failed too: ${lockErr.message}`)
      })
    }
    throw err
  }
  if (branch) {
    // -D: the check above is the safety, and -d wrongly refuses a squash-merged branch.
    await git(common, ['branch', '-D', branch])
    try {
      await deleteMergedRemote(common, branch, upstream)
    } catch (err) {
      throw new Error(
        `Removed the worktree ${name} and its branch ${branch}, but deleting the branch on ${upstream?.remote} failed: ${(err as Error).message}`,
      )
    }
  }
  return { status: 'removed', name, branch }
}
