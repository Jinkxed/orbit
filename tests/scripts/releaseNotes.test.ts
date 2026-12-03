// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 30_000 }) // each case runs git and node as subprocesses
const SCRIPT = resolve(__dirname, '../../scripts/release-notes.mjs')

let repo: string
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
/** One commit on the public mirror, as `worktree.mjs publish` makes it: its message is the ship summary. */
const ship = (message: string) => git('commit', '--allow-empty', '-q', '-m', message)

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'orbit-release-notes-'))
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  git('config', 'tag.gpgSign', 'false')
  git('config', 'commit.gpgSign', 'false')
  git('remote', 'add', 'origin', 'https://github.com/Jinkxed/orbit.git')
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

const run = (args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo, encoding: 'utf8' })
const notes = (args: string[]) => {
  const result = run(args)
  expect(result.stderr).toBe('')
  expect(result.status).toBe(0)
  return result.stdout.trim()
}

describe('release notes', () => {
  it('lists every public commit since the previous version tag, oldest first, with a compare link', () => {
    ship('First release')
    git('tag', '-a', 'v0.1.0', '-m', 'Orbit 0.1.0')
    ship('Docs only: the README explains signing')
    ship('Search stays anchored at the far right')
    git('tag', '-a', 'v0.1.1', '-m', 'Orbit 0.1.1')
    ship('Not released yet')

    expect(notes(['v0.1.1'])).toBe(
      [
        'Orbit 0.1.1 for macOS 26 on Apple silicon.',
        '## Changes',
        '- Docs only: the README explains signing\n- Search stays anchored at the far right',
        '**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.1.0...v0.1.1',
      ].join('\n\n'),
    )
  })

  it('lists the whole history for the first release, with no compare link', () => {
    ship('Initial import')
    ship('Orbit: a macOS app that runs your sessions')
    git('tag', '-a', 'v0.1.0', '-m', 'Orbit 0.1.0')

    expect(notes(['v0.1.0'])).toBe(
      ['Orbit 0.1.0 for macOS 26 on Apple silicon.', '## Changes', '- Initial import\n- Orbit: a macOS app that runs your sessions'].join('\n\n'),
    )
  })

  it('keeps a multi-line message on one bullet, and takes the version from the second argument', () => {
    ship('Base')
    git('tag', 'v1.0.0') // a lightweight tag counts as a previous release too
    ship('Line one\n\nline two')

    const out = notes(['main', '0.0.0-dryrun'])
    expect(out).toContain('Orbit 0.0.0-dryrun for macOS 26 on Apple silicon.')
    expect(out).toContain('\n- Line one line two\n')
    expect(out).toContain('compare/v1.0.0...main')
  })

  it('ignores tags that are not versions when finding the previous release', () => {
    ship('Base')
    git('tag', 'v0.2.0')
    ship('Tagged for something else')
    git('tag', 'nightly')
    ship('Shipped')
    git('tag', 'v0.2.1')

    expect(notes(['v0.2.1'])).toContain('- Tagged for something else\n- Shipped\n\n**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.2.0...v0.2.1')
  })

  it('omits the compare link when the checkout has no GitHub origin', () => {
    ship('Base')
    git('tag', 'v0.1.0')
    ship('Shipped')
    git('tag', 'v0.1.1')
    git('remote', 'remove', 'origin')

    const result = run(['v0.1.1']) // git's "no such remote" on stderr is expected here
    expect(result.status).toBe(0)
    const out = result.stdout
    expect(out).toContain('- Shipped')
    expect(out).not.toContain('Full changelog')
  })

  it('fails with usage when no tag is given', () => {
    const result = run([])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('usage: node scripts/release-notes.mjs <tag> [version]')
  })
})
