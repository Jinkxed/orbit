// @vitest-environment node
import { appendFileSync, chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { git as gitIn, run } from './run'

vi.setConfig({ testTimeout: 30_000 }) // each case runs git and node as subprocesses
const SCRIPT = resolve(__dirname, '../../scripts/release-notes.mjs')

let repo: string
let bin: string
const git = (...args: string[]) => gitIn(repo, ...args)
/** One commit on the public mirror, as `worktree.mjs publish` makes it: its message is the ship summary. */
const ship = (message: string) => git('commit', '--allow-empty', '-q', '-m', message)

beforeEach(async () => {
  repo = mkdtempSync(join(tmpdir(), 'orbit-release-notes-'))
  // A stand-in gh on PATH, so no case reaches GitHub: `release list` names the tags in RELEASED (every tag when unset),
  // or fails when FAIL_GH is set.
  bin = mkdtempSync(join(tmpdir(), 'orbit-release-notes-bin-'))
  writeFileSync(
    join(bin, 'gh'),
    '#!/bin/sh\nif [ -n "$FAIL_GH" ]; then echo "HTTP 401: Bad credentials" >&2; exit 1; fi\nif [ -n "${RELEASED+x}" ]; then printf "%s\\n" $RELEASED; else git tag --list; fi\n',
  )
  chmodSync(join(bin, 'gh'), 0o755)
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
  rmSync(bin, { recursive: true, force: true })
})

const release = (args: string[], env: Record<string, string> = {}) =>
  run(process.execPath, [SCRIPT, ...args], { cwd: repo, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env } })
const notes = async (args: string[], env: Record<string, string> = {}) => {
  const result = await release(args, env)
  expect(result.stderr).toBe('')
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

    expect(await notes(['v0.1.11'], { RELEASED: 'v0.1.9' })).toContain(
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
    expect(result.stderr).toBe('release-notes: v0.1.1 names no commit in this checkout\n')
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

  it('says there are no changes when the commit was already released', async () => {
    await ship('Base')
    await git('tag', 'v0.1.0')
    await ship('Shipped')
    await git('tag', 'v0.1.1')

    expect(await notes(['v0.1.2', '0.1.2', await head()])).toBe(
      [
        'Orbit 0.1.2 for macOS 26 on Apple silicon.',
        '## Changes',
        'No changes since the previous release.',
        '**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.1.1...v0.1.2',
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
    expect(result.stderr).toBe('release-notes: 0123456789abcdef0123456789abcdef01234567 names no commit in this checkout\n')
  })
})
