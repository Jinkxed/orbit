// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 30_000 }) // each case runs git and node as subprocesses
const SCRIPT = resolve(__dirname, '../../scripts/release-notes.mjs')

let repo: string
let bin: string
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
/** One commit on the public mirror, as `worktree.mjs publish` makes it: its message is the ship summary. */
const ship = (message: string) => git('commit', '--allow-empty', '-q', '-m', message)

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'orbit-release-notes-'))
  // A stand-in gh on PATH, so no case reaches GitHub: `release list` names the tags in RELEASED (every tag when unset),
  // or fails when FAIL_GH is set.
  bin = mkdtempSync(join(tmpdir(), 'orbit-release-notes-bin-'))
  writeFileSync(
    join(bin, 'gh'),
    '#!/bin/sh\nif [ -n "$FAIL_GH" ]; then echo "HTTP 401: Bad credentials" >&2; exit 1; fi\nif [ -n "${RELEASED+x}" ]; then printf "%s\\n" $RELEASED; else git tag --list; fi\n',
  )
  chmodSync(join(bin, 'gh'), 0o755)
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  git('config', 'tag.gpgSign', 'false')
  git('config', 'commit.gpgSign', 'false')
  git('remote', 'add', 'origin', 'https://github.com/Jinkxed/orbit.git')
})
afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
  rmSync(bin, { recursive: true, force: true })
})

const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env } })
const notes = (args: string[], env: Record<string, string> = {}) => {
  const result = run(args, env)
  expect(result.stderr).toBe('')
  expect(result.status).toBe(0)
  return result.stdout.trim()
}

describe('release notes', () => {
  it('lists every public commit since the previous release, oldest first, with a compare link', () => {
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

  it('starts at the previous published release, so a tag that never got one has its changes in the next', () => {
    ship('Base')
    git('tag', 'v0.1.9')
    ship('Its release run was cancelled')
    git('tag', 'v0.1.10')
    ship('Shipped')
    git('tag', 'v0.1.11')

    expect(notes(['v0.1.11'], { RELEASED: 'v0.1.9' })).toContain(
      '- Its release run was cancelled\n- Shipped\n\n**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.1.9...v0.1.11',
    )
    // Released, v0.1.10 is the start: tags sort by version, not by name.
    expect(notes(['v0.1.11'], { RELEASED: 'v0.1.9 v0.1.10' })).toContain('- Shipped\n\n**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.1.10...v0.1.11')
  })

  it('says so and starts at the previous version tag when the releases cannot be listed', () => {
    ship('Base')
    git('tag', 'v0.1.0')
    ship('Shipped')
    git('tag', 'v0.1.1')

    const result = run(['v0.1.1'], { FAIL_GH: '1' })
    expect(result.status).toBe(0)
    expect(result.stderr).toContain("listing Jinkxed/orbit's releases failed, so the notes start at the previous version tag: HTTP 401: Bad credentials")
    expect(result.stdout).toContain('- Shipped\n\n**Full changelog**: https://github.com/Jinkxed/orbit/compare/v0.1.0...v0.1.1')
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
