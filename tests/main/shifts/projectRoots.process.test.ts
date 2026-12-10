// @vitest-environment node
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { codexContained, projectRoots, shiftProfileFlags } from '../../../src/main/providers/codex/contained'
import { git, tempRepo } from '../git/repo'

// The paths a fenced folder's project could be read as for Codex's trust, on real git: each is marked untrusted, so a
// repository's own `.codex/config.toml` never loads for a worker or its check, and no shift writes the engineer's trust.

let root: string
let repo: string

beforeEach(async () => {
  ;({ root, repo } = await tempRepo('orbit-shift-trust-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('projectRoots', () => {
  it('a folder in a linked worktree is the folder, the worktree root and the main repository', async () => {
    const worktree = join(root, 'work')
    await git(repo, 'worktree', 'add', '-q', '--detach', worktree)
    mkdirSync(join(worktree, 'pkg'))
    expect(projectRoots(join(worktree, 'pkg'))).toEqual([join(worktree, 'pkg'), worktree, repo])
  })

  it('a worktree root is itself and the main repository', async () => {
    const worktree = join(root, 'work')
    await git(repo, 'worktree', 'add', '-q', '--detach', worktree)
    expect(projectRoots(worktree)).toEqual([worktree, repo])
  })

  it('a folder in a plain repository is the folder and the repository', () => {
    mkdirSync(join(repo, 'pkg'))
    expect(projectRoots(join(repo, 'pkg'))).toEqual([join(repo, 'pkg'), repo])
  })

  it('reads real paths, as Codex keys projects by them', async () => {
    const worktree = join(root, 'work')
    await git(repo, 'worktree', 'add', '-q', '--detach', worktree)
    symlinkSync(worktree, join(root, 'link'))
    expect(projectRoots(join(root, 'link'))).toEqual([worktree, repo])
  })

  it('a folder that is gone is only itself', () => {
    expect(projectRoots(join(root, 'gone'))).toEqual([join(root, 'gone')])
  })

  it('throws on a .git it cannot read, rather than take a parent repository for its project', () => {
    // Inside the repository, a nested checkout whose `.git` file cannot be read: the walk must not go on up to `repo`.
    const nested = join(repo, 'nested')
    mkdirSync(nested)
    writeFileSync(join(nested, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n')
    chmodSync(join(nested, '.git'), 0o000)
    try {
      expect(() => projectRoots(nested)).toThrow(`Could not read the Git repository of ${nested}`)
    } finally {
      chmodSync(join(nested, '.git'), 0o644)
    }
  })
})

describe('the fence marks every project path untrusted', () => {
  it('in the worker thread config and the check runner flags alike', async () => {
    const worktree = join(root, 'work')
    await git(repo, 'worktree', 'add', '-q', '--detach', worktree)
    const untrusted = { [worktree]: { trust_level: 'untrusted' }, [repo]: { trust_level: 'untrusted' } }
    const fence = { scratch: '/private/var/folders/zz/T/orbit-shift-test', denied: [] }
    const thread = codexContained(worktree, { ...fence, report: { command: '/usr/bin/perl', args: [], env: {} } }, [])
    expect(thread.config!['projects']).toEqual(untrusted)
    const flags = shiftProfileFlags(worktree, fence)
    expect(flags.find((f) => f.startsWith('projects='))).toBe(`projects={${JSON.stringify(worktree)}={"trust_level"="untrusted"},${JSON.stringify(repo)}={"trust_level"="untrusted"}}`)
  })
})
