// @vitest-environment node
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { git } from '../../../src/main/git/cli'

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
})
