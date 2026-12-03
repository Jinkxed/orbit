import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { sep } from 'node:path'
import { promisify } from 'node:util'
import type { Worktree, WorktreeCleanup } from '../../shared/types'
import { ps } from './liveness'

const execFileAsync = promisify(execFile)
/** How long a remote branch delete may take before it counts as failed. */
const PUSH_TIMEOUT_MS = 20_000

/** git's stdout, trimmed; a failure rejects with git's own message. */
async function git(cwd: string, args: string[], timeout = 10_000): Promise<string> {
  try {
    return (await execFileAsync('git', args, { cwd, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 })).stdout.trim()
  } catch (err) {
    const e = err as { stderr?: unknown; message: string }
    const detail = typeof e.stderr === 'string' && e.stderr.trim() ? e.stderr.trim() : e.message
    throw Object.assign(new Error(`git ${args[0]} failed: ${detail}`), { code: (err as { code?: unknown }).code })
  }
}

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

/** The remote's default branch as a remote-tracking ref (refs/remotes/origin/main); null when the clone never learned it. */
async function remoteDefault(cwd: string, remote: string): Promise<string | null> {
  try {
    return await git(cwd, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`])
  } catch {
    return null
  }
}

/**
 * Whether the branch's whole change already landed on the remote's default branch as one squash commit: the branch's
 * diff from its merge base, as a single commit, is patch-equivalent to a commit there. Any work added after the squash
 * changes that diff, so it reads false and the commits count as unsaved.
 */
async function squashMerged(cwd: string, defaultRef: string): Promise<boolean> {
  let base: string
  try {
    base = await git(cwd, ['merge-base', defaultRef, 'HEAD'])
  } catch {
    return false // no history in common, so nothing of it is on the default branch: its commits count, and the confirm asks
  }
  // A throwaway commit object (never on a ref, so git gc drops it); the identity is set so commit-tree never fails on it.
  const squash = await git(cwd, ['-c', 'user.name=Orbit', '-c', 'user.email=orbit@localhost', 'commit-tree', 'HEAD^{tree}', '-p', base, '-m', 'squash'])
  return (await git(cwd, ['cherry', defaultRef, squash])).startsWith('-')
}

/**
 * Commits reachable from HEAD that no other branch or remote ref holds, so removing the worktree and branch would lose
 * them. A branch whose upstream is gone (its remote branch deleted, as after a merged PR) counts none only when its
 * change is on the remote's default branch as a squash; otherwise every commit held nowhere else counts.
 */
async function unsavedCommits(cwd: string, branch: string | null, upstream: Upstream | null): Promise<number> {
  if (upstream?.gone) {
    const defaultRef = await remoteDefault(cwd, upstream.remote)
    if (defaultRef && (await squashMerged(cwd, defaultRef))) return 0
  }
  // --exclude takes the name without refs/heads/ when it applies to --branches.
  const others = branch ? [`--exclude=${branch}`, '--branches'] : ['--branches']
  return Number(await git(cwd, ['rev-list', '--count', 'HEAD', '--not', ...others, '--remotes']))
}

/** How many processes outside Orbit's own ancestry have their working directory in `path` or below it. */
async function processesIn(path: string): Promise<number> {
  const [table, listing] = await Promise.all([
    ps(['-A', '-o', 'pid=,ppid=']),
    // From /, or lsof would count itself inside the worktree.
    execFileAsync('lsof', ['-d', 'cwd', '-Fpn'], { cwd: '/', encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024 * 1024 }).then(
      (r) => r.stdout,
      (err: { code?: unknown; stdout?: unknown }) => {
        // lsof exits 1 when it could not read some processes; anything else must not pass as "nothing running".
        if (err.code !== 1 || typeof err.stdout !== 'string') throw err
        return err.stdout
      },
    ),
  ])
  if (table === null) throw new Error('Could not list processes to check that nothing runs in the worktree')
  const parents = new Map(table.split('\n').map((line) => line.trim().split(/\s+/).map(Number) as [number, number]))
  const ours = new Set<number>()
  for (let pid = process.pid; pid > 1; pid = parents.get(pid) ?? 0) ours.add(pid)
  const found = new Set<number>()
  let pid = 0
  for (const line of listing.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n') && !ours.has(pid)) {
      const cwd = line.slice(1)
      if (cwd === path || cwd.startsWith(path + sep)) found.add(pid)
    }
  }
  return found.size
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
    PUSH_TIMEOUT_MS,
  )
}

/**
 * Removes the linked git worktree at `path` with its branch, and the branch's remote copy once that is merged into the
 * remote's default branch. Unless `force`, a worktree with uncommitted files, commits held nowhere else, or a process
 * running inside it is kept untouched and reported. Refuses (throws) anything but a linked worktree's root, so a main
 * checkout is never removed. A remote delete that fails after the local removal throws, saying what was removed.
 * `running` counts the processes inside; the default reads every process's working directory (a system-wide lsof).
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

  const branch = (await git(real, ['branch', '--show-current'])) || null
  const upstream = branch ? await upstreamOf(real, branch) : null
  if (!force) {
    const [status, unsaved] = await Promise.all([git(real, ['status', '--porcelain']), unsavedCommits(real, branch, upstream)])
    // After the git checks, not beside them: their own git processes run inside the worktree and would count.
    const inside = await running(real)
    const uncommitted = status ? status.split('\n').length : 0
    if (uncommitted || unsaved || inside) return { status: 'kept', name, branch, uncommitted, unsaved, running: inside }
  }

  // Run from the repo's own git dir: never from inside the folder being removed.
  await git(common, ['worktree', 'remove', ...(force ? ['--force', '--force'] : []), real])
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
