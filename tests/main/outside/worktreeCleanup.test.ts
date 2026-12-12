// @vitest-environment node
import { type ChildProcess, spawn } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { inWorktreeTurn } from '../../../src/main/git/worktreeTurn'
import { cleanUpWorktree } from '../../../src/main/outside/worktreeCleanup'
import type { WorktreeCleanup } from '../../../src/shared/types'
import { waitUntil } from '../../processes'
import { commitIn, git } from '../git/repo'

/**
 * Copies a fixture made in `from` to `to`, then points the paths git wrote into it there: the worktree's link to the
 * repository and back, and origin's URL.
 */
function copyFixture(from: string, to: string): void {
  cpSync(from, to, { recursive: true })
  for (const file of [join(to, 'wt', '.git'), join(to, 'repo', '.git', 'worktrees', 'wt', 'gitdir'), join(to, 'repo', '.git', 'config')]) {
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll(from, to))
  }
}

/**
 * Cleans up the worktree at `path`, named by its folder as worktreeOf names one. Nothing runs in it unless `real`:
 * only the tests about running processes use the real system-wide lsof, which, run per case, loads the machine enough
 * to slow timing tests in other files.
 */
const clean = (path: string, force: boolean, real = false) =>
  cleanUpWorktree({ name: basename(path), path }, force, real ? undefined : async () => 0)

// Real git per call: a case still runs up to ~20 launches in sequence (its own story, then the cleanup's). Their own
// work is ~16ms each, but on a loaded machine each launch waits 0.1 to 0.7s to start (measured 2026-12-02 at load ~200
// on 14 cores), so the cases' own time stays generous.
describe('cleanUpWorktree', { timeout: 60_000 }, () => {
  /** The starting repositories, made once for the file (see beforeAll). */
  let fixtures: string
  let root: string
  let repo: string
  let wt: string
  let remote: string
  const children: ChildProcess[] = []

  /** Adds a repository of one commit to repo as the submodule `sub`, committed, and resets wt onto it: its folder empty. */
  const addSubmodule = async () => {
    const sub = join(root, 'sub')
    mkdirSync(sub)
    await git(sub, 'init', '-q', '-b', 'main')
    await commitIn(sub, 'S')
    await git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub')
    await git(repo, 'commit', '-q', '-m', 'sub')
    await git(wt, 'reset', '-q', '--hard', 'main')
  }

  const branches = async () => (await git(repo, 'branch', '--format=%(refname:short)')).split('\n')
  const remoteBranches = async () =>
    (await git(repo, 'ls-remote', '--heads', 'origin')).split('\n').map((line) => line.split('refs/heads/')[1])
  /** Starts the case from the fixture with a remote instead: a bare remote holding main, origin/HEAD set as a clone has. */
  const startWithRemote = () => {
    rmSync(root, { recursive: true, force: true })
    copyFixture(join(fixtures, 'remote'), root)
  }

  // Every case starts from repositories git made once here and the case copies, rather than from its own git runs: on a
  // loaded machine one launch can wait seconds to start, and making them per case took up to 9 launches before each.
  // `plain`: repo (main, one commit) with the worktree wt on feat. `remote`: that, plus remote.git holding main.
  beforeAll(async () => {
    fixtures = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-cleanup-fixtures-')))
    const plain = join(fixtures, 'plain')
    const plainRepo = join(plain, 'repo')
    mkdirSync(plainRepo, { recursive: true })
    await git(plainRepo, 'init', '-q', '-b', 'main')
    await commitIn(plainRepo, 'README')
    await git(plainRepo, 'worktree', 'add', '-q', '-b', 'feat', join(plain, 'wt'))

    const withRemote = join(fixtures, 'remote')
    copyFixture(plain, withRemote)
    const remoteRepo = join(withRemote, 'repo')
    await git(withRemote, 'init', '-q', '--bare', '-b', 'main', join(withRemote, 'remote.git'))
    await git(remoteRepo, 'remote', 'add', 'origin', join(withRemote, 'remote.git'))
    await git(remoteRepo, 'push', '-q', '-u', 'origin', 'main')
    await git(remoteRepo, 'remote', 'set-head', 'origin', 'main')
  })
  afterAll(() => rmSync(fixtures, { recursive: true, force: true }))

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-cleanup-')))
    repo = join(root, 'repo')
    wt = join(root, 'wt')
    remote = join(root, 'remote.git')
    copyFixture(join(fixtures, 'plain'), root)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    for (const child of children.splice(0)) child.kill()
    rmSync(root, { recursive: true, force: true })
  })

  it('starts each case from a copy git reads as its own repository and worktree', async () => {
    expect(await git(wt, 'rev-parse', '--show-toplevel')).toBe(wt)
    expect(await git(wt, 'rev-parse', '--path-format=absolute', '--git-common-dir')).toBe(join(repo, '.git'))
    expect(await git(repo, 'worktree', 'list', '--porcelain')).toContain(`worktree ${wt}\n`)
    expect(await git(wt, 'status', '--porcelain')).toBe('')
    startWithRemote()
    expect(await git(repo, 'remote', 'get-url', 'origin')).toBe(remote)
    expect(await git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD')).toBe('refs/remotes/origin/main')
    expect(await remoteBranches()).toEqual(['main'])
  })

  it('removes a clean worktree whose branch tip is on main, with its branch', async () => {
    expect(await clean(wt, false)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(existsSync(wt)).toBe(false)
    expect(await branches()).toEqual(['main'])
    expect(await git(repo, 'worktree', 'list', '--porcelain')).not.toContain(wt)
  })

  it('keeps a worktree with uncommitted files untouched, and removes it when forced', async () => {
    writeFileSync(join(wt, 'draft.txt'), 'unsaved')
    writeFileSync(join(wt, 'README'), 'edited')
    expect(await clean(wt, false)).toEqual({
      status: 'kept', name: 'wt', branch: 'feat', uncommitted: 2, unsaved: 0, running: 0,
    })
    expect(existsSync(join(wt, 'draft.txt'))).toBe(true)
    expect(await branches()).toEqual(['feat', 'main'])

    expect(await clean(wt, true)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(existsSync(wt)).toBe(false)
    expect(await branches()).toEqual(['main'])
  })

  it('keeps a worktree whose untracked files the repository hides from status, or whose edits git is told not to check', async () => {
    // A repository whose status lists no untracked files: they count all the same.
    await git(repo, 'config', 'status.showUntrackedFiles', 'no')
    writeFileSync(join(wt, 'draft.txt'), 'unsaved')
    expect(await git(wt, 'status', '--porcelain')).toBe('')
    expect(await clean(wt, false)).toEqual({ status: 'kept', name: 'wt', branch: 'feat', uncommitted: 1, unsaved: 0, running: 0 })
    expect(readFileSync(join(wt, 'draft.txt'), 'utf8')).toBe('unsaved')
    rmSync(join(wt, 'draft.txt'))
    // An edit to a file marked assume-unchanged, then to one marked skip-worktree: status shows neither, both count.
    writeFileSync(join(wt, 'README'), 'edited')
    await git(wt, 'update-index', '--assume-unchanged', 'README')
    expect(await git(wt, 'status', '--porcelain')).toBe('')
    expect(await clean(wt, false)).toEqual({ status: 'kept', name: 'wt', branch: 'feat', uncommitted: 1, unsaved: 0, running: 0 })
    await git(wt, 'update-index', '--no-assume-unchanged', 'README')
    await git(wt, 'update-index', '--skip-worktree', 'README')
    expect(await git(wt, 'status', '--porcelain')).toBe('')
    expect(await clean(wt, false)).toEqual({ status: 'kept', name: 'wt', branch: 'feat', uncommitted: 1, unsaved: 0, running: 0 })
    expect(readFileSync(join(wt, 'README'), 'utf8')).toBe('edited')
    expect(await branches()).toEqual(['feat', 'main'])
  })

  it('keeps a worktree whose branch has a commit held nowhere else, and removes it and the branch when forced', async () => {
    await commitIn(wt, 'work.txt')
    expect(await clean(wt, false)).toEqual({
      status: 'kept', name: 'wt', branch: 'feat', uncommitted: 0, unsaved: 1, running: 0,
    })
    expect(existsSync(wt)).toBe(true)
    expect(await branches()).toEqual(['feat', 'main'])

    expect(await clean(wt, true)).toMatchObject({ status: 'removed' })
    expect(existsSync(wt)).toBe(false)
    expect(await branches()).toEqual(['main'])
  })

  // Claude Code locks the worktrees it makes for agents and background sessions, and a `claude -p` run leaves its lock
  // in place; git's plain `worktree remove` refuses a locked worktree.
  it('removes a locked worktree once nothing in it would be lost, and keeps it locked when something would', async () => {
    await git(repo, 'worktree', 'lock', '--reason', 'claude agent', wt)
    await expect(git(repo, 'worktree', 'remove', wt)).rejects.toThrow(/locked/)
    // Kept (the last of the checks, so every one ran before any unlock): still there and still locked.
    expect(await cleanUpWorktree({ name: 'wt', path: wt }, false, async () => 1)).toMatchObject({ status: 'kept', running: 1 })
    const listed = (await git(repo, 'worktree', 'list', '--porcelain')).split('\n\n')
    expect(listed.find((entry) => entry.startsWith(`worktree ${wt}\n`))).toContain('\nlocked claude agent')

    expect(await clean(wt, false)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(existsSync(wt)).toBe(false)
    expect(await branches()).toEqual(['main'])
  })

  it('deletes the branch only at the commit its checks passed: one committed to after them stays', async () => {
    // Committed to once the checks ran, before the removal: the worktree stays clean, so git removes it.
    const late = async () => {
      await git(wt, 'commit', '-q', '--allow-empty', '-m', 'late')
      return 0
    }
    expect(await cleanUpWorktree({ name: 'wt', path: wt }, false, late)).toEqual({ status: 'removed', name: 'wt', branch: null })
    expect(existsSync(wt)).toBe(false)
    expect(await branches()).toEqual(['feat', 'main'])
    expect(await git(repo, 'log', '-1', '--format=%s', 'feat')).toBe('late')
  })

  it("waits for Orbit's change to the repository's worktrees under way before it checks, unlocks or removes", async () => {
    await git(repo, 'worktree', 'lock', '--reason', 'claude agent', wt)
    const half = join(repo, '.git', 'worktrees', 'half-made')
    let checked = false
    let cleaning!: Promise<WorktreeCleanup>
    await inWorktreeTurn(join(repo, '.git'), async () => {
      // Its entry as git leaves it between writing the gitdir and the commondir: a worktree listing dies on it.
      mkdirSync(half, { recursive: true })
      writeFileSync(join(half, 'gitdir'), `${join(root, 'half-made', '.git')}\n`)
      writeFileSync(join(half, 'commondir'), '')
      cleaning = cleanUpWorktree({ name: 'wt', path: wt }, false, async () => ((checked = true), 0))
      // As many git starts, one after another, as a cleanup that took no turn needs to reach its last check.
      for (let i = 0; i < 4; i++) await git(repo, '--version')
      expect(checked).toBe(false)
      await expect(git(repo, 'worktree', 'unlock', wt)).rejects.toThrow(/failed to read .*half-made\/commondir/)
      rmSync(half, { recursive: true })
    })
    expect(await cleaning).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(existsSync(wt)).toBe(false)
  })

  it('locks a worktree again, with its reason, when git refuses the remove after the unlock', async () => {
    // A worktree holding a submodule passes every check, then a plain remove refuses it.
    await addSubmodule()
    await git(wt, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init')
    await git(repo, 'worktree', 'lock', '--reason', 'claude agent', wt)

    await expect(clean(wt, false)).rejects.toThrow(/submodules/)
    expect(existsSync(join(wt, 'sub', 'S'))).toBe(true)
    const listed = (await git(repo, 'worktree', 'list', '--porcelain')).split('\n\n')
    expect(listed.find((entry) => entry.startsWith(`worktree ${wt}\n`))).toContain('\nlocked claude agent')
  })

  it('counts a detached worktree commit as unsaved, and names no branch', async () => {
    await git(wt, 'checkout', '-q', '--detach')
    await commitIn(wt, 'loose.txt')
    expect(await clean(wt, false)).toEqual({
      status: 'kept', name: 'wt', branch: null, uncommitted: 0, unsaved: 1, running: 0,
    })
    expect(await clean(wt, true)).toEqual({ status: 'removed', name: 'wt', branch: null })
    expect(await branches()).toEqual(['feat', 'main']) // a detached worktree takes no branch with it
  })

  /** feat pushed with one commit and merged into the remote's main; its remote branch is still there. */
  const mergeFeatOnRemote = async () => {
    await commitIn(wt, 'merged.txt')
    await git(wt, 'push', '-q', '-u', 'origin', 'feat')
    await git(repo, 'merge', '-q', '--no-ff', 'feat', '-m', 'Merge feat')
    await git(repo, 'push', '-q', 'origin', 'main')
  }

  /** feat pushed, squash-merged into the remote's main as one commit, its remote branch deleted, as a host does. */
  const squashMergeFeat = async () => {
    await commitIn(wt, 'one.txt')
    await commitIn(wt, 'two.txt')
    await git(wt, 'push', '-q', '-u', 'origin', 'feat')
    await git(repo, 'merge', '-q', '--squash', 'feat')
    await git(repo, 'commit', '-q', '-m', 'feat (#1)')
    await git(repo, 'push', '-q', 'origin', 'main')
    await git(remote, 'branch', '-D', 'feat')
    await git(repo, 'fetch', '-q', '--prune')
  }

  it('treats a branch whose upstream is gone as merged when its change is squashed into the remote default branch', async () => {
    startWithRemote()
    await squashMergeFeat()

    expect(await clean(wt, false)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(existsSync(wt)).toBe(false)
    expect(await branches()).toEqual(['main'])
  })

  it('asks before losing work added after the squash merge, though the upstream is gone', async () => {
    startWithRemote()
    await squashMergeFeat()
    await commitIn(wt, 'after.txt')

    // All three branch commits count: the squash on main is a different commit, so none of them is held anywhere else.
    expect(await clean(wt, false)).toEqual({ status: 'kept', name: 'wt', branch: 'feat', uncommitted: 0, unsaved: 3, running: 0 })
    expect(existsSync(wt)).toBe(true)
  })

  it('asks, rather than failing, for a gone-upstream branch that shares no history with the remote default branch', async () => {
    startWithRemote()
    await git(wt, 'checkout', '-q', '--orphan', 'orphan')
    await commitIn(wt, 'orphan.txt')
    await git(wt, 'push', '-q', '-u', 'origin', 'orphan')
    await git(remote, 'branch', '-D', 'orphan')
    await git(repo, 'fetch', '-q', '--prune')

    expect(await clean(wt, false)).toMatchObject({ status: 'kept', branch: 'orphan', unsaved: 1 })
    expect(existsSync(wt)).toBe(true)
  })

  it('asks, rather than failing, when origin/HEAD names a default branch the remote renamed and a fetch pruned', async () => {
    startWithRemote()
    await commitIn(wt, 'renamed.txt')
    await git(wt, 'push', '-q', '-u', 'origin', 'feat')
    await git(remote, 'branch', '-D', 'feat')
    await git(remote, 'branch', '-m', 'main', 'trunk')
    await git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/trunk')
    await git(repo, 'fetch', '-q', '--prune')
    // origin/HEAD still names origin/main, which the prune removed.
    await git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    await expect(git(repo, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main')).rejects.toThrow()

    expect(await clean(wt, false)).toEqual({ status: 'kept', name: 'wt', branch: 'feat', uncommitted: 0, unsaved: 1, running: 0 })
    expect(existsSync(wt)).toBe(true)
  })

  it('asks before losing the commits of a branch whose upstream is gone without being merged', async () => {
    startWithRemote()
    await commitIn(wt, 'abandoned.txt')
    await git(wt, 'push', '-q', '-u', 'origin', 'feat')
    await git(remote, 'branch', '-D', 'feat')
    await git(repo, 'fetch', '-q', '--prune')

    expect(await clean(wt, false)).toMatchObject({ status: 'kept', unsaved: 1 })
    expect(await branches()).toEqual(['feat', 'main'])
  })

  it('keeps the remote branch when someone pushed to it since the last fetch', async () => {
    startWithRemote()
    await mergeFeatOnRemote()
    // Another clone adds a commit to feat on the remote; this clone never fetches it.
    const other = join(root, 'other')
    await git(root, 'clone', '-q', '-b', 'feat', remote, other)
    await commitIn(other, 'theirs.txt')
    await git(other, 'push', '-q', 'origin', 'feat')

    await expect(clean(wt, false)).rejects.toThrow(/deleting the branch on origin failed/)
    expect(await remoteBranches()).toEqual(['feat', 'main'])
    expect(await git(remote, 'log', '-1', '--format=%s', 'feat')).toBe('theirs.txt')
  })

  it('deletes the remote branch once it is merged into the remote default branch', async () => {
    startWithRemote()
    await mergeFeatOnRemote()
    expect(await remoteBranches()).toEqual(['feat', 'main'])

    expect(await clean(wt, false)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(existsSync(wt)).toBe(false)
    expect(await branches()).toEqual(['main'])
    expect(await remoteBranches()).toEqual(['main'])
  })

  it('removes the local worktree of a pushed, unmerged branch but keeps the remote branch (it may have an open PR)', async () => {
    startWithRemote()
    await commitIn(wt, 'open-pr.txt')
    await git(wt, 'push', '-q', '-u', 'origin', 'feat')

    expect(await clean(wt, false)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
    expect(existsSync(wt)).toBe(false)
    expect(await branches()).toEqual(['main'])
    expect(await remoteBranches()).toEqual(['feat', 'main'])
  })

  it('never deletes the remote branch a worktree was cut from, though it tracks it', async () => {
    startWithRemote()
    const cut = join(root, 'cut')
    await git(repo, 'worktree', 'add', '-q', '--track', '-b', 'cut', cut, 'origin/main')
    expect(await git(repo, 'rev-parse', '--abbrev-ref', 'cut@{upstream}')).toBe('origin/main')

    expect(await clean(cut, false)).toEqual({ status: 'removed', name: 'cut', branch: 'cut' })
    expect(await remoteBranches()).toEqual(['main'])
  })

  it('throws, saying what was removed, when deleting a merged remote branch fails', async () => {
    startWithRemote()
    await mergeFeatOnRemote()
    await git(repo, 'remote', 'set-url', 'origin', join(root, 'unreachable.git'))

    await expect(clean(wt, false)).rejects.toThrow(
      /Removed the worktree wt and its branch feat, but deleting the branch on origin failed: .*unreachable/,
    )
    expect(existsSync(wt)).toBe(false)
    expect(await branches()).toEqual(['main'])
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
    expect(await branches()).toEqual(['feat', 'main'])
  })

  it('reports none for a worktree that is already gone', async () => {
    expect(await clean(join(root, 'gone'), false)).toEqual({ status: 'none' })
  })

  it("reports none for a worktree removed while it waited for the repository's turn, its branch untouched", async () => {
    // A git that leaves a mark once the cleanup's first read of the worktree has run, so it goes right after that read.
    const bin = join(root, 'bin')
    const read = join(root, 'read')
    mkdirSync(bin)
    writeFileSync(join(bin, 'git'), ['#!/bin/sh', 'PATH="$ORBIT_TEST_REAL_PATH"', 'git "$@"', 'code=$?', `[ "$1" = rev-parse ] && : > '${read}'`, 'exit $code', ''].join('\n'))
    chmodSync(join(bin, 'git'), 0o755)
    vi.stubEnv('ORBIT_TEST_REAL_PATH', process.env.PATH ?? '')
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`)
    let cleaning!: Promise<WorktreeCleanup>
    await inWorktreeTurn(join(repo, '.git'), async () => {
      cleaning = cleanUpWorktree({ name: 'wt', path: wt }, false, async () => 0)
      await waitUntil(() => expect(existsSync(read)).toBe(true), cleaning)
      vi.unstubAllEnvs()
      await git(repo, 'worktree', 'remove', wt)
    })
    expect(await cleaning).toEqual({ status: 'none' })
    expect(existsSync(wt)).toBe(false)
    expect(await git(repo, 'branch', '--list', 'feat')).toBe('feat')
  })
})
