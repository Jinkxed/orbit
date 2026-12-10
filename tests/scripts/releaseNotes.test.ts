// @vitest-environment node
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { releasesGh } from './releaseFixtures'
import { git as gitIn, run } from './run'

const SCRIPT = resolve(__dirname, '../../scripts/release-notes.mjs')
const GH = releasesGh()

let repo: string
const git = (...args: string[]) => gitIn(repo, ...args)
/** One commit on the public mirror, as `worktree.mjs publish` makes it: its message is the ship summary. */
const ship = (message: string) => git('commit', '--allow-empty', '-q', '-m', message)

beforeEach(async () => {
  repo = mkdtempSync(join(tmpdir(), 'orbit-release-notes-'))
  await git('init', '-q', '-b', 'main')
  // The identity, no signing and origin, written as `git config` would: one git launch per case, not six.
  appendFileSync(
    join(repo, '.git', 'config'),
    '[user]\n\temail = test@example.com\n\tname = Test\n[tag]\n\tgpgSign = false\n[commit]\n\tgpgSign = false\n' +
      '[remote "origin"]\n\turl = https://github.com/Jinkxed/orbit.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
  )
})
afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
})

const release = (args: string[], env: Record<string, string> = {}) =>
  run(process.execPath, [SCRIPT, ...args], { cwd: repo, env: { ...process.env, PATH: `${GH}:${process.env.PATH}`, ...env } })
const notes = async (args: string[], env: Record<string, string> = {}) => {
  const result = await release(args, env)
  // stderr may hold the runtime's own startup lines, never the script's.
  expect(result.stderr).not.toContain('release-notes:')
  expect(result.status).toBe(0)
  return result.stdout.trim()
}

describe('release notes', () => {
  it('lists every public commit since the previous release, oldest first, with a compare link', async () => {
    await ship('First release')
    await git('tag', '-a', 'v0.1.0', '-m', 'Orbit 0.1.0')
    await ship('Docs only: the README explains signing')
    await ship('Search stays anchored at the far right')
    await git('tag', '-a', 'v0.1.1', '-m', 'Orbit 0.1.1')
    await ship('Not released yet')

    expect(await notes(['v0.1.1'])).toBe(
      [
        'Orbit 0.1.1 for macOS 26 on Apple silicon.',
        '## Changes',
        '- Docs only: the README explains signing\n- Search stays anchored at the far right',
        '**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.1.0...v0.1.1',
      ].join('\n\n'),
    )
  })

  it('lists the whole history for the first release, with no compare link', async () => {
    await ship('Initial import')
    await ship('Orbit: a macOS app that runs your sessions')
    await git('tag', '-a', 'v0.1.0', '-m', 'Orbit 0.1.0')

    expect(await notes(['v0.1.0'])).toBe(
      ['Orbit 0.1.0 for macOS 26 on Apple silicon.', '## Changes', '- Initial import\n- Orbit: a macOS app that runs your sessions'].join('\n\n'),
    )
  })

  it('keeps a multi-line message on one bullet, and takes the version from the second argument', async () => {
    await ship('Base')
    await git('tag', 'v1.0.0') // a lightweight tag counts as a previous release too
    await ship('Line one\n\nline two')

    const out = await notes(['main', '0.0.0-dryrun'])
    expect(out).toContain('Orbit 0.0.0-dryrun for macOS 26 on Apple silicon.')
    expect(out).toContain('\n- Line one line two\n')
    expect(out).toContain('compare/v1.0.0...main')
  })

  it('ignores tags that are not versions when finding the previous release', async () => {
    await ship('Base')
    await git('tag', 'v0.2.0')
    await ship('Tagged for something else')
    await git('tag', 'nightly')
    await ship('Shipped')
    await git('tag', 'v0.2.1')

    expect(await notes(['v0.2.1'])).toContain('- Tagged for something else\n- Shipped\n\n**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.2.0...v0.2.1')
  })

  it('starts at the previous published release, so a tag that never got one has its changes in the next', async () => {
    await ship('Base')
    await git('tag', 'v0.1.9')
    await ship('Its release run was cancelled')
    await git('tag', 'v0.1.10')
    await ship('Shipped')
    await git('tag', 'v0.1.11')

    // A draft of v0.1.10 is no release.
    expect(await notes(['v0.1.11'], { RELEASED: 'v0.1.9', DRAFT: 'v0.1.10' })).toContain(
      '- Its release run was cancelled\n- Shipped\n\n**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.1.9...v0.1.11',
    )
    // Released, v0.1.10 is the start: tags sort by version, not by name.
    expect(await notes(['v0.1.11'], { RELEASED: 'v0.1.9 v0.1.10' })).toContain('- Shipped\n\n**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.1.10...v0.1.11')
  })

  it('says so and starts at the previous version tag when the releases cannot be listed', async () => {
    await ship('Base')
    await git('tag', 'v0.1.0')
    await ship('Shipped')
    await git('tag', 'v0.1.1')

    const result = await release(['v0.1.1'], { FAIL_GH: '1' })
    expect(result.status).toBe(0)
    expect(result.stderr).toContain("listing Jinkxed/orbit's releases failed, so the notes start at the previous version tag: HTTP 401: Bad credentials")
    expect(result.stdout).toContain('- Shipped\n\n**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.1.0...v0.1.1')
  })

  it('omits the compare link when the checkout has no GitHub origin', async () => {
    await ship('Base')
    await git('tag', 'v0.1.0')
    await ship('Shipped')
    await git('tag', 'v0.1.1')
    await git('remote', 'remove', 'origin')

    const result = await release(['v0.1.1']) // git's "no such remote" on stderr is expected here
    expect(result.status).toBe(0)
    const out = result.stdout
    expect(out).toContain('- Shipped')
    expect(out).not.toContain('Full changelog')
  })

  it('fails with usage when no tag is given', async () => {
    const result = await release([])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('usage: node scripts/release-notes.mjs <tag> [version] [commit]')
  })

  it('fails when the tag does not exist and no commit says where it will be', async () => {
    await ship('Base')
    await git('tag', 'v0.1.0')
    await ship('Shipped')

    const result = await release(['v0.1.1'])
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('release-notes: v0.1.1 names no commit in this checkout\n')
  })

  it('leaves out internal and docs-only changes', async () => {
    await ship('Base')
    await git('tag', 'v0.1.0')
    await ship('Tests wait on the process\n\nRelease-note: none')
    writeFileSync(join(repo, 'README.md'), 'signing\n')
    await git('add', 'README.md')
    await ship('The README explains signing')
    await ship('Wide mode for threads')
    await git('tag', 'v0.1.1')

    expect(await notes(['v0.1.1'])).toBe(
      [
        'Orbit 0.1.1 for macOS 26 on Apple silicon.',
        '## Changes',
        '- Wide mode for threads',
        '**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.1.0...v0.1.1',
      ].join('\n\n'),
    )
  })

  it('says the changes were behind the scenes when every one is left out', async () => {
    await ship('Base')
    await git('tag', 'v0.1.0')
    await ship('Refactor the store\n\nRelease-note: none')
    await git('tag', 'v0.1.1')

    expect(await notes(['v0.1.1'])).toBe(
      [
        'Orbit 0.1.1 for macOS 26 on Apple silicon.',
        '## Changes',
        'Behind-the-scenes fixes and improvements.',
        '**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.1.0...v0.1.1',
      ].join('\n\n'),
    )
  })

  it('lists the first commit alone for a release tagged on it, which has nothing before it', async () => {
    await ship('Initial import')
    await git('tag', 'v0.1.0')
    await ship('Shipped later')

    expect(await notes(['v0.1.0'])).toBe(['Orbit 0.1.0 for macOS 26 on Apple silicon.', '## Changes', '- Initial import'].join('\n\n'))
  })
})

// The release workflow writes the notes before the release exists: the tag is created with the release, on `commit`.
describe('release notes for a tag that does not exist yet', () => {
  const head = () => git('rev-parse', 'HEAD')

  it('lists the public commits since the previous release up to the commit being released, and links to the tag to come', async () => {
    await ship('First release')
    await git('tag', 'v0.1.0')
    await ship('Search stays anchored at the far right')
    await ship('Tooltips fit their content')
    const commit = await head()
    await ship('Shipped while the release was building')

    expect(await notes(['v0.1.1', '0.1.1', commit])).toBe(
      [
        'Orbit 0.1.1 for macOS 26 on Apple silicon.',
        '## Changes',
        '- Search stays anchored at the far right\n- Tooltips fit their content',
        '**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.1.0...v0.1.1',
      ].join('\n\n'),
    )
  })

  it('starts at the previous published release, past tags that never got one, even one on the commit itself', async () => {
    await ship('Base')
    await git('tag', 'v0.1.9')
    await ship('Its release run was cancelled')
    await git('tag', 'v0.1.10')
    await ship('Its release run never got a runner')
    await git('tag', 'v0.1.11')

    expect(await notes(['v0.1.12', '0.1.12', await head()], { RELEASED: 'v0.1.9' })).toContain(
      '- Its release run was cancelled\n- Its release run never got a runner\n\n**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.1.9...v0.1.12',
    )
  })

  it('says the no-notes line, as any release without notes does, when the commit was already released', async () => {
    await ship('Base')
    await git('tag', 'v0.1.0')
    await ship('Shipped')
    await git('tag', 'v0.1.1')

    expect(await notes(['v0.1.2', '0.1.2', await head()])).toBe(
      [
        'Orbit 0.1.2 for macOS 26 on Apple silicon.',
        '## Changes',
        'Behind-the-scenes fixes and improvements.',
        '**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.1.1...v0.1.2',
      ].join('\n\n'),
    )
  })

  it("a dry run's notes (HEAD) on a released commit list that release's changes, not the no-notes line", async () => {
    await ship('Base')
    await git('tag', 'v0.1.0')
    await ship('Shipped')
    await git('tag', 'v0.1.1')

    expect(await notes(['HEAD', '0.0.0-dryrun'])).toBe(
      [
        'Orbit 0.0.0-dryrun for macOS 26 on Apple silicon.',
        '## Changes',
        '- Shipped',
        '**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.1.0...HEAD',
      ].join('\n\n'),
    )
  })

  it('lists the whole history up to the commit for the first release, with no compare link', async () => {
    await ship('Initial import')
    await ship('Orbit: a macOS app that runs your sessions')
    const commit = await head()
    await ship('Shipped while the release was building')

    expect(await notes(['v0.1.0', '0.1.0', commit])).toBe(
      ['Orbit 0.1.0 for macOS 26 on Apple silicon.', '## Changes', '- Initial import\n- Orbit: a macOS app that runs your sessions'].join('\n\n'),
    )
  })

  it('writes no notes for a release about to be published when the releases cannot be listed', async () => {
    await ship('Base')
    await git('tag', 'v0.1.0')
    await ship('Shipped')

    const result = await release(['v0.1.1', '0.1.1', await head()], { FAIL_GH: '1' })
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain("listing Jinkxed/orbit's releases failed, so no notes were written: HTTP 401: Bad credentials")
  })

  it('fails when the commit does not exist', async () => {
    await ship('Base')
    await git('tag', 'v0.1.0')

    // Not the first release: a mistyped commit must fail, not read as a history with no release before it.
    const result = await release(['v0.1.1', '0.1.1', '0123456789abcdef0123456789abcdef01234567'])
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('release-notes: 0123456789abcdef0123456789abcdef01234567 names no commit in this checkout\n')
  })
})
