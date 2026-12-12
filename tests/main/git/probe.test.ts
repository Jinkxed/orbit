// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as cli from '../../../src/main/git/cli'
import { landedAfterRemoval, probeGit, probeGitAt } from '../../../src/main/git/probe'
import { commitIn, git, repoTemplate, tempRepo } from './repo'

// Every case's repository, made while the file loads rather than inside the first case's hook.
await repoTemplate('main')

// The probe's own git calls and squash checks are recorded (each still runs for real), so a case can tell which
// commits a read walked.
vi.mock('../../../src/main/git/cli', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/main/git/cli')>()
  return { ...real, git: vi.fn(real.git), squashMerged: vi.fn(real.squashMerged) }
})

// Real git per case, up to ~20 launches each; on a loaded machine one launch can wait over a second to start (the
// origin case took 34 s at load), so the limit is generous (see worktreeCleanup.test.ts).
describe('probeGit', { timeout: 120_000 }, () => {
  let root: string
  let repo: string
  let common: string
  let wt: string

  beforeEach(async () => {
    ;({ root, repo } = await tempRepo('orbit-git-probe-'))
    common = join(repo, '.git')
    wt = join(root, 'wt')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  /** A worktree on a new branch `feat` cut from main, with `n` commits of its own; returns its HEAD. */
  const featWith = async (n: number): Promise<string> => {
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    let head = await git(wt, 'rev-parse', 'HEAD')
    for (let i = 0; i < n; i++) head = await commitIn(wt, `feat-${i}`)
    return head
  }

  it('reads null for a folder in no repository', async () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-git-plain-')))
    try {
      expect(await probeGit(plain)).toBeNull()
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
  })

  it('reads the base branch itself as clean, with main as its base', async () => {
    expect(await probeGit(repo)).toEqual({
      branch: 'main',
      headSha: await git(repo, 'rev-parse', 'HEAD'),
      state: 'clean',
      changed: 0,
      ahead: 0,
      base: 'main',
      commonDir: common,
      toplevel: repo,
    })
  })

  it('reads a subfolder with its worktree root as toplevel', async () => {
    mkdirSync(join(repo, 'sub'))
    expect(await probeGit(join(repo, 'sub'))).toMatchObject({ branch: 'main', commonDir: common, toplevel: repo })
    await featWith(0)
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', commonDir: common, toplevel: wt })
  })

  it('reads a repository with no commit yet, one file written, as uncommitted with no head and no base', async () => {
    const fresh = join(root, 'fresh')
    mkdirSync(fresh)
    await git(fresh, 'init', '-q', '-b', 'main')
    writeFileSync(join(fresh, 'first.txt'), 'first')
    expect(await probeGit(fresh)).toEqual({
      branch: 'main',
      headSha: null,
      state: 'uncommitted',
      changed: 1,
      ahead: 0,
      base: null,
      commonDir: join(fresh, '.git'),
      toplevel: fresh,
    })
  })

  it('rejects, rather than reading no repository, when git cannot run in the folder at all (it vanished)', async () => {
    await expect(probeGit(join(root, 'vanished'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects, rather than reading no repository, when status fails in a repository (a corrupt index)', async () => {
    writeFileSync(join(common, 'index'), 'not an index')
    await expect(probeGit(repo)).rejects.toThrow(/git status failed/)
  })

  it("runs no fsmonitor command the repository's own config names", async () => {
    const marker = join(root, 'fsmonitor-ran')
    const hook = join(root, 'fsmonitor.sh')
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 })
    await git(repo, 'config', 'core.fsmonitor', hook)
    expect(await probeGit(repo)).toMatchObject({ branch: 'main', state: 'clean' })
    expect(existsSync(marker)).toBe(false)
  })

  it('counts changed files, untracked ones too, as uncommitted', async () => {
    writeFileSync(join(repo, 'README'), 'edited')
    writeFileSync(join(repo, 'draft.txt'), 'new')
    expect(await probeGit(repo)).toMatchObject({ branch: 'main', state: 'uncommitted', changed: 2, ahead: 0 })
  })

  it('reads a branch with two commits main lacks as committed, two ahead', async () => {
    const head = await featWith(2)
    expect(await probeGit(wt)).toEqual({ branch: 'feat', headSha: head, state: 'committed', changed: 0, ahead: 2, base: 'main', commonDir: common, toplevel: wt })
  })

  it('uncommitted comes first, with the commits ahead still counted', async () => {
    await featWith(2)
    writeFileSync(join(wt, 'wip.txt'), 'wip')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'uncommitted', changed: 1, ahead: 2 })
  })

  it('reads a branch merged into main with --no-ff as merged', async () => {
    await featWith(2)
    await commitIn(repo, 'main-moved')
    await git(repo, 'merge', '-q', '--no-ff', 'feat', '-m', 'merge feat')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'merged', ahead: 0, base: 'main' })
  })

  it('reads a branch that took newer main in, then was merged --no-ff, as merged', async () => {
    await featWith(1)
    await commitIn(repo, 'main-moved')
    await git(wt, 'merge', '-q', '--no-edit', 'main')
    await git(repo, 'merge', '-q', '--no-ff', 'feat', '-m', 'merge feat')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'merged', ahead: 0 })
  })

  it('reads a branch squash-merged into main as merged, its commits still ahead', async () => {
    await featWith(2)
    await git(repo, 'merge', '-q', '--squash', 'feat')
    await git(repo, 'commit', '-q', '-m', 'squash feat')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'merged', ahead: 2 })
  })

  it('reads a branch landed one commit at a time with new shas (rebase and merge) as merged', async () => {
    await featWith(3)
    // main moves on first, so the replayed commits get new parents and new shas, as a rebase and merge makes.
    await commitIn(repo, 'main-moved')
    for (const sha of (await git(repo, 'rev-list', '--reverse', 'main..feat')).split('\n')) await git(repo, 'cherry-pick', sha)
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'merged', ahead: 3 })
  })

  it('a rebase that landed only some of the commits still reads committed', async () => {
    await featWith(2)
    await commitIn(repo, 'main-moved')
    const [first] = (await git(repo, 'rev-list', '--reverse', 'main..feat')).split('\n')
    await git(repo, 'cherry-pick', first!)
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'committed', ahead: 2 })
  })

  it('reads a branch replayed on main with one commit changed only in whitespace as committed', async () => {
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    writeFileSync(join(wt, 'one.py'), 'a = 1\n')
    await git(wt, 'add', '.')
    await git(wt, 'commit', '-q', '-m', 'one')
    writeFileSync(join(wt, 'two.py'), 'if a:\n    b = 2\n')
    await git(wt, 'add', '.')
    await git(wt, 'commit', '-q', '-m', 'two')
    // main moves on first, so the replayed commits get new shas. The first lands as it is; the second with its body no
    // longer indented, which Python reads as other code.
    await commitIn(repo, 'main-moved')
    await git(repo, 'cherry-pick', (await git(repo, 'rev-list', '--reverse', 'main..feat')).split('\n')[0]!)
    writeFileSync(join(repo, 'two.py'), 'if a:\nb = 2\n')
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-q', '-m', 'two, reindented')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'committed', ahead: 2 })
  })

  it('reads a branch whose whole change is on main but for one indent, as a squash, as committed', async () => {
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    writeFileSync(join(wt, 'total.py'), 'for x in xs:\n    t += x\n    return t\n')
    await git(wt, 'add', '.')
    await git(wt, 'commit', '-q', '-m', 'total')
    writeFileSync(join(wt, 'total.py'), 'for x in xs:\n    t += x\nreturn t\n')
    await git(wt, 'commit', '-q', '-am', 'return after the loop')
    // The first commit squashed onto main: the branch's whole change differs from it only by that indent.
    writeFileSync(join(repo, 'total.py'), 'for x in xs:\n    t += x\n    return t\n')
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-q', '-m', 'squash feat')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'committed', ahead: 2 })
  })

  it('reads a squash merge as merged though main changed its file since beside a binary that prints past 16 MiB', async () => {
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    writeFileSync(join(wt, 'notes.txt'), 'one\n')
    await git(wt, 'add', '.')
    await git(wt, 'commit', '-q', '-m', 'notes')
    await git(repo, 'merge', '-q', '--squash', 'feat')
    await git(repo, 'commit', '-q', '-m', 'squash feat')
    // Newest: the same file again, beside 14 MiB that does not compress, which a patch prints as about 18 MiB.
    writeFileSync(join(repo, 'notes.txt'), 'one\ntwo\n')
    writeFileSync(join(repo, 'big.bin'), randomBytes(14 * 1024 * 1024))
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-q', '-m', 'big')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'merged', ahead: 1 })
  })

  /**
   * A branch `feat` whose newest commit alone adds a file named with a leading space, `first` a commit before it (git
   * lists that file first, newest commit first); returns its commits, oldest first.
   */
  const leadingSpace = async (first: [string, string]): Promise<string[]> => {
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    writeFileSync(join(wt, first[0]), first[1])
    await git(wt, 'add', '.')
    await git(wt, 'commit', '-q', '-m', 'first')
    writeFileSync(join(wt, ' notes.txt'), 'one\n')
    await git(wt, 'add', '.')
    await git(wt, 'commit', '-q', '-m', 'notes')
    return (await git(repo, 'rev-list', '--reverse', 'main..feat')).split('\n')
  }

  it('reads a branch squash-merged as merged when a file of it is named with a leading space', async () => {
    // Its whole change is that one file, so the squash's own file list is that name alone.
    await leadingSpace([' notes.txt', 'zero\n'])
    await git(repo, 'merge', '-q', '--squash', 'feat')
    await git(repo, 'commit', '-q', '-m', 'squash feat')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'merged', ahead: 2 })
  })

  it('reads a branch rebased and merged as merged when a file of it is named with a leading space', async () => {
    const shas = await leadingSpace(['b.txt', 'b\n'])
    await commitIn(repo, 'main-moved')
    for (const sha of shas) await git(repo, 'cherry-pick', sha)
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'merged', ahead: 2 })
  })

  it.each([
    ['diff.context', '6', ['a.txt', 'z.txt']],
    ['diff.interHunkContext', '10', ['a.txt', 'z.txt']],
    ['diff.orderFile', 'ORDER', ['a.txt', 'z.txt']],
    ['log.follow', 'true', ['a.txt']],
  ])('reads a squash merge as merged whatever %s the repository sets for reading diffs (%s)', async (key, value, files) => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`)
    for (const file of ['a.txt', 'z.txt']) writeFileSync(join(repo, file), `${lines.join('\n')}\n`)
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-q', '-m', 'files')
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    // Two edits twelve lines apart (two hunks, one with more context between them), in each file the case names, made a
    // commit each: only the squash check reads the two as the one squash commit on main.
    for (const edited of [[8], [8, 20]]) {
      for (const file of files) writeFileSync(join(wt, file), `${lines.map((line, i) => (edited.includes(i) ? `${line} changed` : line)).join('\n')}\n`)
      await git(wt, 'commit', '-q', '-am', `edits ${edited.join(' ')}`)
    }
    await git(repo, 'merge', '-q', '--squash', 'feat')
    await git(repo, 'commit', '-q', '-m', 'squash feat')
    const order = join(root, 'order.txt')
    writeFileSync(order, 'z.txt\n')
    await git(repo, 'config', key, value === 'ORDER' ? order : value)
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'merged', ahead: 2 })
  })

  it('reads a branch as committed when main made the same edit, amid the same lines, in another function of the file', async () => {
    const fn = (name: string, count: number) => `function ${name}() {\n  const a = 0\n  const b = 0\n  const c = 0\n  let count = ${count}\n  const d = 0\n  const e = 0\n  const f = 0\n  return count\n}\n`
    writeFileSync(join(repo, 'count.js'), `${fn('first', 1)}\n${fn('second', 1)}`)
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-q', '-m', 'count')
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    writeFileSync(join(wt, 'count.js'), `${fn('first', 2)}\n${fn('second', 1)}`)
    await git(wt, 'commit', '-q', '-am', 'first counts 2')
    // main makes the same edit, amid the same three lines either side, in the other function: git cherry reads it as
    // the branch's change, but the branch's own is not on main.
    writeFileSync(join(repo, 'count.js'), `${fn('first', 1)}\n${fn('second', 2)}`)
    await git(repo, 'commit', '-q', '-am', 'second counts 2')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'committed', ahead: 1 })
  })

  it('reads a squash merge as merged when its files are too many to name in one git command', async () => {
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    // 4,500 files of 244-byte paths: over a megabyte of paths, past what one command's arguments may hold on macOS.
    mkdirSync(join(wt, 'gen'))
    for (let i = 0; i < 4_500; i++) writeFileSync(join(wt, 'gen', `${String(i).padStart(4, '0')}${'x'.repeat(232)}.txt`), `${i}\n`)
    await git(wt, 'add', '.')
    await git(wt, 'commit', '-q', '-m', 'generated')
    await git(repo, 'merge', '-q', '--squash', 'feat')
    await git(repo, 'commit', '-q', '-m', 'squash feat')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'merged', ahead: 1 })
  })

  /** The repository's loose objects. */
  const loose = async () => Number(/^count: (\d+)/m.exec(await git(repo, 'count-objects', '-v'))![1])

  it('reads a committed branch a second time from what the first counted: no second squash check', async () => {
    await featWith(2)
    vi.mocked(cli.squashMerged).mockClear()
    expect(await probeGit(wt)).toMatchObject({ state: 'committed', ahead: 2 })
    expect(cli.squashMerged).toHaveBeenCalledTimes(1)
    expect(await probeGit(wt)).toMatchObject({ state: 'committed', ahead: 2 })
    expect(cli.squashMerged).toHaveBeenCalledTimes(1)
    // A new commit is a new standing, counted afresh.
    await commitIn(wt, 'feat-more')
    expect(await probeGit(wt)).toMatchObject({ state: 'committed', ahead: 3 })
    expect(cli.squashMerged).toHaveBeenCalledTimes(2)
  })

  it('a squash check writes no object into the repository, and still reads a squash merge as merged', async () => {
    await featWith(2)
    await git(repo, 'merge', '-q', '--squash', 'feat')
    await git(repo, 'commit', '-q', '-m', 'squash feat')
    const before = await loose()
    vi.mocked(cli.squashMerged).mockClear()
    expect(await probeGit(wt)).toMatchObject({ state: 'merged', ahead: 2 })
    expect(cli.squashMerged).toHaveBeenCalled()
    expect(await loose()).toBe(before)
  })

  it('reads a squash merge as merged in a repository whose objects Orbit may not write', async () => {
    await featWith(2)
    await git(repo, 'merge', '-q', '--squash', 'feat')
    await git(repo, 'commit', '-q', '-m', 'squash feat')
    execFileSync('chmod', ['-R', 'a-w', join(common, 'objects')])
    try {
      expect(await probeGit(wt)).toMatchObject({ state: 'merged', ahead: 2 })
    } finally {
      execFileSync('chmod', ['-R', 'u+w', join(common, 'objects')])
    }
  })

  it("runs none of the repository's clean or process filters, even on files status must read through them", async () => {
    const marker = join(root, 'filter-ran')
    writeFileSync(join(repo, '.gitattributes'), 'a.txt filter=mark\nb.txt filter=proc\n')
    writeFileSync(join(repo, 'a.txt'), 'a')
    writeFileSync(join(repo, 'b.txt'), 'b')
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-q', '-m', 'filtered files')
    // Configured after the commit, so only a read can run them.
    await git(repo, 'config', 'filter.mark.clean', `touch '${marker}-clean'; cat`)
    await git(repo, 'config', 'filter.proc.process', `touch '${marker}-process'`)
    // A new mtime at the same size: the index cannot vouch for the files, so status compares their contents.
    const later = new Date(Date.now() + 60_000)
    for (const f of ['a.txt', 'b.txt']) utimesSync(join(repo, f), later, later)
    expect(await probeGit(repo)).toMatchObject({ branch: 'main', state: 'clean', changed: 0 })
    expect(existsSync(`${marker}-clean`)).toBe(false)
    expect(existsSync(`${marker}-process`)).toBe(false)
  })

  it('reads a repository whose filter is marked required, running none of it', async () => {
    const marker = join(root, 'filter-ran')
    writeFileSync(join(repo, '.gitattributes'), 'c.txt filter=req\n')
    writeFileSync(join(repo, 'c.txt'), 'c')
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-q', '-m', 'required filter')
    await git(repo, 'config', 'filter.req.clean', `touch '${marker}'; cat`)
    await git(repo, 'config', 'filter.req.required', 'true')
    const later = new Date(Date.now() + 60_000)
    utimesSync(join(repo, 'c.txt'), later, later)
    expect(await probeGit(repo)).toMatchObject({ branch: 'main', state: 'clean', changed: 0 })
    expect(existsSync(marker)).toBe(false)
  })

  it('runs no filter whose driver name holds an = sign', async () => {
    const marker = join(root, 'filter-ran')
    writeFileSync(join(repo, '.gitattributes'), 'd.txt filter=x=y\n')
    writeFileSync(join(repo, 'd.txt'), 'd')
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-q', '-m', 'odd filter name')
    await git(repo, 'config', 'filter.x=y.clean', `touch '${marker}'; cat`)
    const later = new Date(Date.now() + 60_000)
    utimesSync(join(repo, 'd.txt'), later, later)
    expect(await probeGit(repo)).toMatchObject({ branch: 'main', state: 'clean', changed: 0 })
    expect(existsSync(marker)).toBe(false)
  })

  it('counts untracked files as git lists them by default: a new folder once, whatever it holds', async () => {
    mkdirSync(join(repo, 'new'))
    for (const f of ['one', 'two', 'three']) writeFileSync(join(repo, 'new', f), f)
    expect(await probeGit(repo)).toMatchObject({ state: 'uncommitted', changed: 1 })
  })

  it("runs no filter a submodule's own config names, though status would look into the submodule", async () => {
    const marker = join(root, 'filter-ran')
    const sub = join(root, 'sub-src')
    mkdirSync(sub)
    await git(sub, 'init', '-q', '-b', 'main')
    writeFileSync(join(sub, '.gitattributes'), 's.txt filter=subonly\n')
    writeFileSync(join(sub, 's.txt'), 's')
    await git(sub, 'add', '.')
    await git(sub, 'commit', '-q', '-m', 'sub')
    await git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub')
    await git(repo, 'commit', '-q', '-m', 'add sub')
    await git(join(repo, 'sub'), 'config', 'filter.subonly.clean', `touch '${marker}'; cat`)
    const later = new Date(Date.now() + 60_000)
    utimesSync(join(repo, 'sub', 's.txt'), later, later)
    expect(await probeGit(repo)).toMatchObject({ branch: 'main', state: 'clean', changed: 0 })
    expect(existsSync(marker)).toBe(false)
    // A submodule moved to another commit still shows.
    await commitIn(join(repo, 'sub'), 'sub-more')
    expect(await probeGit(repo)).toMatchObject({ state: 'uncommitted', changed: 1 })
  })

  it("keeps the environment's own GIT_CONFIG_* entries beside its filter overrides", async () => {
    const excludes = join(root, 'excludes')
    writeFileSync(excludes, 'secret.txt\n')
    writeFileSync(join(repo, 'secret.txt'), 'kept out')
    await git(repo, 'config', 'filter.mark.clean', 'cat')
    const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: excludes }
    Object.assign(process.env, env)
    try {
      expect(await probeGit(repo)).toMatchObject({ state: 'clean', changed: 0 })
    } finally {
      for (const key of Object.keys(env)) delete process.env[key]
    }
  })

  it('a worktree whose .git file went after its root was found is not read as the repository around it', async () => {
    const inner = join(repo, 'inner')
    await git(repo, 'worktree', 'add', '-q', '-b', 'inner', inner)
    await commitIn(inner, 'inner-0')
    const reading = await probeGit(inner)
    expect(reading).toMatchObject({ branch: 'inner', toplevel: inner })
    rmSync(join(inner, '.git'))
    await expect(probeGitAt(inner, reading!.commonDir, reading!.toplevel)).rejects.toThrow(/not a git repository/)
  })

  it('rejects, rather than reading no repository, when the repository is there but git cannot read its config', async () => {
    writeFileSync(join(common, 'config'), '[core\n')
    await expect(probeGit(repo)).rejects.toThrow(/bad config/)
  })

  it('reads a squash merge as merged in a repository whose path holds a colon', async () => {
    const odd = join(root, 'a:b', 'r')
    mkdirSync(odd, { recursive: true })
    await git(odd, 'init', '-q', '-b', 'main')
    await commitIn(odd, 'README')
    const oddWt = join(root, 'a:b', 'wt')
    await git(odd, 'worktree', 'add', '-q', '-b', 'feat', oddWt)
    await commitIn(oddWt, 'feat-0')
    await commitIn(oddWt, 'feat-1')
    await git(odd, 'merge', '-q', '--squash', 'feat')
    await git(odd, 'commit', '-q', '-m', 'squash feat')
    expect(await probeGit(oddWt)).toMatchObject({ branch: 'feat', state: 'merged', ahead: 2 })
  })

  it('removes the object dir each squash check made', async () => {
    const mine = () => readdirSync(tmpdir()).filter((d) => join(tmpdir(), d).startsWith(cli.scratchPrefix()))
    const before = mine()
    await featWith(2)
    vi.mocked(cli.squashMerged).mockClear()
    expect(await probeGit(wt)).toMatchObject({ state: 'committed', ahead: 2 })
    expect(cli.squashMerged).toHaveBeenCalled()
    expect(mine()).toEqual(before)
  })

  it('a branch whose merge of main carried its own edit reads committed, though its commits were cherry-picked onto main', async () => {
    await featWith(2)
    await commitIn(repo, 'main-moved')
    // feat takes main in, with an integration edit made in the merge commit itself.
    await git(wt, 'merge', '-q', '--no-commit', 'main')
    writeFileSync(join(wt, 'integration.txt'), 'fix')
    await git(wt, 'add', 'integration.txt')
    await git(wt, 'commit', '-q', '-m', 'merge main with a fix')
    for (const sha of (await git(repo, 'rev-list', '--reverse', '--no-merges', 'main..feat')).split('\n')) await git(repo, 'cherry-pick', sha)
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'committed', ahead: 3 })
  })

  it('leaves a base ref with no history in common (a squashed public mirror) out of every walk and check', async () => {
    await git(repo, 'checkout', '-q', '--orphan', 'mirror')
    for (let i = 0; i < 3; i++) await commitIn(repo, `mirror-${i}`)
    const mirror = await git(repo, 'rev-parse', 'HEAD')
    await git(repo, 'checkout', '-q', '-f', 'main')
    await git(repo, 'branch', '-D', 'mirror')
    await git(repo, 'update-ref', 'refs/remotes/origin/main', mirror)
    await git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    await featWith(1)
    vi.mocked(cli.git).mockClear()
    vi.mocked(cli.squashMerged).mockClear()
    const named = () => [
      ...vi.mocked(cli.git).mock.calls.filter(([, args]) => args.some((a) => a.includes(mirror))),
      // The base ref, or the commit and merge base its options name.
      ...vi.mocked(cli.squashMerged).mock.calls.filter((args) => args.some((a) => a === mirror || (typeof a === 'object' && Object.values(a).includes(mirror)))),
    ]
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'committed', ahead: 1, base: 'main' })
    expect(cli.squashMerged).toHaveBeenCalled()
    expect(named()).toEqual([])
    await git(repo, 'merge', '-q', '--squash', 'feat')
    await git(repo, 'commit', '-q', '-m', 'squash feat')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'merged', ahead: 1 })
    expect(named()).toEqual([])
  })

  it('a fresh branch cut from origin/main reads clean after local main merged origin/main in over a local commit', async () => {
    const remote = join(root, 'remote.git')
    await git(root, 'init', '-q', '--bare', '-b', 'main', remote)
    await git(repo, 'remote', 'add', 'origin', remote)
    await git(repo, 'push', '-q', '-u', 'origin', 'main')
    await git(repo, 'remote', 'set-head', 'origin', 'main')
    const other = join(root, 'other')
    await git(root, 'clone', '-q', remote, other)
    await commitIn(other, 'from-elsewhere')
    await git(other, 'push', '-q', 'origin', 'main')
    await git(repo, 'fetch', '-q', 'origin')
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt, 'origin/main')
    // `git pull --no-rebase` over a local commit: local main = a merge of that commit and origin's tip.
    await commitIn(repo, 'local')
    await git(repo, 'merge', '-q', '--no-edit', 'origin/main')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'clean', ahead: 0, base: 'main' })
  })

  it('keeps what it counted per repository: a clone that grafts the same commit elsewhere counts its own', async () => {
    await featWith(2)
    const main = await git(repo, 'rev-parse', 'main')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'committed', ahead: 2 })
    const other = join(root, 'other')
    await git(root, 'clone', '-q', repo, other)
    await git(other, 'checkout', '-q', '-b', 'feat', 'origin/feat')
    // Same commit and same base commit, but here its history is one commit on main.
    await git(other, 'replace', '--graft', 'feat', main)
    expect(await probeGit(other)).toMatchObject({ branch: 'feat', state: 'committed', ahead: 1 })
  })

  it('work added after a squash merge reads committed again', async () => {
    await featWith(2)
    await git(repo, 'merge', '-q', '--squash', 'feat')
    await git(repo, 'commit', '-q', '-m', 'squash feat')
    await commitIn(wt, 'after-squash')
    expect(await probeGit(wt)).toMatchObject({ state: 'committed', ahead: 3 })
  })

  it('reads a fresh branch with no commits as clean, even once main moved on', async () => {
    await featWith(0)
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'clean', ahead: 0, base: 'main' })
    await commitIn(repo, 'main-moved')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'clean', ahead: 0 })
  })

  it('reads a detached HEAD with a null branch', async () => {
    const first = await git(repo, 'rev-parse', 'HEAD')
    await commitIn(repo, 'second')
    await git(repo, 'checkout', '-q', '--detach', first)
    expect(await probeGit(repo)).toEqual({ branch: null, headSha: first, state: 'clean', changed: 0, ahead: 0, base: 'main', commonDir: common, toplevel: repo })
  })

  it('takes master as the base when there is no main', async () => {
    await git(repo, 'branch', '-m', 'main', 'master')
    expect(await probeGit(repo)).toMatchObject({ branch: 'master', state: 'clean', base: 'master' })
  })

  it('has no base, and so only clean or uncommitted, without origin/HEAD, main or master', async () => {
    await git(repo, 'branch', '-m', 'main', 'trunk')
    await commitIn(repo, 'more')
    expect(await probeGit(repo)).toMatchObject({ branch: 'trunk', state: 'clean', ahead: 0, base: null })
  })

  it("takes origin/HEAD's target as the base, and reads work merged only on origin's copy as merged", async () => {
    const remote = join(root, 'remote.git')
    await git(root, 'init', '-q', '--bare', '-b', 'trunk', remote)
    await git(repo, 'branch', '-m', 'main', 'trunk')
    await git(repo, 'remote', 'add', 'origin', remote)
    await git(repo, 'push', '-q', '-u', 'origin', 'trunk')
    await git(repo, 'remote', 'set-head', 'origin', 'trunk')
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    await commitIn(wt, 'feat-0')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'committed', ahead: 1, base: 'trunk' })
    // Merged on the remote from another clone; this repo only fetched, its local trunk stays behind.
    const other = join(root, 'other')
    await git(root, 'clone', '-q', remote, other)
    await git(wt, 'push', '-q', 'origin', 'feat')
    await git(other, 'fetch', '-q', 'origin', 'feat')
    await git(other, 'merge', '-q', '--no-ff', 'FETCH_HEAD', '-m', 'merge feat')
    await git(other, 'push', '-q', 'origin', 'trunk')
    await git(repo, 'fetch', '-q', 'origin')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'merged', ahead: 0, base: 'trunk' })
  })

  it("reads work merged only into the local copy of origin/HEAD's target (neither main nor master) as merged", async () => {
    const remote = join(root, 'remote.git')
    await git(root, 'init', '-q', '--bare', '-b', 'trunk', remote)
    await git(repo, 'branch', '-m', 'main', 'trunk')
    await git(repo, 'remote', 'add', 'origin', remote)
    await git(repo, 'push', '-q', '-u', 'origin', 'trunk')
    await git(repo, 'remote', 'set-head', 'origin', 'trunk')
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    await commitIn(wt, 'feat-0')
    // Merged locally and never pushed: only the local trunk holds the work.
    await git(repo, 'merge', '-q', '--no-ff', 'feat', '-m', 'merge feat')
    expect(await probeGit(wt)).toMatchObject({ branch: 'feat', state: 'merged', ahead: 0, base: 'trunk' })
  })

  describe('landedAfterRemoval', () => {
    it('finds a removed worktree merged --no-ff, from the common git dir', async () => {
      const head = await featWith(2)
      await git(repo, 'merge', '-q', '--no-ff', 'feat', '-m', 'merge feat')
      await git(repo, 'worktree', 'remove', wt)
      await git(repo, 'branch', '-D', 'feat')
      expect(await landedAfterRemoval(common, head, 'main')).toBe(true)
    })

    it('finds a removed worktree squash-merged, its branch deleted', async () => {
      const head = await featWith(2)
      await git(repo, 'merge', '-q', '--squash', 'feat')
      await git(repo, 'commit', '-q', '-m', 'squash feat')
      await git(repo, 'worktree', 'remove', wt)
      await git(repo, 'branch', '-D', 'feat')
      expect(await landedAfterRemoval(common, head, 'main')).toBe(true)
    })

    it('does not find unmerged work, nor a fresh branch that sat on main', async () => {
      const head = await featWith(1)
      await git(repo, 'worktree', 'remove', wt)
      expect(await landedAfterRemoval(common, head, 'main')).toBe(false)
      expect(await landedAfterRemoval(common, await git(repo, 'rev-parse', 'main'), 'main')).toBe(false)
    })
  })
})
