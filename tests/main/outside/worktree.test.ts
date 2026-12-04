import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setBackgroundAccess } from '../../../src/main/backgroundAccess'
import { worktreeOf } from '../../../src/main/outside/worktree'
import { guardedFolderOf } from '../../../src/shared/folderAccess'

/** The worktree a folder is in, for background work. */
const treeOf = (folder: string) => worktreeOf(folder, 'background').tree

describe('worktreeOf', () => {
  let root: string
  beforeAll(() => {
    process.env['CODEX_HOME'] = '/Users/placeholder/codex-home'
    root = mkdtempSync(join(tmpdir(), 'orbit-worktree-'))
    // A main checkout, a linked worktree beside it, and a submodule inside the checkout.
    mkdirSync(join(root, 'repo/.git/worktrees/feature'), { recursive: true })
    mkdirSync(join(root, 'repo/src'), { recursive: true })
    mkdirSync(join(root, 'repo-feature/src/deep'), { recursive: true })
    writeFileSync(join(root, 'repo-feature/.git'), `gitdir: ${root}/repo/.git/worktrees/feature\n`)
    mkdirSync(join(root, 'repo/vendor/lib'), { recursive: true })
    writeFileSync(join(root, 'repo/vendor/lib/.git'), 'gitdir: ../../.git/modules/vendor/lib\n')
    mkdirSync(join(root, 'plain'))
  })
  afterAll(() => {
    delete process.env['CODEX_HOME']
    rmSync(root, { recursive: true, force: true })
  })

  /**
   * A stand-in home (under `name`) whose ~/Documents holds a checkout with a linked worktree beside it, and a folder in
   * no repository; background work may touch nothing in that ~/Documents until `granted()`.
   */
  function guardedHome(name: string) {
    const home = join(root, name)
    mkdirSync(join(home, 'Documents/app/.git/worktrees/feat'), { recursive: true })
    mkdirSync(join(home, 'Documents/app-feat/src'), { recursive: true })
    writeFileSync(join(home, 'Documents/app-feat/.git'), `gitdir: ${home}/Documents/app/.git/worktrees/feat\n`)
    mkdirSync(join(home, 'Documents/plain'), { recursive: true })
    const asked: string[] = []
    let granted = false
    setBackgroundAccess((path) => {
      asked.push(path)
      return granted || guardedFolderOf(path, home) === null
    })
    return {
      home,
      folder: join(home, 'Documents/app-feat/src'),
      tree: { name: 'app-feat', path: join(home, 'Documents/app-feat') },
      asked,
      grant: () => (granted = true),
    }
  }

  it.each([
    ['/Users/placeholder/code/app/.claude/worktrees/fix-login', 'fix-login', '/Users/placeholder/code/app/.claude/worktrees/fix-login'],
    ['/Users/placeholder/code/app/.claude/worktrees/fix-login/src/ui', 'fix-login', '/Users/placeholder/code/app/.claude/worktrees/fix-login'],
    ['/Users/placeholder/codex-home/worktrees/46f4/app/packages', '46f4', '/Users/placeholder/codex-home/worktrees/46f4/app'],
  ])("names Claude Code's and the Codex app's worktrees by their path alone, gone or not: %s", (folder, name, path) => {
    expect(treeOf(folder)).toEqual({ name, path })
  })

  it('a worktrees folder itself, and a Codex layout outside Codex home, is no worktree', () => {
    expect(treeOf('/Users/placeholder/code/app/.claude/worktrees')).toBeNull()
    expect(treeOf('/Users/placeholder/codex-home/worktrees/46f4')).toBeNull()
    expect(treeOf('/Users/placeholder/elsewhere/worktrees/46f4/app')).toBeNull()
  })

  it('finds any other linked worktree by the .git pointer above the folder, named by its root folder', () => {
    expect(treeOf(join(root, 'repo-feature'))).toEqual({ name: 'repo-feature', path: join(root, 'repo-feature') })
    expect(treeOf(join(root, 'repo-feature/src/deep'))).toEqual({ name: 'repo-feature', path: join(root, 'repo-feature') })
  })

  it('for background work, reads nothing on disk for a guarded folder Orbit holds no grant for, and reads it once granted', () => {
    const { home, folder, tree, asked, grant } = guardedHome('home')
    expect(worktreeOf(folder, 'background')).toEqual({ tree: null, reached: false, unchecked: true })
    expect(worktreeOf(folder, 'background')).toEqual({ tree: null, reached: false, unchecked: true })
    expect(asked).toEqual([folder, folder])
    // A path in a known layout still reads by its path alone.
    expect(treeOf(join(home, 'Documents/app/.claude/worktrees/x'))).toEqual({ name: 'x', path: join(home, 'Documents/app/.claude/worktrees/x') })
    grant()
    expect(worktreeOf(folder, 'background')).toEqual({ tree, reached: true })
  })

  it("for Chad's own action, reads a guarded folder whatever background work may touch, and says when it got in", () => {
    const { home, folder, tree, asked } = guardedHome('home-user')
    expect(worktreeOf(folder, 'user')).toEqual({ tree, reached: true })
    // In no worktree is a read that got in too.
    expect(worktreeOf(join(home, 'Documents/plain'), 'user')).toEqual({ tree: null, reached: true })
    // A path in a known layout reads by its path alone: nothing was got into.
    expect(worktreeOf(join(home, 'Documents/app/.claude/worktrees/x'), 'user')).toEqual({
      tree: { name: 'x', path: join(home, 'Documents/app/.claude/worktrees/x') },
      reached: false,
    })
    expect(asked).toEqual([])
  })

  it('a refused read is in no worktree, not reached, and read again next time', () => {
    const wt = join(root, 'refused-wt')
    mkdirSync(join(wt, 'src'), { recursive: true })
    writeFileSync(join(wt, '.git'), `gitdir: ${root}/repo/.git/worktrees/refused\n`)
    chmodSync(join(wt, '.git'), 0o000)
    try {
      expect(worktreeOf(join(wt, 'src'), 'user')).toEqual({ tree: null, reached: false })
    } finally {
      chmodSync(join(wt, '.git'), 0o644)
    }
    expect(worktreeOf(join(wt, 'src'), 'user')).toEqual({ tree: { name: 'refused-wt', path: wt }, reached: true })
  })

  it('names a Codex app worktree by its path once CODEX_HOME is known, whatever it answered before', () => {
    // The board's lists answer before the terminal's environment is in, when a CODEX_HOME set only in the shell
    // profile is not known yet: a worktree under it is read by `.git` then, and those answers are kept per folder.
    const home = join(root, 'codex-elsewhere')
    const live = join(home, 'worktrees/9a1c/app')
    const gone = join(home, 'worktrees/77b0/app')
    mkdirSync(join(live, 'src'), { recursive: true })
    writeFileSync(join(live, '.git'), `gitdir: ${root}/repo/.git/worktrees/app\n`)
    expect(treeOf(join(live, 'src'))).toEqual({ name: 'app', path: live })
    expect(treeOf(gone)).toBeNull()

    // The environment is in: the path names them, and no kept answer stands in its way.
    const before = process.env['CODEX_HOME']
    process.env['CODEX_HOME'] = home
    try {
      expect(treeOf(join(live, 'src'))).toEqual({ name: '9a1c', path: live })
      expect(treeOf(gone)).toEqual({ name: '77b0', path: gone })
    } finally {
      process.env['CODEX_HOME'] = before
    }
  })

  it('a main checkout, a submodule, a folder in no repo and a missing folder are no worktree', () => {
    expect(treeOf(join(root, 'repo/src'))).toBeNull()
    expect(treeOf(join(root, 'repo/vendor/lib'))).toBeNull()
    expect(treeOf(join(root, 'plain'))).toBeNull()
    expect(treeOf(join(root, 'gone/away'))).toBeNull()
  })
})
