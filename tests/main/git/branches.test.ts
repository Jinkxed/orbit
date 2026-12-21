import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deleteBranchAt, hiddenFromStatus } from '../../../src/main/git/branches'
import { commitIn, git, repoTemplate, tempRepo } from './repo'

const execFileAsync = promisify(execFile)

// Made while the file loads, not inside a hook's budget (./repo).
await Promise.all([repoTemplate('feat'), repoTemplate('main')])

describe('deleteBranchAt', () => {
  let root: string
  let repo: string

  beforeEach(async () => {
    ;({ root, repo } = await tempRepo('orbit-git-branches-', 'feat'))
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  const tipOf = (branch: string) => git(repo, 'rev-parse', `refs/heads/${branch}`)

  it('deletes a branch at the commit its checks passed', async () => {
    expect(await deleteBranchAt(join(repo, '.git'), 'feat', await tipOf('feat'))).toBe(true)
    expect(await git(repo, 'branch', '--list', 'feat')).toBe('')
  })

  it('leaves a branch that moved on since its checks as it is, its reflog kept', async () => {
    const checked = await tipOf('feat')
    await git(repo, 'checkout', '-q', 'feat')
    const moved = await commitIn(repo, 'late')
    await git(repo, 'checkout', '-q', 'main')
    const reflog = await git(repo, 'reflog', 'show', '--format=%H', 'refs/heads/feat')
    expect(await deleteBranchAt(join(repo, '.git'), 'feat', checked)).toBe(false)
    expect(await tipOf('feat')).toBe(moved)
    expect(await git(repo, 'reflog', 'show', '--format=%H', 'refs/heads/feat')).toBe(reflog)
  })

  it('reads what git deleted in English, whatever language the git on the PATH speaks', async () => {
    // A git that speaks German, as a translated one does: what branch -D says it deleted is in other words, unless
    // LC_ALL=C asks for git's own.
    const bin = join(root, 'bin')
    mkdirSync(bin)
    writeFileSync(
      join(bin, 'git'),
      [
        '#!/bin/sh',
        'PATH="$ORBIT_TEST_REAL_PATH"',
        // The delete found past any `-c name=value` Orbit puts first.
        'case " $* " in *" branch -D "*) [ "$LC_ALL" != C ] || exec git "$@" ;; *) exec git "$@" ;; esac',
        'out=$(git "$@") || exit $?',
        `printf '%s\\n' "$out" | sed 's/^Deleted branch \\(.*\\) (was \\(.*\\))\\.$/Branch \\1 entfernt (war \\2)./'`,
        '',
      ].join('\n'),
    )
    chmodSync(join(bin, 'git'), 0o755)
    vi.stubEnv('ORBIT_TEST_REAL_PATH', process.env.PATH ?? '')
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`)
    await git(repo, 'branch', 'spare')
    // The stand-in does speak German to a delete that does not ask for English.
    const { stdout } = await execFileAsync('git', ['branch', '-D', 'spare'], { cwd: repo, encoding: 'utf8', env: { ...process.env, LC_ALL: '' } })
    expect(stdout).toMatch(/^Branch spare entfernt \(war [0-9a-f]+\)\.$/m)
    expect(await deleteBranchAt(join(repo, '.git'), 'feat', await tipOf('feat'))).toBe(true)
    expect(await git(repo, 'branch', '--list', 'feat')).toBe('')
  })
})

describe('hiddenFromStatus', () => {
  let root: string
  let repo: string

  beforeEach(async () => {
    ;({ root, repo } = await tempRepo('orbit-git-hidden-'))
  })
  afterEach(() => {
    if (existsSync(join(repo, 'dir'))) chmodSync(join(repo, 'dir'), 0o755)
    rmSync(root, { recursive: true, force: true })
  })

  it('counts a skip-worktree file on disk, passes over one off it, and rejects for one it cannot look for', async () => {
    mkdirSync(join(repo, 'dir'))
    writeFileSync(join(repo, 'dir', 'kept.txt'), 'kept\n')
    writeFileSync(join(repo, 'off.txt'), 'off\n')
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-q', '-m', 'files')
    await git(repo, 'update-index', '--skip-worktree', 'dir/kept.txt', 'off.txt')
    rmSync(join(repo, 'off.txt'))
    expect(await hiddenFromStatus(repo)).toBe(1)
    // Its folder unreadable: whether the file is there is not known, so nothing is counted as checked.
    chmodSync(join(repo, 'dir'), 0o000)
    await expect(hiddenFromStatus(repo)).rejects.toMatchObject({ code: 'EACCES' })
  })
})
