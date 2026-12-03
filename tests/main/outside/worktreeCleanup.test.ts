import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanUpWorktree } from '../../../src/main/outside/worktreeCleanup'

/** git in `cwd`, with an identity and no signing so commits work on any machine. */
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()

/**
 * Cleans up the worktree at `path`, named by its folder as worktreeOf names one. Nothing runs in it unless `real`:
 * only the tests about running processes use the real system-wide lsof, which, run per case, loads the machine enough
 * to slow timing tests in other files.
 */
const clean = (path: string, force: boolean, real = false) =>
  cleanUpWorktree({ name: basename(path), path }, force, real ? undefined : async () => 0)

// Real git per call: a case runs up to ~28 launches in sequence. Their own work is ~16ms each, but on a loaded machine
// each launch waits 0.1 to 0.7s to start (measured 2026-12-02 at load ~200 on 14 cores: one case went from 3.9s to 13s
// with load), so 30s timed out under load with nothing hung.
describe('cleanUpWorktree', { timeout: 60_000 }, () => {
  let root: string
  let repo: string
  let wt: string
  let remote: string
  const children: ChildProcess[] = []

  const branches = () => git(repo, 'branch', '--format=%(refname:short)').split('\n')
  const remoteBranches = () =>
    git(repo, 'ls-remote', '--heads', 'origin')
      .split('\n')
      .map((line) => line.split('refs/heads/')[1])
  const commitIn = (cwd: string, file: string) => {
    writeFileSync(join(cwd, file), file)
    git(cwd, 'add', file)
    git(cwd, 'commit', '-q', '-m', file)
  }
  /** A bare remote holding main, with origin/HEAD pointing at it as a clone has. */
  const addRemote = () => {
    git(root, 'init', '-q', '--bare', '-b', 'main', remote)
    git(repo, 'remote', 'add', 'origin', remote)
    git(repo, 'push', '-q', '-u', 'origin', 'main')
    git(repo, 'remote', 'set-head', 'origin', 'main')
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-cleanup-')))
    repo = join(root, 'repo')
    wt = join(root, 'wt')
    remote = join(root, 'remote.git')
    mkdirSync(repo)
    git(repo, 'init', '-q', '-b', 'main')
    commitIn(repo, 'README')
    git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
  })
  afterEach(() => {
    for (const child of children.splice(0)) child.kill()
    rmSync(root, { recursive: true, force: true })
  })

  it('removes a clean worktree whose branch tip is on main, with its branch', async () => {
    expect(await clean(wt, false)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(existsSync(wt)).toBe(false)
    expect(branches()).toEqual(['main'])
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(wt)
  })

  it('keeps a worktree with uncommitted files untouched, and removes it when forced', async () => {
    writeFileSync(join(wt, 'draft.txt'), 'unsaved')
    writeFileSync(join(wt, 'README'), 'edited')
    expect(await clean(wt, false)).toEqual({
      status: 'kept', name: 'wt', branch: 'feat', uncommitted: 2, unsaved: 0, running: 0,
    })
    expect(existsSync(join(wt, 'draft.txt'))).toBe(true)
    expect(branches()).toEqual(['feat', 'main'])

    expect(await clean(wt, true)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(existsSync(wt)).toBe(false)
    expect(branches()).toEqual(['main'])
  })

  it('keeps a worktree whose branch has a commit held nowhere else, and removes it and the branch when forced', async () => {
    commitIn(wt, 'work.txt')
    expect(await clean(wt, false)).toEqual({
      status: 'kept', name: 'wt', branch: 'feat', uncommitted: 0, unsaved: 1, running: 0,
    })
    expect(existsSync(wt)).toBe(true)
    expect(branches()).toEqual(['feat', 'main'])

    expect(await clean(wt, true)).toMatchObject({ status: 'removed' })
    expect(existsSync(wt)).toBe(false)
    expect(branches()).toEqual(['main'])
  })

  it('counts a detached worktree commit as unsaved, and names no branch', async () => {
    git(wt, 'checkout', '-q', '--detach')
    commitIn(wt, 'loose.txt')
    expect(await clean(wt, false)).toEqual({
      status: 'kept', name: 'wt', branch: null, uncommitted: 0, unsaved: 1, running: 0,
    })
    expect(await clean(wt, true)).toEqual({ status: 'removed', name: 'wt', branch: null })
    expect(branches()).toEqual(['feat', 'main']) // a detached worktree takes no branch with it
  })

  /** feat pushed with one commit and merged into the remote's main; its remote branch is still there. */
  const mergeFeatOnRemote = () => {
    commitIn(wt, 'merged.txt')
    git(wt, 'push', '-q', '-u', 'origin', 'feat')
    git(repo, 'merge', '-q', '--no-ff', 'feat', '-m', 'Merge feat')
    git(repo, 'push', '-q', 'origin', 'main')
  }

  /** feat pushed, squash-merged into the remote's main as one commit, its remote branch deleted, as a host does. */
  const squashMergeFeat = () => {
    commitIn(wt, 'one.txt')
    commitIn(wt, 'two.txt')
    git(wt, 'push', '-q', '-u', 'origin', 'feat')
    git(repo, 'merge', '-q', '--squash', 'feat')
    git(repo, 'commit', '-q', '-m', 'feat (#1)')
    git(repo, 'push', '-q', 'origin', 'main')
    git(remote, 'branch', '-D', 'feat')
    git(repo, 'fetch', '-q', '--prune')
  }

  it('treats a branch whose upstream is gone as merged when its change is squashed into the remote default branch', async () => {
    addRemote()
    squashMergeFeat()

    expect(await clean(wt, false)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(existsSync(wt)).toBe(false)
    expect(branches()).toEqual(['main'])
  })

  it('asks before losing work added after the squash merge, though the upstream is gone', async () => {
    addRemote()
    squashMergeFeat()
    commitIn(wt, 'after.txt')

    // All three branch commits count: the squash on main is a different commit, so none of them is held anywhere else.
    expect(await clean(wt, false)).toEqual({ status: 'kept', name: 'wt', branch: 'feat', uncommitted: 0, unsaved: 3, running: 0 })
    expect(existsSync(wt)).toBe(true)
  })

  it('asks, rather than failing, for a gone-upstream branch that shares no history with the remote default branch', async () => {
    addRemote()
    git(wt, 'checkout', '-q', '--orphan', 'orphan')
    commitIn(wt, 'orphan.txt')
    git(wt, 'push', '-q', '-u', 'origin', 'orphan')
    git(remote, 'branch', '-D', 'orphan')
    git(repo, 'fetch', '-q', '--prune')

    expect(await clean(wt, false)).toMatchObject({ status: 'kept', branch: 'orphan', unsaved: 1 })
    expect(existsSync(wt)).toBe(true)
  })

  it('asks, rather than failing, when origin/HEAD names a default branch the remote renamed and a fetch pruned', async () => {
    addRemote()
    commitIn(wt, 'renamed.txt')
    git(wt, 'push', '-q', '-u', 'origin', 'feat')
    git(remote, 'branch', '-D', 'feat')
    git(remote, 'branch', '-m', 'main', 'trunk')
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/trunk')
    git(repo, 'fetch', '-q', '--prune')
    // origin/HEAD still names origin/main, which the prune removed.
    git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    expect(() => git(repo, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main')).toThrow()

    expect(await clean(wt, false)).toEqual({ status: 'kept', name: 'wt', branch: 'feat', uncommitted: 0, unsaved: 1, running: 0 })
    expect(existsSync(wt)).toBe(true)
  })

  it('asks before losing the commits of a branch whose upstream is gone without being merged', async () => {
    addRemote()
    commitIn(wt, 'abandoned.txt')
    git(wt, 'push', '-q', '-u', 'origin', 'feat')
    git(remote, 'branch', '-D', 'feat')
    git(repo, 'fetch', '-q', '--prune')

    expect(await clean(wt, false)).toMatchObject({ status: 'kept', unsaved: 1 })
    expect(branches()).toEqual(['feat', 'main'])
  })

  it('keeps the remote branch when someone pushed to it since the last fetch', async () => {
    addRemote()
    mergeFeatOnRemote()
    // Another clone adds a commit to feat on the remote; this clone never fetches it.
    const other = join(root, 'other')
    git(root, 'clone', '-q', '-b', 'feat', remote, other)
    commitIn(other, 'theirs.txt')
    git(other, 'push', '-q', 'origin', 'feat')

    await expect(clean(wt, false)).rejects.toThrow(/deleting the branch on origin failed/)
    expect(remoteBranches()).toEqual(['feat', 'main'])
    expect(git(remote, 'log', '-1', '--format=%s', 'feat')).toBe('theirs.txt')
  })

  it('deletes the remote branch once it is merged into the remote default branch', async () => {
    addRemote()
    mergeFeatOnRemote()
    expect(remoteBranches()).toEqual(['feat', 'main'])

    expect(await clean(wt, false)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(existsSync(wt)).toBe(false)
    expect(branches()).toEqual(['main'])
    expect(remoteBranches()).toEqual(['main'])
  })

  it('removes the local worktree of a pushed, unmerged branch but keeps the remote branch (it may have an open PR)', async () => {
    addRemote()
    commitIn(wt, 'open-pr.txt')
    git(wt, 'push', '-q', '-u', 'origin', 'feat')

    expect(await clean(wt, false)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(existsSync(wt)).toBe(false)
    expect(branches()).toEqual(['main'])
    expect(remoteBranches()).toEqual(['feat', 'main'])
  })

  it('never deletes the remote branch a worktree was cut from, though it tracks it', async () => {
    addRemote()
    const cut = join(root, 'cut')
    git(repo, 'worktree', 'add', '-q', '--track', '-b', 'cut', cut, 'origin/main')
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'cut@{upstream}')).toBe('origin/main')

    expect(await clean(cut, false)).toEqual({ status: 'removed', name: 'cut', branch: 'cut' })
    expect(remoteBranches()).toEqual(['main'])
  })

  it('throws, saying what was removed, when deleting a merged remote branch fails', async () => {
    addRemote()
    mergeFeatOnRemote()
    git(repo, 'remote', 'set-url', 'origin', join(root, 'unreachable.git'))

    await expect(clean(wt, false)).rejects.toThrow(
      /Removed the worktree wt and its branch feat, but deleting the branch on origin failed: .*unreachable/,
    )
    expect(existsSync(wt)).toBe(false)
    expect(branches()).toEqual(['main'])
  })

  it('keeps a worktree a process is running in, and removes it when forced', async () => {
    mkdirSync(join(wt, 'sub'))
    const child = spawn('sleep', ['30'], { cwd: join(wt, 'sub'), stdio: 'ignore' })
    children.push(child)
    await new Promise((resolve) => child.once('spawn', resolve))

    const kept = await clean(wt, false, true)
    expect(kept).toMatchObject({ status: 'kept', name: 'wt', branch: 'feat', uncommitted: 0, unsaved: 0 })
    expect(kept.status === 'kept' && kept.running).toBeGreaterThanOrEqual(1)
    expect(existsSync(wt)).toBe(true)

    expect(await clean(wt, true, true)).toMatchObject({ status: 'removed' })
  })

  it('counts no process in a worktree nothing runs in, with the real process listing', async () => {
    expect(await clean(wt, false, true)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(existsSync(wt)).toBe(false)
  })

  it('refuses a main checkout and a folder inside a worktree, removing nothing', async () => {
    await expect(clean(repo, true)).rejects.toThrow('is not a linked git worktree')
    mkdirSync(join(wt, 'src'))
    await expect(clean(join(wt, 'src'), true)).rejects.toThrow('is not the root of its git worktree')
    const plain = join(root, 'plain')
    mkdirSync(plain)
    await expect(clean(plain, true)).rejects.toThrow()
    expect(existsSync(join(repo, 'README'))).toBe(true)
    expect(existsSync(wt)).toBe(true)
    expect(branches()).toEqual(['feat', 'main'])
  })

  it('reports none for a worktree that is already gone', async () => {
    expect(await clean(join(root, 'gone'), false)).toEqual({ status: 'none' })
  })
})
