// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { inWorktreeTurn } from '../../../src/main/git/worktreeTurn'
import { allocateWorkspace, lineCount, sourceHead, type Workspace, workspaceChanges, workspacesDir } from '../../../src/main/shifts/workspace'
import { useTempOrbitHome, waitUntil } from '../../processes'
import { git, tempRepo } from '../git/repo'

// sourceHead and allocateWorkspace on a real repository: where an item's folder lands in the worktree made for it, and
// what of the source it runs. workspaceChanges on one: what an item's session changed, as the brief counts it.

useTempOrbitHome()

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('sourceHead', () => {
  it('reads the root and HEAD from a subfolder in one call, and is null in a repository with no commit or outside one', async () => {
    const { root, repo } = await tempRepo('orbit-shift-head-')
    roots.push(root)
    mkdirSync(join(repo, 'sub'))
    expect(await sourceHead(join(repo, 'sub'))).toEqual({ root: repo, head: await git(repo, 'rev-parse', 'HEAD') })
    // rev-parse prints the root of an empty repository before it fails on HEAD: that is still no workspace to make.
    const empty = join(root, 'empty')
    mkdirSync(empty)
    await git(empty, 'init', '-q')
    expect(await sourceHead(empty)).toBeNull()
    expect(await sourceHead(root)).toBeNull()
  })

  it('rejects with git’s reason for a repository git cannot read, so its item never works in the checkout itself', async () => {
    const { root, repo } = await tempRepo('orbit-shift-head-bad-')
    roots.push(root)
    writeFileSync(join(repo, '.git', 'config'), '[core\n')
    await expect(sourceHead(repo)).rejects.toThrow(/git rev-parse failed: .*bad config/)
  })

  it('rejects for a HEAD naming a commit git cannot read, which git words as it does a branch with no commit', async () => {
    const { root, repo } = await tempRepo('orbit-shift-head-gone-')
    roots.push(root)
    writeFileSync(join(repo, 'more.txt'), 'more\n')
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-q', '-m', 'more')
    const head = await git(repo, 'rev-parse', 'HEAD')
    rmSync(join(repo, '.git', 'objects', head.slice(0, 2), head.slice(2)))
    await expect(sourceHead(repo)).rejects.toThrow(/Needed a single revision/)
  })

  it('rejects for a branch ref git cannot read, which git words as it does a branch with no commit', async () => {
    const { root, repo } = await tempRepo('orbit-shift-ref-broken-')
    roots.push(root)
    const branch = await git(repo, 'symbolic-ref', 'HEAD')
    await git(repo, 'pack-refs', '--all', '--prune')
    writeFileSync(join(repo, '.git', branch), 'garbage\n')
    await expect(sourceHead(repo)).rejects.toThrow(/Needed a single revision/)
  })
})

describe('allocateWorkspace', () => {
  /** A repository with a package folder committed, its root as git names it (resolved), and the commit. */
  const packageRepo = async () => {
    const { root, repo } = await tempRepo('orbit-shift-alloc-')
    roots.push(root)
    mkdirSync(join(repo, 'pkg'))
    writeFileSync(join(repo, 'pkg', 'value.txt'), 'v\n')
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-q', '-m', 'package')
    return { root, repo, base: await git(repo, 'rev-parse', 'HEAD') }
  }

  it("places the item's folder at the package's place in the worktree, however its path was written", async () => {
    const { root, repo, base } = await packageRepo()
    // git names the root by its real path; the item names the folder as the user picked it.
    symlinkSync(repo, join(root, 'linked'))
    const written = [join(root, 'linked', 'pkg')]
    // The temp folder as macOS spells it unresolved (/var for /private/var): a relative path between the two spellings
    // climbs to / and back down, out of the worktree and onto the user's own checkout.
    if (repo.startsWith('/private/')) written.push(join(repo.slice('/private'.length), 'pkg'))
    // Another case of the same folder, on a volume that does not tell cases apart (Chad's is one).
    if (existsSync(join(root, 'REPO', 'PKG'))) written.push(join(root, 'REPO', 'PKG'))
    expect(written.length).toBeGreaterThan(1)
    const made: Workspace[] = []
    for (const folder of written) made.push(await allocateWorkspace(folder, { root: repo }, randomUUID(), base))
    // Where each folder landed, from its own worktree's root ('../..' and on for one outside it).
    expect(made.map((ws) => relative(ws.root, ws.folder))).toEqual(written.map(() => 'pkg'))
    for (const ws of made) expect(existsSync(join(ws.folder, 'value.txt'))).toBe(true)
  })

  it('removes a branch a cut-off start left with no worktree, and makes it again', async () => {
    const { repo, base } = await packageRepo()
    const itemId = randomUUID()
    const branch = `orbit/shift-${itemId}`
    // A quit came between removing the worktree and removing its branch.
    await git(repo, 'branch', branch, base)
    expect((await allocateWorkspace(join(repo, 'pkg'), { root: repo }, itemId, base)).branch).toBe(branch)
    expect(await git(repo, 'worktree', 'list', '--porcelain')).toContain(`branch refs/heads/${branch}`)
  })

  it('makes again what a quit left at the item’s own path before its session took it, its edits gone', async () => {
    const { repo, base } = await packageRepo()
    const itemId = randomUUID()
    const first = await allocateWorkspace(join(repo, 'pkg'), { root: repo }, itemId, base)
    writeFileSync(join(first.folder, 'value.txt'), 'left over\n')
    const again = await allocateWorkspace(join(repo, 'pkg'), { root: repo }, itemId, base)
    expect(again).toEqual(first)
    expect(readFileSync(join(again.folder, 'value.txt'), 'utf8')).toBe('v\n')
    const listed = (await git(repo, 'worktree', 'list', '--porcelain')).split('\n').filter((l) => l.startsWith('worktree ') && l.includes(itemId))
    expect(listed).toHaveLength(1)
  })

  it('makes again an item’s worktree a crash left locked in its checkout', async () => {
    const { repo, base } = await packageRepo()
    const itemId = randomUUID()
    const first = await allocateWorkspace(join(repo, 'pkg'), { root: repo }, itemId, base)
    // git locks a worktree while it checks it out.
    await git(repo, 'worktree', 'lock', '--reason', 'initializing', first.root)
    expect(await allocateWorkspace(join(repo, 'pkg'), { root: repo }, itemId, base)).toEqual(first)
    expect(await git(repo, 'worktree', 'list', '--porcelain')).not.toContain('locked')
  })

  it('makes again an item’s worktree whose folder was deleted while git still lists it', async () => {
    const { repo, base } = await packageRepo()
    const itemId = randomUUID()
    const first = await allocateWorkspace(join(repo, 'pkg'), { root: repo }, itemId, base)
    rmSync(first.root, { recursive: true, force: true })
    expect(await allocateWorkspace(join(repo, 'pkg'), { root: repo }, itemId, base)).toEqual(first)
    expect(readFileSync(join(first.folder, 'value.txt'), 'utf8')).toBe('v\n')
  })

  it('removes the branch it made when the checkout after it fails, so the next start can make it', async () => {
    const { repo, base } = await packageRepo()
    const itemId = randomUUID()
    const branch = `orbit/shift-${itemId}`
    // A filter the checkout must run, which fails.
    writeFileSync(join(repo, '.gitattributes'), 'pkg/value.txt filter=boom\n')
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-q', '-m', 'attributes')
    const head = await git(repo, 'rev-parse', 'HEAD')
    await git(repo, 'config', 'filter.boom.smudge', 'false')
    await git(repo, 'config', 'filter.boom.required', 'true')
    await expect(allocateWorkspace(join(repo, 'pkg'), { root: repo }, itemId, head)).rejects.toThrow(/git worktree failed/)
    expect(await git(repo, 'branch', '--list', branch)).toBe('')
    expect(await git(repo, 'worktree', 'list', '--porcelain')).not.toContain(itemId)
    await git(repo, 'config', '--unset', 'filter.boom.required')
    await git(repo, 'config', 'filter.boom.smudge', 'cat')
    expect((await allocateWorkspace(join(repo, 'pkg'), { root: repo }, itemId, base)).branch).toBe(branch)
  })

  it('refuses a folder outside the repository it names, making no worktree or branch', async () => {
    const { root, repo, base } = await packageRepo()
    const itemId = randomUUID()
    await expect(allocateWorkspace(root, { root: repo }, itemId, base)).rejects.toThrow(`The folder ${root} is not inside its repository ${repo}`)
    expect(await git(repo, 'worktree', 'list', '--porcelain')).not.toContain(itemId)
    expect(await git(repo, 'branch', '--list', `orbit/shift-${itemId}`)).toBe('')
    expect(existsSync(workspacesDir()) ? readdirSync(workspacesDir()) : []).not.toContain(itemId)
  })

  it("never runs the source repository's post-checkout hook: it would hold the item's start with nobody there", async () => {
    const { root, repo, base } = await packageRepo()
    const marker = join(root, 'hook-ran')
    const hook = join(repo, '.git', 'hooks', 'post-checkout')
    mkdirSync(join(repo, '.git', 'hooks'), { recursive: true })
    writeFileSync(hook, `#!/bin/sh\necho ran >> '${marker}'\n`)
    chmodSync(hook, 0o755)
    // The hook is live: git runs it on a checkout of its own.
    await git(repo, 'worktree', 'add', '-q', '--detach', join(root, 'probe'), base)
    expect(existsSync(marker)).toBe(true)
    rmSync(marker)
    const ws = await allocateWorkspace(join(repo, 'pkg'), { root: repo }, randomUUID(), base)
    expect(existsSync(join(ws.folder, 'value.txt'))).toBe(true)
    expect(existsSync(marker)).toBe(false)
  })

  it('refuses a folder the commit does not hold, removing the worktree and branch it made', async () => {
    const { repo, base } = await packageRepo()
    mkdirSync(join(repo, 'untracked'))
    const itemId = randomUUID()
    await expect(allocateWorkspace(join(repo, 'untracked'), { root: repo }, itemId, base)).rejects.toThrow(
      "The worktree has no untracked: it is not in the repository's last commit, so commit it first",
    )
    expect(await git(repo, 'worktree', 'list', '--porcelain')).not.toContain(itemId)
    expect(await git(repo, 'branch', '--list', `orbit/shift-${itemId}`)).toBe('')
    expect(existsSync(join(workspacesDir(), itemId))).toBe(false)
  })

  it("waits for Orbit's change to the repository's worktrees under way, whose half-made entry a git started now dies on", async () => {
    const { root, repo, base } = await packageRepo()
    symlinkSync(repo, join(root, 'linked'))
    const prior = process.env['ORBIT_HOME']
    // A data root of its own, with no folder for worktrees yet: making it is the start's last step before its turn.
    process.env['ORBIT_HOME'] = join(root, 'home')
    try {
      const half = join(repo, '.git', 'worktrees', 'half-made')
      let making!: Promise<Workspace>
      // The change under way holds the repository's turn, named by another spelling of its path.
      await inWorktreeTurn(join(root, 'linked', '.git'), async () => {
        // Its entry as git leaves it between writing the gitdir and the commondir.
        mkdirSync(half, { recursive: true })
        writeFileSync(join(half, 'gitdir'), `${join(root, 'half-made', '.git')}\n`)
        writeFileSync(join(half, 'commondir'), '')
        making = allocateWorkspace(join(repo, 'pkg'), { root: repo }, randomUUID(), base)
        await waitUntil(() => expect(existsSync(workspacesDir())).toBe(true), making)
        await expect(git(repo, 'worktree', 'list')).rejects.toThrow(/failed to read .*half-made\/commondir/)
        rmSync(half, { recursive: true })
      })
      const ws = await making
      expect(readFileSync(join(ws.folder, 'value.txt'), 'utf8')).toBe('v\n')
    } finally {
      if (prior === undefined) delete process.env['ORBIT_HOME']
      else process.env['ORBIT_HOME'] = prior
    }
  })
})

describe('workspaceChanges', () => {
  it('counts committed and uncommitted changes against the base, untracked text files as added lines, and binaries as files', async () => {
    const { root, repo } = await tempRepo('orbit-shift-changes-')
    roots.push(root)
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n')
    writeFileSync(join(repo, '.gitignore'), 'ignored/\n')
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-q', '-m', 'base')
    const base = await git(repo, 'rev-parse', 'HEAD')
    const ws = await allocateWorkspace(repo, { root: repo }, randomUUID(), base)
    expect(await workspaceChanges(ws.root, base)).toEqual({ files: 0, added: 0, removed: 0 })
    // Committed on the item's branch: one line changed and one added.
    writeFileSync(join(ws.root, 'a.txt'), 'one\nTWO\nthree\nfour\n')
    await git(ws.root, 'commit', '-q', '-am', 'edit')
    // Not committed: a line added to .gitignore, a binary file, an untracked file of two lines (the last one unended), and
    // a file in an ignored folder, which is not counted. A change in the source checkout is not the worktree's.
    writeFileSync(join(repo, 'unrelated.txt'), 'the source checkout is not the worktree\n')
    writeFileSync(join(ws.root, '.gitignore'), 'ignored/\n# kept\n')
    writeFileSync(join(ws.root, 'image.bin'), Buffer.from([0, 1, 2, 3]))
    mkdirSync(join(ws.root, 'notes'))
    writeFileSync(join(ws.root, 'notes', 'todo.md'), 'first\nsecond')
    mkdirSync(join(ws.root, 'ignored'))
    writeFileSync(join(ws.root, 'ignored', 'cache.txt'), 'x\n')
    // a.txt +2 -1, .gitignore +1, image.bin (no lines), notes/todo.md +2.
    expect(await workspaceChanges(ws.root, base)).toEqual({ files: 4, added: 5, removed: 1 })
  })
})

describe('workspaceChanges and what is not a regular file', () => {
  it('counts a link to a file outside the worktree as a file with no lines, and is not held by a FIFO', async () => {
    const { root, repo } = await tempRepo('orbit-shift-special-')
    roots.push(root)
    const base = await git(repo, 'rev-parse', 'HEAD')
    const ws = await allocateWorkspace(repo, { root: repo }, randomUUID(), base)
    // A FIFO no one writes: opening it to read would wait forever. git lists no FIFO, so it is not counted at all.
    execFileSync('mkfifo', [join(ws.root, 'pipe')])
    // A link out of the worktree to a file of many lines: following it would count them.
    const outside = join(root, 'outside.txt')
    writeFileSync(outside, 'secret\n'.repeat(50))
    symlinkSync(outside, join(ws.root, 'link.txt'))
    expect(await workspaceChanges(ws.root, base)).toEqual({ files: 1, added: 0, removed: 0 })
  })

  it('reads neither a FIFO nor a link when one is swapped in for a listed file', async () => {
    const { root } = await tempRepo('orbit-shift-special-')
    roots.push(root)
    const buf = Buffer.alloc(1024)
    execFileSync('mkfifo', [join(root, 'pipe')])
    const outside = join(root, 'outside.txt')
    writeFileSync(outside, 'secret\n'.repeat(50))
    symlinkSync(outside, join(root, 'link.txt'))
    expect(await lineCount(join(root, 'pipe'), buf)).toBe(0)
    expect(await lineCount(join(root, 'link.txt'), buf)).toBe(0)
    // The file itself, opened as itself, is counted.
    expect(await lineCount(outside, buf)).toBe(50)
  })
})
