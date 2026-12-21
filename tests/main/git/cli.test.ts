// @vitest-environment node
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { git, gitBinary, gitRecords } from '../../../src/main/git/cli'

describe('git', { timeout: 30_000 }, () => {
  let plain: string
  beforeEach(() => (plain = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-git-cli-')))))
  afterEach(() => rmSync(plain, { recursive: true, force: true }))

  it("names a failure by its subcommand, past git's own options, with git's exit code", async () => {
    await expect(git(plain, ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status'])).rejects.toMatchObject({
      message: expect.stringMatching(/^git status failed: .*not a git repository/),
      code: 128,
    })
    await expect(git(plain, ['rev-parse', '--git-common-dir'])).rejects.toThrow(/^git rev-parse failed: /)
  })

  it("is the git on PATH, found again once PATH changes or that git is gone, and macOS's own when PATH holds none", () => {
    const first = join(plain, 'first')
    mkdirSync(first)
    writeFileSync(join(first, 'git'), '#!/bin/sh\n')
    chmodSync(join(first, 'git'), 0o755)
    try {
      // A relative entry is a folder wherever git starts (a session's), never searched (findOnPath).
      vi.stubEnv('PATH', `.:${first}`)
      expect(gitBinary()).toBe(join(first, 'git'))
      rmSync(join(first, 'git'))
      expect(gitBinary()).toBe('/usr/bin/git')
      vi.stubEnv('PATH', join(plain, 'none'))
      expect(gitBinary()).toBe('/usr/bin/git')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('gives git a PATH of absolute folders only, so what git starts by name is never found in the folder it runs in', async () => {
    try {
      vi.stubEnv('PATH', `.:node_modules/.bin::${process.env['PATH'] ?? ''}`)
      // An alias starting with `!` is a shell command git runs with the PATH it was given (its own exec path first).
      const path = await git(plain, ['-c', 'alias.path=!printf %s "$PATH"', 'path'])
      expect(path.split(':').filter((dir) => !dir.startsWith('/'))).toEqual([])
      expect(path).toContain(process.env['PATH']!.split(':').filter((dir) => dir.startsWith('/')).join(':'))
    } finally {
      vi.unstubAllEnvs()
    }
  })

  describe('gitRecords', () => {
    /** A repository whose index lists `names`. */
    const listed = async (names: string[]) => {
      await git(plain, ['init', '-q'])
      for (const name of names) writeFileSync(join(plain, name), name)
      await git(plain, ['add', '.'])
    }

    it('hands each NUL-separated record as git prints it, a leading or trailing space kept, and ends git once take says so', async () => {
      await listed([' a', 'b ', 'c', 'd'])
      const all: string[] = []
      await gitRecords(plain, ['ls-files', '-z'], {}, (r) => (all.push(r), false))
      expect(all).toEqual([' a', 'b ', 'c', 'd'])
      const some: string[] = []
      await gitRecords(plain, ['ls-files', '-z'], {}, (r) => (some.push(r), r === 'c'))
      expect(some).toEqual([' a', 'b ', 'c'])
    })

    it('passes over the empty record before the first NUL of a --format=%x00 log', async () => {
      await listed(['a'])
      await git(plain, ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'one'])
      const records: string[] = []
      await gitRecords(plain, ['log', '-p', '--format=%x00'], {}, (r) => (records.push(r), false))
      expect(records).toHaveLength(1)
      expect(records[0]).toMatch(/^\n\ndiff --git a\/a b\/a\nnew file mode/)
    })

    it('rejects as git does, named by its subcommand with its exit code, and with what take threw', async () => {
      await expect(gitRecords(plain, ['ls-files', '-z'], {}, () => false)).rejects.toMatchObject({
        message: expect.stringMatching(/^git ls-files failed: .*not a git repository/),
        code: 128,
      })
      await listed(['a', 'b'])
      await expect(
        gitRecords(plain, ['ls-files', '-z'], {}, () => {
          throw new Error('unreadable record')
        }),
      ).rejects.toThrow('unreadable record')
    })
  })
})
