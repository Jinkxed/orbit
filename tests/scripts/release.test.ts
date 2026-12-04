// @vitest-environment node
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { githubRepo } from '../../scripts/githubRepo.mjs'
import { standIns } from './standIns'

vi.setConfig({ testTimeout: 30_000 }) // each case starts node and stand-in CLIs as subprocesses, slow under a loaded parallel suite
const SCRIPT = resolve(__dirname, '../../scripts/release.mjs')

let cli: ReturnType<typeof standIns>

beforeEach(() => {
  cli = standIns('orbit-release-')
  // git: origin/main is the public squashed commit fedcba9, whose tree matches main's unless ORIGIN_TREE says
  // otherwise; origin's URL is ORIGIN_URL; `fetch` fails when FAIL_FETCH is set. Nothing here touches a real repository.
  cli.tool(
    'git',
    [
      'case "$1" in',
      '  remote) echo "${ORIGIN_URL:-git@github.com:Jinkxed/orbit.git}" ;;',
      '  fetch) if [ -n "$FAIL_FETCH" ]; then echo "fatal: unable to access origin" >&2; exit 128; fi ;;',
      '  rev-parse) case "$2" in',
      "    'main^{tree}') echo tree1111 ;;",
      "    'origin/main^{tree}') echo \"${ORIGIN_TREE:-tree1111}\" ;;",
      '    origin/main) echo fedcba9876543210 ;;',
      '    *) echo abcdef1234567890 ;;',
      '  esac ;;',
      '  merge-base) if [ -n "$ORIGIN_IN_HISTORY" ]; then exit 0; else exit 1; fi ;;',
      'esac',
    ].join('\n'),
  )
  cli.tool('gh', 'if [ -n "$FAIL_GH" ]; then echo "HTTP 422: workflow not found" >&2; exit 1; fi')
})
afterEach(() => cli.remove())

const release = (env: Record<string, string> = {}, args: string[] = ['patch']) => cli.node(SCRIPT, args, env)
/** The calls to GitHub: starting the workflow is the only one the script may make. */
const started = () => cli.calls().filter((c) => c.startsWith('gh '))

describe('release', () => {
  it("starts origin's workflow with the bump, and creates and pushes no tag", async () => {
    const result = await release()
    expect(result.status).toBe(0)
    expect(started()).toEqual(['gh workflow run release.yml -R Jinkxed/orbit -f bump=patch'])
    // The workflow creates the tag when it publishes: every git call here only reads, or fetches main.
    expect(cli.calls().filter((c) => c.startsWith('git ') && !/^git (remote get-url |fetch origin main$|rev-parse |merge-base )/.test(c))).toEqual([])
    expect(cli.calls()).toContain('git fetch origin main')
    expect(result.stdout).toContain("Started a patch release of origin's main on Jinkxed/orbit: its run picks the version, and tags it when it publishes.")
    // The run just started has no id here, and the newest run in the list may be another one: point at the list.
    expect(result.stdout).toContain('Its runs: gh run list -R Jinkxed/orbit -w release.yml\n')
    expect(result.stdout).not.toContain('-L 1')
    expect(result.stdout).not.toMatch(/v?\d+\.\d+\.\d+/) // the version is not known here, so none is named
  })

  it('passes the bump to the workflow, and defaults to a patch', async () => {
    const [major, none] = await Promise.all([release({}, ['major']), release({}, [])])
    expect([major.status, none.status]).toEqual([0, 0])
    expect(major.stdout).toContain('Started a major release')
    expect(none.stdout).toContain('Started a patch release')
    expect(started().sort()).toEqual(['gh workflow run release.yml -R Jinkxed/orbit -f bump=major', 'gh workflow run release.yml -R Jinkxed/orbit -f bump=patch'])
  })

  it('refuses a bump it does not know before touching anything', async () => {
    const result = await release({}, ['huge'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('usage: pnpm release [patch|minor|major]')
    expect(cli.calls()).toEqual([])
  })

  it("a fork's checkout starts the workflow on the fork, read from origin's URL", async () => {
    const result = await release({ ORIGIN_URL: 'https://github.com/someone/orbit-fork.git' })
    expect(result.status).toBe(0)
    expect(started()).toEqual(['gh workflow run release.yml -R someone/orbit-fork -f bump=patch'])
  })

  it("refuses, starting nothing, when origin/main's tree is not main's (main is not published)", async () => {
    const result = await release({ ORIGIN_TREE: 'tree2222' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('main and origin/main have different trees')
    expect(started()).toEqual([])
  })

  it("refuses, starting nothing, when origin/main is part of local main's history (origin still holds the private history)", async () => {
    const result = await release({ ORIGIN_IN_HISTORY: '1' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("is part of local main's history")
    expect(started()).toEqual([])
  })

  it('refuses, starting nothing, when origin is not on GitHub', async () => {
    const result = await release({ ORIGIN_URL: '/srv/git/orbit.git' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('origin (/srv/git/orbit.git) is not a GitHub repository')
    expect(started()).toEqual([])
  })

  it("a fetch that fails says why in one line and to run it again, starting nothing", async () => {
    const result = await release({ FAIL_FETCH: '1' }, ['minor'])
    expect(result.status).toBe(1)
    expect(result.stderr).toBe("Reading origin's main failed, so nothing was released or tagged: fatal: unable to access origin\nRun it again: pnpm release minor\n")
    expect(started()).toEqual([])
  })

  it('tells a minor or major release that a ship can take its place in the queue, and a patch nothing of it', async () => {
    const [minor, major, patch] = await Promise.all([release({}, ['minor']), release({}, ['major']), release()])
    expect(minor.stdout).toContain('A ship that lands while this run waits replaces it in the queue. If its run shows as cancelled, run this again: pnpm release minor\n')
    expect(major.stdout).toContain('run this again: pnpm release major\n')
    expect(patch.stdout).not.toContain('replaces it in the queue')
  })

  it('a workflow start that fails says nothing was released, and to run it again', async () => {
    const result = await release({ FAIL_GH: '1' }, ['minor'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Starting the Release workflow on Jinkxed/orbit failed, so nothing was released or tagged: HTTP 422: workflow not found')
    expect(result.stderr).toContain('Run it again: pnpm release minor')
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
