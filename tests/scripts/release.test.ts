// @vitest-environment node
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { githubRepo } from '../../scripts/githubRepo.mjs'
import { run } from './run'

vi.setConfig({ testTimeout: 30_000 }) // each case starts node and stand-in CLIs as subprocesses, slow under a loaded parallel suite
const SCRIPT = resolve(__dirname, '../../scripts/release.mjs')

let root: string
let bin: string
let log: string

/** A stand-in for a CLI on PATH: logs how it was called, then runs `body`. */
const tool = (name: string, body: string) => {
  const path = join(bin, name)
  writeFileSync(path, `#!/bin/sh\necho "${name} $*" >> '${log}'\n${body}\n`)
  chmodSync(path, 0o755)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-release-'))
  bin = join(root, 'bin')
  log = join(root, 'calls.log')
  mkdirSync(bin)
  // git: one release tagged so far; origin/main is the public squashed commit fedcba9, whose tree matches main's unless
  // ORIGIN_TREE says otherwise; origin's URL is ORIGIN_URL; `push` fails when FAIL_PUSH is set. Nothing here touches a
  // real repository.
  tool(
    'git',
    [
      'case "$1" in',
      '  remote) echo "${ORIGIN_URL:-git@github.com:Jinkxed/orbit.git}" ;;',
      '  tag) if [ "$2" = "--list" ]; then echo v0.3.1; fi ;;',
      '  rev-parse) case "$2" in',
      "    'main^{tree}') echo tree1111 ;;",
      "    'origin/main^{tree}') echo \"${ORIGIN_TREE:-tree1111}\" ;;",
      '    origin/main) echo fedcba9876543210 ;;',
      '    *) echo abcdef1234567890 ;;',
      '  esac ;;',
      '  push) if [ -n "$FAIL_PUSH" ]; then echo "remote: permission denied" >&2; exit 128; fi ;;',
      '  merge-base) if [ -n "$ORIGIN_IN_HISTORY" ]; then exit 0; else exit 1; fi ;;',
      'esac',
    ].join('\n'),
  )
  tool('gh', 'if [ -n "$FAIL_GH" ]; then echo "HTTP 422: workflow not found" >&2; exit 1; fi')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const runScript = (env: Record<string, string> = {}) => run(process.execPath, [SCRIPT, 'patch'], { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, ...env } })
const calls = () => readFileSync(log, 'utf8').trim().split('\n')

describe('release', () => {
  it("tags origin's commit with the next version, pushes it and starts origin's workflow for it", async () => {
    const result = await runScript()
    expect(result.status).toBe(0)
    expect(calls()).toContain('git tag -a v0.3.2 fedcba9876543210 -m Orbit 0.3.2')
    expect(calls()).toContain('git push origin v0.3.2')
    expect(calls()).toContain('gh workflow run release.yml -R Jinkxed/orbit -f tag=v0.3.2')
    expect(result.stdout).toContain('Tagged v0.3.2 at fedcba9 and started the Release workflow on Jinkxed/orbit')
  })

  it("a fork's checkout starts the workflow on the fork, read from origin's URL", async () => {
    const result = await runScript({ ORIGIN_URL: 'https://github.com/someone/orbit-fork.git' })
    expect(result.status).toBe(0)
    expect(calls()).toContain('gh workflow run release.yml -R someone/orbit-fork -f tag=v0.3.2')
  })

  it("refuses, tagging nothing, when origin/main's tree is not main's (main is not published)", async () => {
    const result = await runScript({ ORIGIN_TREE: 'tree2222' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('main and origin/main have different trees')
    expect(calls().some((c) => c.startsWith('git tag -a') || c.startsWith('git push') || c.startsWith('gh '))).toBe(false)
  })

  it("refuses, tagging nothing, when origin/main is part of local main's history (origin still holds the private history)", async () => {
    const result = await runScript({ ORIGIN_IN_HISTORY: '1' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("is part of local main's history")
    expect(calls().some((c) => c.startsWith('git tag -a') || c.startsWith('git push') || c.startsWith('gh '))).toBe(false)
  })

  it('refuses when origin is not on GitHub', async () => {
    const result = await runScript({ ORIGIN_URL: '/srv/git/orbit.git' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('origin (/srv/git/orbit.git) is not a GitHub repository')
    expect(calls().some((c) => c.startsWith('git tag -a') || c.startsWith('gh '))).toBe(false)
  })

  it('a push that fails deletes the local tag and starts nothing, saying why', async () => {
    const result = await runScript({ FAIL_PUSH: '1' })
    expect(result.status).toBe(1)
    expect(calls()).toContain('git tag -d v0.3.2')
    expect(calls().some((c) => c.startsWith('gh '))).toBe(false)
    expect(result.stderr).toContain('Pushing v0.3.2 failed, so nothing was released and the local tag was deleted: remote: permission denied')
  })

  it('a workflow start that fails after the push prints the command to start it for the same tag', async () => {
    const result = await runScript({ FAIL_GH: '1' })
    expect(result.status).toBe(1)
    expect(calls()).not.toContain('git tag -d v0.3.2')
    expect(result.stderr).toContain('v0.3.2 is pushed, but starting the Release workflow failed: HTTP 422: workflow not found')
    expect(result.stderr).toContain('gh workflow run release.yml -R Jinkxed/orbit -f tag=v0.3.2')
  })
})

describe('githubRepo', () => {
  it('reads owner/name from every GitHub URL form, and null from anything else', () => {
    for (const url of [
      'https://github.com/Jinkxed/orbit.git',
      'https://github.com/Jinkxed/orbit',
      'https://x-access-token:abc@github.com/Jinkxed/orbit.git',
      'git@github.com:Jinkxed/orbit.git',
      'github.com:Jinkxed/orbit',
      'ssh://git@github.com/Jinkxed/orbit.git',
      'git+ssh://git@github.com/Jinkxed/orbit',
    ])
      expect(githubRepo(url)).toBe('Jinkxed/orbit')
    expect(githubRepo('https://github.com/some-one/orbit.fork.git')).toBe('some-one/orbit.fork')
    for (const url of ['/srv/git/orbit.git', 'https://gitlab.com/Jinkxed/orbit.git', 'gh-work:Jinkxed/orbit', 'https://github.com/Jinkxed'])
      expect(githubRepo(url)).toBeNull()
  })
})
