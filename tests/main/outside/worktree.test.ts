import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { worktreeOf } from '../../../src/main/outside/worktree'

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

  it.each([
    ['/Users/placeholder/code/app/.claude/worktrees/fix-login', 'fix-login', '/Users/placeholder/code/app/.claude/worktrees/fix-login'],
    ['/Users/placeholder/code/app/.claude/worktrees/fix-login/src/ui', 'fix-login', '/Users/placeholder/code/app/.claude/worktrees/fix-login'],
    ['/Users/placeholder/codex-home/worktrees/46f4/app/packages', '46f4', '/Users/placeholder/codex-home/worktrees/46f4/app'],
  ])("names Claude Code's and the Codex app's worktrees by their path alone, gone or not: %s", (folder, name, path) => {
    expect(worktreeOf(folder)).toEqual({ name, path })
  })

  it('a worktrees folder itself, and a Codex layout outside Codex home, is no worktree', () => {
    expect(worktreeOf('/Users/placeholder/code/app/.claude/worktrees')).toBeNull()
    expect(worktreeOf('/Users/placeholder/codex-home/worktrees/46f4')).toBeNull()
    expect(worktreeOf('/Users/placeholder/elsewhere/worktrees/46f4/app')).toBeNull()
  })

  it('finds any other linked worktree by the .git pointer above the folder, named by its root folder', () => {
    expect(worktreeOf(join(root, 'repo-feature'))).toEqual({ name: 'repo-feature', path: join(root, 'repo-feature') })
    expect(worktreeOf(join(root, 'repo-feature/src/deep'))).toEqual({ name: 'repo-feature', path: join(root, 'repo-feature') })
  })

  it('a main checkout, a submodule, a folder in no repo and a missing folder are no worktree', () => {
    expect(worktreeOf(join(root, 'repo/src'))).toBeNull()
    expect(worktreeOf(join(root, 'repo/vendor/lib'))).toBeNull()
    expect(worktreeOf(join(root, 'plain'))).toBeNull()
    expect(worktreeOf(join(root, 'gone/away'))).toBeNull()
  })
})
