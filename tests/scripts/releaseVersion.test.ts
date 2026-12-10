// @vitest-environment node
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { activeRelease, BUMPS, docsOnly, failedInAStep, failedReleases, highestVersion, isVersionTag, raise, releasedAt } from '../../scripts/versioning.mjs'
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

  it("counts a run as a build failure only when a job of the release itself failed in a step, never the tick it starts", () => {
    const job = (name: string, conclusion: string, steps: number) => ({ name, conclusion, steps })
    expect(failedInAStep([job('plan', 'success', 6), job('mac', 'failure', 12), job('tick', 'success', 1)])).toBe(true)
    expect(failedInAStep([job('plan', 'failure', 2), job('mac', 'skipped', 0), job('tick', 'success', 1)])).toBe(true)
    // No macOS runner: the mac job is cancelled with no steps, and the tick job started the next tick.
    expect(failedInAStep([job('plan', 'success', 6), job('mac', 'cancelled', 0), job('tick', 'success', 1)])).toBe(false)
    expect(failedInAStep([job('plan', 'success', 6), job('mac', 'failure', 0)])).toBe(false)
    // Starting the tick failed (a GitHub error), after a build that never got a runner: no build failed.
    expect(failedInAStep([job('plan', 'success', 6), job('mac', 'cancelled', 0), job('tick', 'failure', 1)])).toBe(false)
    expect(failedInAStep([])).toBe(false)
  })
})

describe('the release tick workflow', () => {
  const TICK = readFileSync(resolve(__dirname, '../../.github/workflows/release-tick.yml'), 'utf8')

  it("starts nothing in a repo without every secret a release needs: the same check as the release's plan", () => {
    const secrets = ['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_API_KEY_P8', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']
    expect(/CAN_RELEASE: \$\{\{ (.+) \}\}/.exec(TICK)?.[1]).toBe(secrets.map((s) => `secrets.${s} != ''`).join(' && '))
    for (const s of secrets) expect(WORKFLOW).toContain(`secrets.${s} != ''`)
    expect(TICK.indexOf('if [[ "$CAN_RELEASE" != "true" ]]')).toBeLessThan(TICK.indexOf('node scripts/release-version.mjs tick && exit 0'))
  })

  it('runs on every push to main, not on the schedule alone, which GitHub never fired here (TOOL-308)', () => {
    const on = /\non:(\n[\s\S]*?)\n\n/.exec(TICK)?.[1] ?? ''
    expect(on).toMatch(/\n  push:\n    branches: \[main\]\n/)
    expect(on).toMatch(/\n  schedule:\n    - cron: /)
    expect(on).toMatch(/\n  workflow_dispatch:\n    inputs:\n      after:\n/)
  })

  it('is started by every release run that ends, except a dry run or one cancelled by hand, with that run to wait for', () => {
    const job = /\n  tick:(\n[\s\S]*)$/.exec(WORKFLOW)?.[1] ?? ''
    expect(job).toContain('\n    needs: [plan, mac]\n')
    const condition = /\n    if: \$\{\{ (.+) \}\}\n/.exec(job)?.[1]
    expect(condition).toBeDefined()
    // With a status function in it, the job runs whatever plan and mac did (failed, skipped, or a mac job that never got
    // a runner, which fails the run), and is skipped only when someone cancelled the run.
    const runs = (cancelled: boolean, dry_run: boolean) => Boolean(new Function('cancelled', 'inputs', `return ${condition}`)(() => cancelled, { dry_run }))
    expect(condition).toMatch(/\bcancelled\(\)/)
    expect([runs(false, false), runs(true, false), runs(false, true)]).toEqual([true, false, false])
    expect(job).toContain('gh workflow run release-tick.yml -R "$GITHUB_REPOSITORY" -f after="$GITHUB_RUN_ID"')
    // failedInAStep leaves this job out by the name GitHub gives it: its id, since it has no name of its own.
    expect(job).not.toMatch(/\n    name:/)
    expect(failedInAStep([{ name: 'tick', conclusion: 'failure', steps: 1 }])).toBe(false)
  })

  it('waits in a job of its own, only when a release started it, then decides one tick at a time', () => {
    const wait = /\n  wait:\n([\s\S]*?)\n\n  [#a-z]/.exec(TICK)?.[1] ?? ''
    expect(wait).toMatch(/^    if: \$\{\{ inputs\.after \}\}/)
    expect(wait).not.toContain('concurrency:')
    // The id reaches the shell through env, never pasted into the script.
    expect(wait).toContain('AFTER: ${{ inputs.after }}')
    const tick = /\n  tick:(\n[\s\S]*)$/.exec(TICK)?.[1] ?? ''
    expect(tick).toContain('\n    needs: wait\n')
    expect(tick).toContain('\n    concurrency:\n      group: release-tick\n      cancel-in-progress: false\n')
    expect(TICK).not.toMatch(/\nconcurrency:/) // no workflow-wide group: a waiting tick holds no place in the queue
    // The tick runs when wait was skipped (every tick not started by a release's end) or passed, never after it failed.
    const condition = /\n    if: \$\{\{ (.+?) \}\}/.exec(tick)?.[1]
    expect(condition).toBeDefined()
    const runs = (wait: 'success' | 'skipped' | 'failure' | 'cancelled') =>
      Boolean(new Function('failure', 'cancelled', `return ${condition}`)(() => wait === 'failure', () => wait === 'cancelled'))
    expect([runs('skipped'), runs('success'), runs('failure'), runs('cancelled')]).toEqual([true, true, false, false])
  })

  describe('its scripts, run as GitHub runs them', () => {
    let cli: ReturnType<typeof standIns>
    beforeEach(() => {
      cli = standIns('orbit-release-tick-')
      // gh and node answer, call by call, with the words of their SEQ (the last word for every call after): `fail`
      // fails, anything else is printed. sleep returns at once.
      const answer = (tool: string, seq: string) =>
        [`n=$(grep -c "^${tool} " "$STANDIN_LOG")`, `s=$(echo "$${seq}" | awk -v n="$n" '{ print (n <= NF ? $n : $NF) }')`, '[ "$s" = fail ] && { echo "HTTP 502: Bad gateway" >&2; exit 1; }', 'echo "$s"'].join('\n')
      cli.tool('gh', answer('gh', 'GH_SEQ'))
      cli.tool('node', answer('node', 'NODE_SEQ'))
      cli.tool('sleep', 'true')
    })
    afterEach(() => cli.remove())

    /** The `run: |` script of the step named `name` in `workflow`, unindented. */
    const script = (workflow: string, name: string) => {
      const block = new RegExp(`\\n( +)- name: ${name}\\n[\\s\\S]*?\\n +run: \\|\\n((?:\\1    .*\\n|\\n)+)`).exec(workflow)
      expect(block).not.toBeNull()
      return block![2].replace(new RegExp(`^${block![1]}    `, 'gm'), '')
    }
    const WAIT = script(TICK, 'Wait for the release run that started this tick to end')
    const DECIDE = script(TICK, 'Start a patch release when one is due')
    const START = script(WORKFLOW, 'Start the release tick')
    const env = { GITHUB_REPOSITORY: 'Jinkxed/orbit', AFTER: '47900778486', GITHUB_RUN_ID: '47900778486', CAN_RELEASE: 'true' }
    const calls = (tool: string) => cli.calls().filter((c) => c.startsWith(`${tool} `))

    const fails = (n: number) => Array(n).fill('fail').join(' ')

    it('waits until the release run reads completed, riding out up to two minutes of failed reads at a time', async () => {
      // 23 failed reads in a row twice, each run ended by a good read: the count starts over after each.
      const result = await cli.bash(WAIT, { ...env, GH_SEQ: `in_progress ${fails(23)} in_progress ${fails(23)} completed` })

      expect(result.status).toBe(0)
      expect(calls('gh')).toHaveLength(49)
      expect(calls('gh')[0]).toBe('gh api repos/Jinkxed/orbit/actions/runs/47900778486 --jq .status')
    })

    it('fails, saying so, after 24 failed reads in a row (two minutes), instead of waiting out the job', async () => {
      const result = await cli.bash(WAIT, { ...env, GH_SEQ: 'in_progress fail' })

      expect(result.status).toBe(1)
      expect(calls('gh')).toHaveLength(25)
      expect(result.stdout).toContain('::error::reading run 47900778486 failed for two minutes, so this tick decides nothing')
    })

    it('refuses an id that is not a run id, reading nothing', async () => {
      const result = await cli.bash(WAIT, { ...env, AFTER: '1; echo pwned', GH_SEQ: 'completed' })

      expect(result.status).toBe(1)
      expect(result.stdout).toContain('::error::after is not a run id: 1; echo pwned')
      expect(result.stdout).not.toContain('\npwned')
      expect(calls('gh')).toHaveLength(0)
    })

    it('tries a failed decision again, up to three times', async () => {
      const again = await cli.bash(DECIDE, { ...env, NODE_SEQ: 'fail fail ok' })
      expect(again.status).toBe(0)
      expect(calls('node')).toEqual(Array(3).fill('node scripts/release-version.mjs tick'))
    })

    it('gives up on the decision after three failures, failing the tick', async () => {
      const result = await cli.bash(DECIDE, { ...env, NODE_SEQ: 'fail' })

      expect(result.status).toBe(1)
      expect(calls('node')).toHaveLength(3)
      expect(calls('sleep')).toEqual(['sleep 30', 'sleep 30']) // between attempts, never after the last
    })

    it('decides nothing in a repo without the release secrets', async () => {
      const result = await cli.bash(DECIDE, { ...env, CAN_RELEASE: 'false', NODE_SEQ: 'ok' })

      expect(result.status).toBe(0)
      expect(calls('node')).toHaveLength(0)
    })

    it("tries starting the tick from a release's end again, up to three times", async () => {
      const result = await cli.bash(START, { ...env, GH_SEQ: 'fail fail ok' })

      expect(result.status).toBe(0)
      expect(calls('gh')).toEqual(Array(3).fill('gh workflow run release-tick.yml -R Jinkxed/orbit -f after=47900778486'))
    })

    it("fails the release run's last job when the tick cannot be started three times", async () => {
      const result = await cli.bash(START, { ...env, GH_SEQ: 'fail' })

      expect(result.status).toBe(1)
      expect(calls('gh')).toHaveLength(3)
      expect(calls('sleep')).toEqual(['sleep 10', 'sleep 10'])
    })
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
    // tags in RELEASED (as `<tag>\t<draft>\t<published_at>` lines, with a draft of DRAFT, v0.0.1 when unset, which is
    // no release), the Release workflow's runs are RUNS (as its --jq prints them), run N's jobs are JOBS_N (as its --jq prints them,
    // none when unset), and the files changed between two commits are FILES. A call whose arguments contain FAIL_GH fails.
    cli.tool(
      'gh',
      [
        'if [ -n "$FAIL_GH" ]; then case "$*" in *"$FAIL_GH"*) echo "HTTP 401: Bad credentials" >&2; exit 1 ;; esac; fi',
        'case "$*" in',
        '  *"/tags?"*) printf "%s\\n" "$TAGS" ;;',
        '  *"/git/ref/heads/main"*) echo "$HEAD_SHA" ;;',
        `  *"/releases?"*) for t in $RELEASED; do printf '%s\\tfalse\\t2026-11-01T15:00:00Z\\n' "$t"; done; printf '%s\\ttrue\\t\\n' "\${DRAFT:-v0.0.1}" ;;`,
        '  *"/actions/workflows/release.yml/runs"*) echo "${RUNS:-[]}" ;;',
        '  *"/compare/"*) printf "%s\\n" "$FILES" ;;',
        '  *"/actions/runs/"*"/jobs"*) id=$(echo "$*" | sed -n "s#.*/actions/runs/\\([0-9]*\\)/jobs.*#\\1#p"); printenv "JOBS_$id" || echo "[]" ;;',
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
      expect(calls('gh').map((c) => c.split(' ').slice(0, 5).join(' '))).toEqual([
        'gh api repos/Jinkxed/orbit/git/ref/heads/main --jq .object.sha',
        'gh api --paginate repos/Jinkxed/orbit/tags?per_page=100 --jq',
        // Each release as its tag and draft flag only (not its body and assets), drafts dropped by the script.
        'gh api --paginate repos/Jinkxed/orbit/releases?per_page=100 --jq',
      ])
      // The lines the stand-in prints are the ones this projection prints.
      expect(calls('gh')).toContain('gh api --paginate repos/Jinkxed/orbit/releases?per_page=100 --jq .[] | [.tag_name, (.draft | tostring), (.published_at // "")] | @tsv')
    })

    it("prints nothing when the head's tag has only a draft release, which is not published yet", async () => {
      const result = await script(['released'], { ...tags('v0.3.0', ['v0.3.1', HEAD]), HEAD_SHA: HEAD, RELEASED: 'v0.3.0', DRAFT: 'v0.3.1' })

      expect(result.status).toBe(0)
      expect(result.stdout).toBe('')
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
        script(['released'], { ...state, FAIL_GH: '/releases?' }),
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

    it("is due when main's head has only a draft release, which is not published yet", async () => {
      const result = await script(['due'], { ...moved, ...tags('v0.3.0', ['v0.3.1', HEAD]), RELEASED: 'v0.3.0', DRAFT: 'v0.3.1', ...runs() })

      expect(result.status).toBe(0)
      expect(result.stdout).toBe(`${HEAD}\n`)
      expect(result.stderr).toContain("main's head is not released (the last release is v0.3.0): a patch release is due")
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
      const built = (mac: { conclusion: string; steps: number }) => JSON.stringify([{ name: 'plan', conclusion: 'success', steps: 6 }, { name: 'mac', ...mac }, { name: 'tick', conclusion: 'success', steps: 1 }])
      const broke = built({ conclusion: 'failure', steps: 12 })
      const noRunner = built({ conclusion: 'cancelled', steps: 0 })
      const jobs = { JOBS_1: broke, JOBS_2: noRunner, JOBS_3: broke, JOBS_4: broke } // run 2 never got a runner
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
      const reads = ['/runs?', 'heads/main', '/tags?', '/releases?', '/jobs', '/compare/']
      const results = await Promise.all(reads.map((read) => script(['tick'], { ...failing, FAIL_GH: read })))

      for (const result of results) {
        expect(result.status).toBe(1)
        expect(result.stdout).toBe('')
        expect(result.stderr).toContain('could not tell whether a release of Jinkxed/orbit is due, so none was started: HTTP 401: Bad credentials')
      }
      expect(started()).toEqual([])
    })

    it('a start that fails fails the tick, saying the tick tries again', async () => {
      const result = await script(['tick'], { ...moved, FAIL_GH: 'workflow run' })

      expect(result.status).toBe(1)
      expect(result.stderr).toContain('starting a patch release of Jinkxed/orbit failed: HTTP 401: Bad credentials. The tick tries again.')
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
