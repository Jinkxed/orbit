// @vitest-environment node
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BUMPS, highestVersion, isVersionTag, raise, releasedAt } from '../../scripts/versioning.mjs'
import { standIns } from './standIns'

vi.setConfig({ testTimeout: 30_000 }) // each script case starts node and stand-in CLIs as subprocesses, slow under a loaded parallel suite
const SCRIPT = resolve(__dirname, '../../scripts/release-version.mjs')
const WORKFLOW = readFileSync(resolve(__dirname, '../../.github/workflows/release.yml'), 'utf8')

const HEAD = 'a'.repeat(40)
const OLDER = 'b'.repeat(40)

describe('version tags', () => {
  it('knows a version tag from any other', () => {
    for (const tag of ['v0.1.0', 'v10.20.30']) expect(isVersionTag(tag)).toBe(true)
    for (const tag of ['', 'nightly', 'v1.0', 'v9', '1.2.3', 'v2.0.0-beta', 'xv1.2.3']) expect(isVersionTag(tag)).toBe(false)
  })

  it('raises a version tag by each bump', () => {
    expect(raise('v0.3.1', 'patch')).toBe('0.3.2')
    expect(raise('v0.3.1', 'minor')).toBe('0.4.0')
    expect(raise('v0.3.1', 'major')).toBe('1.0.0')
  })

  it('counts a tag that never became a release as the highest, so its version is skipped and never reused', () => {
    // v0.1.10 and v0.1.17 were tagged by the old flow and never released: nothing here can tell, and nothing should.
    expect(highestVersion(['v0.1.8', 'v0.1.9', 'v0.1.10', 'v0.1.17'])).toBe('v0.1.17')
  })

  it('orders tags by version, not by name or position, and ignores tags that are not versions', () => {
    expect(highestVersion(['v0.1.10', 'v0.2.3', 'nightly', 'v0.10.0', 'v1.0', 'v0.1.9', 'v2.0.0-beta', 'v9', '', 'v0.9.12'])).toBe('v0.10.0')
    expect(highestVersion(['v0.1.9', 'v0.1.10'])).toBe('v0.1.10')
    expect(highestVersion(['v1.0.0', 'v0.99.99'])).toBe('v1.0.0')
  })

  it('has no highest version before the first release', () => {
    expect(highestVersion([])).toBeNull()
    expect(highestVersion(['', 'nightly', 'v1.0', 'v2.0.0-beta'])).toBeNull()
  })
})

describe('releasedAt', () => {
  const tag = (name: string, sha: string) => ({ name, sha })

  it("names the released version tag on main's head", () => {
    expect(releasedAt(HEAD, [tag('v0.3.1', HEAD), tag('v0.3.0', OLDER)], ['v0.3.1', 'v0.3.0'])).toBe('v0.3.1')
  })

  it('names the highest one when a released commit was given a new version', () => {
    expect(releasedAt(HEAD, [tag('v0.3.1', HEAD), tag('v0.4.0', HEAD), tag('nightly', HEAD)], ['v0.3.1', 'v0.4.0'])).toBe('v0.4.0')
  })

  it('names none when the head is past the last release, or has no tag at all', () => {
    expect(releasedAt(HEAD, [tag('v0.3.1', OLDER)], ['v0.3.1'])).toBeNull()
    expect(releasedAt(HEAD, [], [])).toBeNull()
  })

  it('does not take a tag without a published release for a release', () => {
    // A tag pushed by hand, one whose release was deleted, or one the old flow made before its run: the head is unreleased.
    expect(releasedAt(HEAD, [tag('v0.3.1', HEAD)], [])).toBeNull()
    expect(releasedAt(HEAD, [tag('v0.3.1', HEAD), tag('v0.3.0', OLDER)], ['v0.3.0'])).toBeNull()
  })

  it('does not take a tag that is not a version for a release', () => {
    expect(releasedAt(HEAD, [tag('nightly', HEAD)], ['nightly'])).toBeNull()
  })
})

describe('the workflow', () => {
  /** The `if:` of the job that builds, as GitHub would evaluate it: its operators read the same in JavaScript. */
  const builds = (inputs: { dry_run: boolean; bump: string }, released: string) => {
    const condition = /\n  mac:\n    needs: plan\n(?: +#.*\n)*    if: \$\{\{ (.+) \}\}\n/.exec(WORKFLOW)?.[1]
    expect(condition).toBeDefined()
    return Boolean(new Function('inputs', 'needs', `return ${condition}`)(inputs, { plan: { outputs: { released } } }))
  }

  it("stops a patch run whose main head is already released, before it builds", () => {
    expect(builds({ dry_run: false, bump: 'patch' }, 'v0.3.1')).toBe(false)
    expect(builds({ dry_run: false, bump: 'patch' }, '')).toBe(true)
  })

  it('never stops a minor or major run: giving a released commit a new version is asked for by hand', () => {
    for (const bump of ['minor', 'major']) {
      expect(builds({ dry_run: false, bump }, 'v0.3.1')).toBe(true)
      expect(builds({ dry_run: false, bump }, '')).toBe(true)
    }
  })

  it('never stops a dry run, which the plan does not look at (its output is empty)', () => {
    for (const bump of BUMPS) expect(builds({ dry_run: true, bump }, '')).toBe(true)
    expect(WORKFLOW).toMatch(/\n      - name: See whether main's head is already released\n        id: head\n        if: \$\{\{ !inputs\.dry_run \}\}\n/)
  })

  it("asks again in the build job, where a job run again by hand keeps the plan's old answer", () => {
    const step = /\n      - name: Work out the version\n[\s\S]*?\n\n/.exec(WORKFLOW)?.[0] ?? ''
    expect(step).toContain('released=$(node scripts/release-version.mjs released)')
    expect(step).toMatch(/if \[\[ "\$BUMP" == "patch" && -n "\$released" \]\]; then\n +echo "::error::[^\n]+"\n +exit 1\n/)
    // The check comes before the version is picked: a run with nothing to publish names no version.
    expect(step.indexOf('release-version.mjs released')).toBeLessThan(step.indexOf('release-version.mjs next'))
  })

  it('queues dry runs apart from releases, so one can neither replace a pending release nor hold the running slot', () => {
    expect(WORKFLOW).toContain("\nconcurrency:\n  group: ${{ inputs.dry_run && 'release-dry-run' || 'release' }}\n  cancel-in-progress: false\n")
  })
})

describe('release-version', () => {
  let cli: ReturnType<typeof standIns>

  beforeEach(() => {
    // The folder the script runs in stands in for the workflow's checkout: its package.json names the first version.
    cli = standIns('orbit-release-version-')
    writeFileSync(join(cli.root, 'package.json'), JSON.stringify({ name: 'orbit', version: '0.7.3' }))
    // git: origin's URL is ORIGIN_URL; the checkout's own tags are a trap (v9.9.9), since only origin's count.
    cli.tool('git', ['case "$1" in', '  remote) echo "${ORIGIN_URL:-https://github.com/Jinkxed/orbit.git}" ;;', '  tag) echo v9.9.9 ;;', 'esac'].join('\n'))
    // gh: origin has the tags in TAGS (`name commit` lines), main's head is HEAD_SHA, the published releases are the
    // tags in RELEASED. A call whose arguments contain
    // FAIL_GH fails.
    cli.tool(
      'gh',
      [
        'if [ -n "$FAIL_GH" ]; then case "$*" in *"$FAIL_GH"*) echo "HTTP 401: Bad credentials" >&2; exit 1 ;; esac; fi',
        'case "$*" in',
        '  *"/tags?"*) printf "%s\\n" "$TAGS" ;;',
        '  *"/git/ref/heads/main"*) echo "$HEAD_SHA" ;;',
        '  "release list"*) printf "%s\\n" "$RELEASED" ;;',
        'esac',
      ].join('\n'),
    )
  })
  afterEach(() => cli.remove())

  const script = (args: string[], env: Record<string, string> = {}) => cli.node(SCRIPT, args, env)
  const calls = (tool: string) => cli.calls().filter((c) => c.startsWith(`${tool} `))
  /** origin's tags as the stand-in gh prints them: each on the older commit unless it names its own. */
  const tags = (...list: (string | [string, string])[]) => ({ TAGS: list.map((t) => (typeof t === 'string' ? `${t} ${OLDER}` : t.join(' '))).join('\n') })
  const USAGE = 'usage: node scripts/release-version.mjs next <patch|minor|major> | released | unused <vX.Y.Z>'

  describe('next', () => {
    it("prints the version after origin's highest tag, read from GitHub and never from the checkout", async () => {
      const result = await script(['next', 'patch'], tags('v0.3.0', 'nightly', 'v0.3.1', 'v0.2.9'))

      expect(result.status).toBe(0)
      expect(result.stdout).toBe('0.3.2\n')
      expect(result.stderr).toContain('v0.3.1 is the highest tag on Jinkxed/orbit; a patch release is 0.3.2')
      expect(calls('gh')).toHaveLength(1)
      expect(calls('gh')[0]).toMatch(/^gh api --paginate repos\/Jinkxed\/orbit\/tags\?per_page=100 --jq /)
      expect(calls('git')).toEqual(['git remote get-url origin'])
    })

    it('raises by the bump the run was started with', async () => {
      const [minor, major] = await Promise.all(['minor', 'major'].map((bump) => script(['next', bump], tags('v0.3.1'))))

      expect(minor.stdout).toBe('0.4.0\n')
      expect(major.stdout).toBe('1.0.0\n')
    })

    it("takes package.json's version for the first release: origin answered, and has no version tag", async () => {
      const result = await script(['next', 'major'], tags('nightly'))

      expect(result.status).toBe(0)
      expect(result.stdout).toBe('0.7.3\n')
      expect(result.stderr).toContain("Jinkxed/orbit has no version tag yet; the first release is package.json's version, 0.7.3")
    })

    it("fails, printing no version, when origin's tags cannot be read: that is not a repo without releases", async () => {
      const result = await script(['next', 'patch'], { ...tags('v0.3.1'), FAIL_GH: '/tags?' })

      expect(result.status).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain("reading Jinkxed/orbit's tags failed, so no version was picked: HTTP 401: Bad credentials")
    })

    it('fails when origin is not on GitHub', async () => {
      const result = await script(['next', 'patch'], { ...tags('v0.3.1'), ORIGIN_URL: '/srv/git/orbit.git' })

      expect(result.status).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('origin (/srv/git/orbit.git) is not a GitHub repository')
    })
  })

  describe('released', () => {
    it("prints the released version tag on origin's main head", async () => {
      const result = await script(['released'], { ...tags('v0.3.0', ['v0.3.1', HEAD]), HEAD_SHA: HEAD, RELEASED: 'v0.3.0\nv0.3.1' })

      expect(result.status).toBe(0)
      expect(result.stdout).toBe('v0.3.1\n')
      expect(calls('gh').map((c) => c.split(' ').slice(0, 4).join(' '))).toEqual([
        'gh api repos/Jinkxed/orbit/git/ref/heads/main --jq',
        'gh api --paginate repos/Jinkxed/orbit/tags?per_page=100',
        'gh release list -R',
      ])
    })

    it('prints nothing when main has moved past the last release', async () => {
      const result = await script(['released'], { ...tags('v0.3.0', 'v0.3.1'), HEAD_SHA: HEAD, RELEASED: 'v0.3.0\nv0.3.1' })

      expect(result.status).toBe(0)
      expect(result.stdout).toBe('')
    })

    it("prints nothing when the head's tag has no published release", async () => {
      const result = await script(['released'], { ...tags('v0.3.0', ['v0.3.1', HEAD]), HEAD_SHA: HEAD, RELEASED: 'v0.3.0' })

      expect(result.status).toBe(0)
      expect(result.stdout).toBe('')
    })

    it('fails, printing nothing, when any of its three reads fails or main has no head', async () => {
      const state = { ...tags(['v0.3.1', HEAD]), HEAD_SHA: HEAD, RELEASED: 'v0.3.1' }
      const results = await Promise.all([
        script(['released'], { ...state, FAIL_GH: 'heads/main' }),
        script(['released'], { ...state, FAIL_GH: '/tags?' }),
        script(['released'], { ...state, FAIL_GH: 'release list' }),
        script(['released'], { ...state, HEAD_SHA: '' }),
      ])

      for (const result of results) {
        expect(result.status).toBe(1)
        expect(result.stdout).toBe('')
        expect(result.stderr).toContain("could not tell whether Jinkxed/orbit's main is already released")
      }
      expect(results[1]!.stderr).toContain('HTTP 401: Bad credentials')
    })
  })

  describe('unused', () => {
    it('passes when origin has no such tag, longer tags that start the same way included', async () => {
      const result = await script(['unused', 'v0.1.1'], tags('v0.1.0', 'v0.1.10', 'v0.1.11', 'v0.1.19'))

      expect(result.status).toBe(0)
      expect(result.stderr).toBe('')
      expect(calls('gh')).toHaveLength(1)
    })

    it('fails, saying what to do, when origin already has the tag', async () => {
      const result = await script(['unused', 'v0.1.1'], tags('v0.1.0', 'v0.1.1', 'v0.1.10'))

      expect(result.status).toBe(1)
      expect(result.stderr).toContain('v0.1.1 already exists on Jinkxed/orbit, so nothing was published onto it. Start the release again: it takes the next version.')
    })

    it('fails when the tags cannot be read', async () => {
      const result = await script(['unused', 'v0.4.0'], { ...tags('v0.3.1'), FAIL_GH: '/tags?' })

      expect(result.status).toBe(1)
      expect(result.stderr).toContain('could not check whether v0.4.0 exists on Jinkxed/orbit, so nothing was published: HTTP 401: Bad credentials')
    })
  })

  it('fails with usage, calling nothing, for a command or argument it does not know', async () => {
    const wrong = [['next', 'huge'], ['next', 'patch', '44'], [], ['released', 'now'], ['unused', '0.4.0'], ['refused', HEAD, 'patch']]

    for (const result of await Promise.all(wrong.map((args) => script(args, tags('v0.3.1'))))) {
      expect(result.status).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain(USAGE)
    }
    expect(cli.calls()).toEqual([])
  })
})
