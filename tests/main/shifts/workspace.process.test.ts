// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { allocateWorkspace, sourceHead, sourceState, type Workspace, workspacesDir } from '../../../src/main/shifts/workspace'
import { useTempOrbitHome } from '../../processes'
import { git, tempRepo } from '../git/repo'

// sourceState on a real repository: what a workspace made from HEAD would not carry, as the readiness check lists it.
// allocateWorkspace on one: where the worker's folder lands in the worktree it makes, and what of the source it runs.

useTempOrbitHome()

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('sourceState', () => {
  it('lists an unstaged change (" M" in short status), a staged rename by its new path and an untracked file in a subfolder', async () => {
    const { root, repo } = await tempRepo('orbit-shift-source-')
    roots.push(root)
    // Rename detection on in this repository, whatever the machine's git config says.
    await git(repo, 'config', 'status.renames', 'true')
    writeFileSync(join(repo, 'a.txt'), 'a\n')
    writeFileSync(join(repo, 'b-old.txt'), 'b\n')
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-q', '-m', 'two files')
    const head = await git(repo, 'rev-parse', 'HEAD')
    writeFileSync(join(repo, 'a.txt'), 'changed\n')
    await git(repo, 'mv', 'b-old.txt', 'c-new.txt')
    mkdirSync(join(repo, 'sub', 'deep'), { recursive: true })
    writeFileSync(join(repo, 'sub', 'deep', 'new file.txt'), 'n\n')
    // The unstaged change comes first: its short-status line starts with a space, which a trim of the output would clip.
    expect(execFileSync('git', ['status', '--porcelain=v1'], { cwd: repo, encoding: 'utf8' })).toBe(' M a.txt\nR  b-old.txt -> c-new.txt\n?? sub/\n')
    expect(await sourceState(join(repo, 'sub'))).toEqual({ root: repo, head, uncommitted: ['a.txt', 'c-new.txt', 'sub/deep/new file.txt'] })
  })

  it('lists nothing for a clean checkout, and is null for a folder outside any repository', async () => {
    const { root, repo } = await tempRepo('orbit-shift-source-')
    roots.push(root)
    expect(await sourceState(repo)).toEqual({ root: repo, head: await git(repo, 'rev-parse', 'HEAD'), uncommitted: [] })
    expect(await sourceState(root)).toBeNull()
  })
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

  it("places the worker's folder at the package's place in the worktree, however the sheet wrote the folder's path", async () => {
    const { root, repo, base } = await packageRepo()
    // git names the root by its real path; the sheet names the folder as the engineer picked it.
    symlinkSync(repo, join(root, 'linked'))
    const written = [join(root, 'linked', 'pkg')]
    // The temp folder as macOS spells it unresolved (/var for /private/var): a relative path between the two spellings
    // climbs to / and back down, out of the worktree and onto the engineer's own checkout.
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

  it('refuses a folder outside the repository it names, making no worktree or branch', async () => {
    const { root, repo, base } = await packageRepo()
    const itemId = randomUUID()
    await expect(allocateWorkspace(root, { root: repo }, itemId, base)).rejects.toThrow(`The folder ${root} is not inside its repository ${repo}`)
    expect(await git(repo, 'worktree', 'list', '--porcelain')).not.toContain(itemId)
    expect(await git(repo, 'branch', '--list', `orbit/shift-${itemId.slice(0, 8)}`)).toBe('')
    expect(existsSync(workspacesDir()) ? readdirSync(workspacesDir()) : []).not.toContain(itemId)
  })

  it("never runs the source repository's post-checkout hook: it would run outside the fence, with no time limit", async () => {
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
})
