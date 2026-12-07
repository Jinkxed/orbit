// @vitest-environment node
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { activeRelease, BUMPS, docsOnly, failedReleases, highestVersion, isVersionTag, raise, releasedAt } from '../../scripts/versioning.mjs'
import { standIns } from './standIns'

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

/** A Release workflow run as `due` reads it: a patch release of HEAD, finished and published unless told otherwise. */
const releaseRun = (fields: Partial<{ id: number; status: string; conclusion: string; head_sha: string; display_title: string }> = {}) => ({
  id: 1,
  status: 'completed',
  conclusion: 'success',
  head_sha: HEAD,
  display_title: 'Release patch',
  ...fields,
})

describe('what the release tick asks', () => {
  it('takes a change of only Markdown or docs/ for docs, and anything else for not', () => {
    expect(docsOnly(['README.md', 'docs/design/a.png', 'src/notes.md'])).toBe(true)
    expect(docsOnly(['README.md', 'src/main/index.ts'])).toBe(false)
    expect(docsOnly(['docsite/a.ts'])).toBe(false)
  })

  it('finds a release run that is not finished, newest first, whatever its bump, and never a dry run', () => {
    for (const status of ['queued', 'in_progress', 'pending', 'waiting', 'requested']) {
      expect(activeRelease([releaseRun(), releaseRun({ status, display_title: 'Release minor' }), releaseRun({ status: 'in_progress' })])).toBe(status)
    }
    expect(activeRelease([releaseRun({ status: 'in_progress', display_title: 'Dry run' }), releaseRun()])).toBeNull()
    expect(activeRelease([])).toBeNull()
  })

  it("lists the release runs that failed building the head: not other heads', not cancelled ones, not dry runs", () => {
    const runs = [
      releaseRun({ id: 1, conclusion: 'failure' }),
      releaseRun({ id: 2, conclusion: 'cancelled' }),
      releaseRun({ id: 3, conclusion: 'failure', head_sha: OLDER }),
      releaseRun({ id: 4, conclusion: 'failure', display_title: 'Dry run' }),
      releaseRun({ id: 5, conclusion: 'failure', display_title: 'Release major' }),
    ]
    expect(failedReleases(runs, HEAD)).toEqual([1, 5])
  })
})

describe('the release tick workflow', () => {
  const TICK = readFileSync(resolve(__dirname, '../../.github/workflows/release-tick.yml'), 'utf8')

  it("starts nothing in a repo without every secret a release needs: the same check as the release's plan", () => {
    const secrets = ['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_API_KEY_P8', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']
    expect(/CAN_RELEASE: \$\{\{ (.+) \}\}/.exec(TICK)?.[1]).toBe(secrets.map((s) => `secrets.${s} != ''`).join(' && '))
    for (const s of secrets) expect(WORKFLOW).toContain(`secrets.${s} != ''`)
    expect(TICK.indexOf('if [[ "$CAN_RELEASE" != "true" ]]')).toBeLessThan(TICK.indexOf('\n          node scripts/release-version.mjs tick\n'))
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
    // tags in RELEASED, the Release workflow's runs are RUNS (as its --jq prints them), run N had JOBS_N failed jobs (0
    // when unset), and the files changed between two commits are FILES. A call whose arguments contain FAIL_GH fails.
    cli.tool(
      'gh',
      [
        'if [ -n "$FAIL_GH" ]; then case "$*" in *"$FAIL_GH"*) echo "HTTP 401: Bad credentials" >&2; exit 1 ;; esac; fi',
        'case "$*" in',
        '  *"/tags?"*) printf "%s\\n" "$TAGS" ;;',
        '  *"/git/ref/heads/main"*) echo "$HEAD_SHA" ;;',
        '  "release list"*) printf "%s\\n" "$RELEASED" ;;',
        '  *"/actions/workflows/release.yml/runs"*) echo "${RUNS:-[]}" ;;',
        '  *"/compare/"*) printf "%s\\n" "$FILES" ;;',
        '  *"/actions/runs/"*"/jobs"*) id=$(echo "$*" | sed -n "s#.*/actions/runs/\\([0-9]*\\)/jobs.*#\\1#p"); eval "echo \\${JOBS_$id:-0}" ;;',
        'esac',
      ].join('\n'),
    )
  })
  afterEach(() => cli.remove())

  const script = (args: string[], env: Record<string, string> = {}) => cli.node(SCRIPT, args, env)
  const calls = (tool: string) => cli.calls().filter((c) => c.startsWith(`${tool} `))
  /** origin's tags as the stand-in gh prints them: each on the older commit unless it names its own. */
  const tags = (...list: (string | [string, string])[]) => ({ TAGS: list.map((t) => (typeof t === 'string' ? `${t} ${OLDER}` : t.join(' '))).join('\n') })
  const USAGE = 'usage: node scripts/release-version.mjs next <patch|minor|major> | released | unused <vX.Y.Z> | due | tick'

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

  describe('due and tick', () => {
    /** origin with v0.3.1 published on the older commit, main moved on to HEAD, and code changed since. */
    const moved = { ...tags('v0.3.0', 'v0.3.1'), HEAD_SHA: HEAD, RELEASED: 'v0.3.0\nv0.3.1', FILES: 'README.md\nsrc/main/index.ts' }
    const runs = (...list: ReturnType<typeof releaseRun>[]) => ({ RUNS: JSON.stringify(list) })
    const started = () => calls('gh').filter((c) => c.startsWith('gh workflow run'))

    it("prints main's head when it is unreleased, nothing is queued, and code changed since the last release", async () => {
      const result = await script(['due'], { ...moved, ...runs(releaseRun({ head_sha: OLDER })) })

      expect(result.status).toBe(0)
      expect(result.stdout).toBe(`${HEAD}\n`)
      expect(result.stderr).toContain("main's head is not released (the last release is v0.3.1): a patch release is due")
      // The change is read from the commit the last published release is on, to main's head.
      expect(calls('gh')).toContain(`gh api repos/Jinkxed/orbit/compare/${OLDER}...${HEAD} --jq .files[] | .filename, (.previous_filename // empty)`)
      expect(started()).toEqual([])
    })

    it('tick starts a patch release of main when one is due, and nothing when none is', async () => {
      const [due, queued] = await Promise.all([
        script(['tick'], { ...moved, ...runs() }),
        script(['tick'], { ...moved, ...runs(releaseRun({ status: 'queued', display_title: 'Release minor' })) }),
      ])

      expect(due.status).toBe(0)
      expect(due.stdout).toBe(`Started a patch release of main at ${HEAD}.\n`)
      expect(queued.status).toBe(0)
      expect(queued.stdout).toBe('')
      expect(queued.stderr).toContain('a release run is queued, so the tick starts none')
      expect(started()).toEqual(['gh workflow run release.yml -R Jinkxed/orbit -f bump=patch'])
    })

    it('starts none while a release run is queued or running, asking nothing else', async () => {
      const result = await script(['due'], { ...moved, ...runs(releaseRun({ status: 'in_progress' }), releaseRun()) })

      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('a release run is in_progress, so the tick starts none')
      expect(calls('gh')).toHaveLength(1)
    })

    it('starts the head again after runs that never got a macOS runner (no step failed), however many', async () => {
      const result = await script(['due'], { ...moved, ...runs(...[1, 2, 3, 4].map((id) => releaseRun({ id, conclusion: 'failure' }))) })

      expect(result.stdout).toBe(`${HEAD}\n`)
      expect(calls('gh').filter((c) => c.includes('/jobs'))).toHaveLength(4)
    })

    it('stops starting the head once three of its runs failed in a step, and starts a new head again', async () => {
      const failed = [1, 2, 3, 4].map((id) => releaseRun({ id, conclusion: 'failure' }))
      const jobs = { JOBS_1: '1', JOBS_2: '0', JOBS_3: '2', JOBS_4: '1' } // run 2 never got a runner
      const [stuck, newHead] = await Promise.all([
        script(['due'], { ...moved, ...runs(...failed), ...jobs }),
        script(['due'], { ...moved, ...runs(...failed.map((r) => ({ ...r, head_sha: OLDER }))), ...jobs }),
      ])

      expect(stuck.stdout).toBe('')
      expect(stuck.stderr).toContain("3 release runs of main's head failed in a step, so the tick starts no more: fix it on main, or run `pnpm release`")
      expect(newHead.stdout).toBe(`${HEAD}\n`)
    })

    it("prints nothing when main's head is already released", async () => {
      const result = await script(['due'], { ...moved, ...tags('v0.3.0', ['v0.3.1', HEAD]) })

      expect(result.stdout).toBe('')
      expect(result.stderr).toContain("main's head is already released as v0.3.1")
    })

    it('prints nothing when only docs changed since the last release, or nothing did', async () => {
      const [docs, none] = await Promise.all([
        script(['due'], { ...moved, FILES: 'README.md\ndocs/design/sites.png\nAGENTS.md' }),
        script(['due'], { ...moved, FILES: '' }),
      ])

      expect(docs.stdout).toBe('')
      expect(docs.stderr).toContain('only docs changed since v0.3.1, so nothing is released')
      expect(none.stdout).toBe('')
      expect(none.stderr).toContain('nothing changed since v0.3.1')
    })

    it('releases code moved to a docs path: the compare names it by its old path too', async () => {
      // The stand-in prints what the --jq above yields for `git mv src/main/legacy.ts docs/legacy.md`.
      const result = await script(['due'], { ...moved, FILES: 'docs/legacy.md\nsrc/main/legacy.ts' })

      expect(result.stdout).toBe(`${HEAD}\n`)
    })

    it('treats a list GitHub cut off at 300 files as more than docs', async () => {
      const files = Array.from({ length: 300 }, (_, i) => `docs/page-${i}.md`).join('\n')
      const result = await script(['due'], { ...moved, FILES: files })

      expect(result.stdout).toBe(`${HEAD}\n`)
    })

    it('counts the last published release, not a later tag that never became one', async () => {
      // v0.3.2 is on HEAD but was never published: the change is still read from v0.3.1.
      const result = await script(['due'], { ...moved, ...tags('v0.3.1', ['v0.3.2', HEAD]), RELEASED: 'v0.3.1' })

      expect(result.stdout).toBe(`${HEAD}\n`)
      expect(calls('gh')).toContain(`gh api repos/Jinkxed/orbit/compare/${OLDER}...${HEAD} --jq .files[] | .filename, (.previous_filename // empty)`)
    })

    it('is due before the first release, with nothing to compare against', async () => {
      const result = await script(['due'], { HEAD_SHA: HEAD, TAGS: '', RELEASED: '' })

      expect(result.stdout).toBe(`${HEAD}\n`)
      expect(calls('gh').some((c) => c.includes('/compare/'))).toBe(false)
    })

    it('fails, starting nothing, when any read fails, so the failed tick shows it', async () => {
      const failing = { ...moved, ...runs(releaseRun({ id: 7, conclusion: 'failure' })) }
      const reads = ['/runs?', 'heads/main', '/tags?', 'release list', '/jobs', '/compare/']
      const results = await Promise.all(reads.map((read) => script(['tick'], { ...failing, FAIL_GH: read })))

      for (const result of results) {
        expect(result.status).toBe(1)
        expect(result.stdout).toBe('')
        expect(result.stderr).toContain('could not tell whether a release of Jinkxed/orbit is due, so none was started: HTTP 401: Bad credentials')
      }
      expect(started()).toEqual([])
    })

    it('a start that fails fails the tick, saying the next one tries again', async () => {
      const result = await script(['tick'], { ...moved, FAIL_GH: 'workflow run' })

      expect(result.status).toBe(1)
      expect(result.stderr).toContain('starting a patch release of Jinkxed/orbit failed: HTTP 401: Bad credentials. The next tick tries again.')
    })
  })

  it('fails with usage, calling nothing, for a command or argument it does not know', async () => {
    const wrong = [['next', 'huge'], ['next', 'patch', '44'], [], ['released', 'now'], ['unused', '0.4.0'], ['due', 'now'], ['tick', 'now'], ['refused', HEAD, 'patch']]

    for (const result of await Promise.all(wrong.map((args) => script(args, tags('v0.3.1'))))) {
      expect(result.status).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain(USAGE)
    }
    expect(cli.calls()).toEqual([])
  })
})
