// @vitest-environment node
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveTaskFolder, usableFolder, worktreeRoot } from '../../../src/main/taskGroups/folders'

describe('usableFolder', () => {
  it('is true for a folder, false for a file or nothing, and rejects when the folder cannot be read', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orbit-usable-folder-'))
    const locked = join(root, 'locked')
    try {
      mkdirSync(join(root, 'dir'))
      writeFileSync(join(root, 'file'), 'not a folder')
      mkdirSync(join(locked, 'inside'), { recursive: true })
      chmodSync(locked, 0o000)
      expect(await usableFolder(join(root, 'dir'))).toBe(true)
      expect(await usableFolder(join(root, 'file'))).toBe(false)
      expect(await usableFolder(join(root, 'missing'))).toBe(false)
      // A path through a file is not there either.
      expect(await usableFolder(join(root, 'file', 'below'))).toBe(false)
      await expect(usableFolder(join(locked, 'inside'))).rejects.toMatchObject({ code: 'EACCES' })
    } finally {
      chmodSync(locked, 0o700)
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('worktreeRoot', () => {
  it('maps a folder inside a worktree, or the worktree itself, to its repo', () => {
    expect(worktreeRoot('/r/.claude/worktrees/x/src')).toBe('/r')
    expect(worktreeRoot('/r/.claude/worktrees/x')).toBe('/r')
    expect(worktreeRoot('/Users/c/github/orbit/.claude/worktrees/task-groups/')).toBe('/Users/c/github/orbit')
  })

  it('is null for a folder in no worktree', () => {
    expect(worktreeRoot('/r/src')).toBeNull()
    expect(worktreeRoot('/r/.claude/worktrees')).toBeNull()
    expect(worktreeRoot('/r/.claude/worktreesx/a')).toBeNull()
  })
})

describe('resolveTaskFolder', () => {
  /** A fake filesystem where exactly these folders exist. */
  const only = (...live: string[]) => async (p: string) => live.includes(p)

  it('uses a live source folder', async () => {
    expect(await resolveTaskFolder('/r/.claude/worktrees/x/src', '/g', only('/r/.claude/worktrees/x/src', '/r', '/g'))).toEqual({
      folder: '/r/.claude/worktrees/x/src',
      from: 'source',
    })
  })

  it("maps a gone worktree source to its repo while the repo exists, ahead of the group's folder", async () => {
    expect(await resolveTaskFolder('/r/.claude/worktrees/x/src', '/g', only('/r', '/g'))).toEqual({ folder: '/r', from: 'worktree-root' })
  })

  it("uses the group's folder for a gone source outside worktrees, and for a gone worktree whose repo is gone too", async () => {
    expect(await resolveTaskFolder('/old/src', '/g', only('/g'))).toEqual({ folder: '/g', from: 'group' })
    expect(await resolveTaskFolder('/r/.claude/worktrees/x', '/g', only('/g'))).toEqual({ folder: '/g', from: 'group' })
  })

  it("uses the group's folder for a task with no source folder", async () => {
    expect(await resolveTaskFolder(null, '/g', only('/g'))).toEqual({ folder: '/g', from: 'group' })
  })

  it('reads gone when the folder it needs no longer exists, and none when it never had one', async () => {
    expect(await resolveTaskFolder('/old/src', null, only())).toEqual({ folder: null, reason: 'gone' })
    expect(await resolveTaskFolder('/old/src', '/g', only())).toEqual({ folder: null, reason: 'gone' })
    expect(await resolveTaskFolder(null, '/g', only())).toEqual({ folder: null, reason: 'gone' })
    expect(await resolveTaskFolder(null, null, only())).toEqual({ folder: null, reason: 'none' })
  })

  it('rejects when a folder cannot be read, rather than reading it as gone', async () => {
    const refused = async (p: string) => {
      if (p === '/r/locked') throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
      return false
    }
    await expect(resolveTaskFolder('/r/locked', '/g', refused)).rejects.toThrow('EPERM')
    await expect(resolveTaskFolder('/r/gone', '/r/locked', refused)).rejects.toThrow('EPERM')
  })
})
