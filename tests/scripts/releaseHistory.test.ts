// @vitest-environment node
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NO_NOTES, releaseEntries } from '../../scripts/changeNotes.mjs'
import { releaseScripts, releasesGh, workflowStep } from './releaseFixtures'
import { git as gitIn, run } from './run'

const SCRIPT = resolve(__dirname, '../../scripts/release-history.mjs')
const NOTES_SCRIPT = resolve(__dirname, '../../scripts/release-notes.mjs')
const WORKFLOW = readFileSync(resolve(__dirname, '../../.github/workflows/release.yml'), 'utf8')
const GH = releasesGh()

let repo: string
const dirs: string[] = []
const git = (...args: string[]) => gitIn(repo, ...args)
let files = 0
/**
 * One commit on the public mirror, as `worktree.mjs publish` makes it: its message is the ship summary. It changes a
 * file under src/ (or `path`).
 */
async function ship(message: string, { path }: { path?: string } = {}) {
  const file = path ?? `src/change-${++files}.ts`
  mkdirSync(dirname(join(repo, file)), { recursive: true })
  writeFileSync(join(repo, file), `${message}\n`)
  await git('add', file)
  await git('commit', '-q', '-m', message)
}
/** UTC today, the build day release-history.mjs dates the release being built by when it is given none. */
const today = () => new Date().toISOString().slice(0, 10)
/** The build day the cases give, so no date a case reads is the day the suite runs. */
const BUILT = '2026-12-10'

beforeEach(async () => {
  files = 0
  repo = mkdtempSync(join(tmpdir(), 'orbit-release-history-'))
  dirs.push(repo)
  await git('init', '-q', '-b', 'main')
  appendFileSync(
    join(repo, '.git', 'config'),
    '[user]\n\temail = test@example.com\n\tname = Test\n[tag]\n\tgpgSign = false\n[commit]\n\tgpgSign = false\n' +
      '[remote "origin"]\n\turl = https://github.com/Jinkxed/orbit.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
  )
})
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const env = (extra: Record<string, string>) => ({ ...process.env, PATH: `${GH}:${process.env.PATH}`, ...extra })
const history = (args: string[], extra: Record<string, string> = {}, script = SCRIPT) => run(process.execPath, [script, ...args], { cwd: repo, env: env(extra) })
type Release = { version: string; date: string; at?: string; notes: string[] }
/** The history the script prints, which must be one line of JSON; stderr may hold the runtime's own startup lines, never the script's. */
const releases = async (args: string[], extra: Record<string, string> = {}, script = SCRIPT) => {
  const result = await history(args, extra, script)
  expect(result.stderr).not.toContain('release-history:')
  expect(result.status).toBe(0)
  expect(result.stdout).toBe(`${JSON.stringify(JSON.parse(result.stdout))}\n`)
  return (JSON.parse(result.stdout) as { releases: Release[] }).releases
}
const versionsAndNotes = (list: Release[]) => list.map(({ version, notes }) => ({ version, notes }))
/** The bullets (or the one line) of release-notes.mjs's Changes section. */
const bodyNotes = (stdout: string) => {
  const changes = stdout.trim().split('\n\n')[2]!
  return changes.startsWith('- ') ? changes.split('\n').map((line) => line.slice(2)) : [changes]
}

describe('release history', () => {
  it('lists every published release newest first, each dated by the UTC day GitHub published it, the one being built by its build day', async () => {
    await ship('Orbit runs your sessions')
    await git('tag', '-a', 'v0.1.0', '-m', 'Orbit 0.1.0')
    await ship('Search stays at the far right')
    await ship('Tooltips fit their content.  They wrap\nlong names.')
    await git('tag', 'v0.1.1') // a lightweight tag is a release too
    await ship('A bell shows what is new')
    // The stand-in publishes each at 23:30 UTC, a later day in any zone east of UTC: the day is UTC's.
    const released = { RELEASED: 'v0.1.0=2026-12-01 v0.1.1=2026-12-03' }

    expect(await releases(['0.1.2', 'HEAD', BUILT], released)).toEqual([
      { version: '0.1.2', date: BUILT, notes: ['A bell shows what is new'] },
      { version: '0.1.1', date: '2026-12-03', at: '2026-12-03T23:30:00Z', notes: ['Search stays at the far right', 'Tooltips fit their content. They wrap long names.'] },
      { version: '0.1.0', date: '2026-12-01', at: '2026-12-01T23:30:00Z', notes: ['Orbit runs your sessions'] },
    ])
  })

  it('dates the release being built by UTC today when given no build day, and refuses a day that is no date', async () => {
    await ship('Base')
    const before = today()
    const [built] = await releases(['0.1.0', 'HEAD'])
    expect([before, today()]).toContain(built?.date)
    expect(built?.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    expect(built?.at?.slice(0, 10)).toBe(built?.date)

    const bad = await history(['0.1.0', 'HEAD', '12/10/2026'])
    expect(bad.status).toBe(1)
    expect(bad.stdout).toBe('')
    expect(bad.stderr).toContain('release-history: 12/10/2026 is not a YYYY-MM-DD date\n')
  })

  it('leaves out internal and docs-only changes, and gives a release whose notes are all left out the no-notes line as its one note', async () => {
    await ship('First')
    await git('tag', 'v0.1.0')
    await ship('Tests wait on the process\n\nRelease-note: none')
    await ship('The README explains signing', { path: 'README.md' })
    await git('tag', 'v0.1.1')
    await ship('The website has a video', { path: 'docs/site/café.html' })
    await ship('Wide mode for threads')

    expect(await releases(['0.1.2', 'HEAD', BUILT])).toEqual([
      { version: '0.1.2', date: BUILT, notes: ['Wide mode for threads'] },
      { version: '0.1.1', date: '2026-11-01', at: '2026-11-01T23:30:00Z', notes: [NO_NOTES] },
      { version: '0.1.0', date: '2026-11-01', at: '2026-11-01T23:30:00Z', notes: ['First'] },
    ])
  })

  it('counts a draft as no release, and folds a tag that never got one, with no date of its own, into the next release', async () => {
    await ship('Base')
    await git('tag', 'v0.1.9')
    await ship('Its release run was cancelled')
    await git('tag', 'v0.1.10') // only a draft
    await ship('Shipped')
    await git('tag', 'v0.1.11')
    await ship('Not released yet')
    await git('tag', 'v0.1.12') // never got a release either

    const list = await releases(['0.1.13', 'HEAD', BUILT], { RELEASED: 'v0.1.9=2026-11-20 v0.1.11=2026-11-25 nightly', DRAFT: 'v0.1.10' })
    expect(list).toEqual([
      { version: '0.1.13', date: BUILT, notes: ['Not released yet'] },
      { version: '0.1.11', date: '2026-11-25', at: '2026-11-25T23:30:00Z', notes: ['Its release run was cancelled', 'Shipped'] },
      { version: '0.1.9', date: '2026-11-20', at: '2026-11-20T23:30:00Z', notes: ['Base'] },
    ])
  })

  it('stops at the commit being built, and lists its own release once though its tag already exists', async () => {
    await ship('Base')
    await git('tag', 'v0.1.0')
    await ship('In this release')
    const commit = await git('rev-parse', 'HEAD')
    await git('tag', 'v0.1.1')
    await ship('Shipped while the release was building')

    expect(await releases(['0.1.1', commit, BUILT])).toEqual([
      { version: '0.1.1', date: BUILT, notes: ['In this release'] },
      { version: '0.1.0', date: '2026-11-01', at: '2026-11-01T23:30:00Z', notes: ['Base'] },
    ])
  })

  it('gives the release being built the no-notes line when its commit is already released', async () => {
    await ship('Base')
    await git('tag', 'v0.1.0')

    expect(versionsAndNotes(await releases(['0.2.0', 'HEAD']))).toEqual([
      { version: '0.2.0', notes: [NO_NOTES] },
      { version: '0.1.0', notes: ['Base'] },
    ])
  })

  it('lists the whole history as the first release when nothing is released yet', async () => {
    await ship('Initial import')
    await ship('Orbit runs your sessions')

    expect(await releases(['0.1.0', 'HEAD', BUILT])).toEqual([{ version: '0.1.0', date: BUILT, notes: ['Initial import', 'Orbit runs your sessions'] }])
  })

  it('writes no history when the releases cannot be listed', async () => {
    await ship('Base')
    await git('tag', 'v0.1.0')

    const result = await history(['0.1.1', 'HEAD'], { FAIL_GH: '1' })
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('release-history: listing the published releases failed, so no history was written: HTTP 401: Bad credentials\n')
  })

  it("lists each release's notes exactly as its GitHub Release body does", async () => {
    await ship('Base')
    await git('tag', 'v0.1.9')
    await ship('Its release run was cancelled')
    await git('tag', 'v0.1.10')
    await ship('Refactor\n\nRelease-note: none')
    await ship('Shipped.  On two\nlines.')
    await git('tag', 'v0.1.11')
    await ship('Internal\n\nRelease-note: none')
    await git('tag', 'v0.1.12')
    await ship('Being built')
    const released = { RELEASED: 'v0.1.9 v0.1.11 v0.1.12' }

    const all = await releases(['0.1.13', 'HEAD'], released)
    expect(all.map(({ version }) => version)).toEqual(['0.1.13', '0.1.12', '0.1.11', '0.1.9'])
    for (const { version, notes } of all) {
      const args = version === '0.1.13' ? [`v${version}`, version, 'HEAD'] : [`v${version}`]
      const r = await history(args, released, NOTES_SCRIPT)
      expect(r.status).toBe(0)
      expect(bodyNotes(r.stdout)).toEqual(notes)
    }
    expect(all.find(({ version }) => version === '0.1.11')?.notes).toEqual(['Its release run was cancelled', 'Shipped. On two lines.'])
    expect(all.find(({ version }) => version === '0.1.12')?.notes).toEqual([NO_NOTES])
  })

  it("rewrites a commit's note, or leaves it out, by its SHA, in the history and the GitHub Release alike", async () => {
    await ship('Base')
    await git('tag', 'v0.1.0')
    await ship('Wide mode: a button beside Terminal (DEMO-9)')
    const rewritten = await git('rev-parse', 'HEAD')
    await ship('Bump a dependency')
    const suppressed = await git('rev-parse', 'HEAD')
    await ship('Kept as written')
    const scripts = releaseScripts(mkdtempSync(join(tmpdir(), 'orbit-release-scripts-')), { [rewritten]: 'You can widen a thread to fill the window.', [suppressed]: null })
    dirs.push(dirname(scripts))
    const expected = ['You can widen a thread to fill the window.', 'Kept as written']

    expect((await releases(['0.1.1', 'HEAD'], {}, join(scripts, 'release-history.mjs')))[0]?.notes).toEqual(expected)
    const body = await history(['v0.1.1', '0.1.1', 'HEAD'], {}, join(scripts, 'release-notes.mjs'))
    expect(body.status).toBe(0)
    expect(bodyNotes(body.stdout)).toEqual(expected)
    // releaseEntries takes the rewrites to use, the repo's own file by default.
    const end = await git('rev-parse', 'HEAD')
    const entries = releaseEntries({ end, tag: 'v0.1.1', version: '0.1.1', released: null, rewrites: { [suppressed]: 'Dependencies are current.' }, cwd: repo })
    expect(entries.at(-1)?.notes).toEqual(['Wide mode: a button beside Terminal (DEMO-9)', 'Dependencies are current.', 'Kept as written'])
  })

  it('fails when the commit does not exist, and with usage when an argument is missing', async () => {
    await ship('Base')

    const missing = await history(['0.1.1', '0123456789abcdef0123456789abcdef01234567'])
    expect(missing.status).toBe(1)
    expect(missing.stdout).toBe('')
    expect(missing.stderr).toContain('release-history: 0123456789abcdef0123456789abcdef01234567 names no commit in this checkout\n')
    const usage = await history(['0.1.1'])
    expect(usage.status).toBe(1)
    expect(usage.stderr).toContain('release-history: usage: node scripts/release-history.mjs <version> <commit> [date]\n')
  })
})

describe("the release workflow's history step", () => {
  const WRITE = workflowStep(WORKFLOW, 'Write the release history')

  it('comes after the build and before either packaging step, with a token to list the releases', () => {
    const at = (text: string) => {
      const index = WORKFLOW.indexOf(text)
      expect(index, text).toBeGreaterThan(-1)
      return index
    }
    const start = at('- name: Write the release history')
    expect(at('- run: pnpm build')).toBeLessThan(start)
    expect(start).toBeLessThan(at('- name: Package without signing (dry run)'))
    expect(start).toBeLessThan(at('- name: Package, sign and notarize'))
    expect(WORKFLOW.slice(start, at('- name: Package without signing (dry run)'))).toContain('GH_TOKEN: ${{ github.token }}')
  })

  /** Runs the step in `cwd` as a runner does (bash -e), with node (the one running the tests) and the stand-in gh. */
  const runStep = (cwd: string, extra: Record<string, string>) => {
    const node = mkdtempSync(join(tmpdir(), 'orbit-step-node-'))
    dirs.push(node)
    symlinkSync(process.execPath, join(node, 'node'))
    return run('/bin/bash', ['--noprofile', '--norc', '-e', '-c', WRITE], { cwd, env: { ...process.env, PATH: `${GH}:${node}:${process.env.PATH}`, GH_TOKEN: 'token', ...extra } })
  }
  /** The repo as the runner has it after `pnpm build`: the scripts checked out, out/ built. */
  const checkout = () => {
    releaseScripts(repo)
    mkdirSync(join(repo, 'out'))
  }

  it('writes the history, compact, to out/release-notes.json for the commit being built', async () => {
    await ship('Base')
    await git('tag', 'v0.1.0')
    await ship('Wide mode for threads')
    const sha = await git('rev-parse', 'HEAD')
    checkout()

    for (const dryRun of ['false', 'true']) {
      const before = today()
      const result = await runStep(repo, { DRY_RUN: dryRun, VERSION: '0.1.1', SHA: sha })
      expect(result.status).toBe(0)
      const written = readFileSync(join(repo, 'out', 'release-notes.json'), 'utf8')
      // The step gives no build day, so the release being built is dated UTC today.
      const built = [before, today()].find((day) => written.includes(`"date":"${day}"`)) ?? before
      const at = JSON.parse(written).releases[0].at
      expect(new Date(at).toISOString().slice(0, 10)).toBe(built)
      expect(written).toBe(
        `${JSON.stringify({
          releases: [
            { version: '0.1.1', date: built, at, notes: ['Wide mode for threads'] },
            { version: '0.1.0', date: '2026-11-01', at: '2026-11-01T23:30:00Z', notes: ['Base'] },
          ],
        })}\n`,
      )
    }
  })

  it('fails the build when the releases cannot be listed', async () => {
    await ship('Base')
    checkout()

    const result = await runStep(repo, { DRY_RUN: 'false', VERSION: '0.1.1', SHA: await git('rev-parse', 'HEAD'), FAIL_GH: '1' })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('release-history: listing the published releases failed')
  })

  it('skips, saying so, for a dry run of a ref from before the history, and fails a release without the script', async () => {
    await ship('Base')
    mkdirSync(join(repo, 'out'))
    const sha = await git('rev-parse', 'HEAD')

    const dry = await runStep(repo, { DRY_RUN: 'true', VERSION: '0.0.0-dryrun', SHA: sha })
    expect(dry.status).toBe(0)
    expect(dry.stdout).toContain('::notice::this ref has no scripts/release-history.mjs, so its app carries no release history')
    expect(existsSync(join(repo, 'out', 'release-notes.json'))).toBe(false)
    const release = await runStep(repo, { DRY_RUN: 'false', VERSION: '0.1.0', SHA: sha })
    expect(release.status).not.toBe(0)
  })
})
