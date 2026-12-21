// @vitest-environment node
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitReading } from '../../../src/main/git/probe'
import {
  GIT_ACTIVE_MS,
  GIT_IDLE_GAP_MS,
  GIT_NOT_REPO_GAP_MS,
  GIT_PROBE_GAP_MS,
  GIT_RECENT_MS,
  GitProgressPoller,
  type GitProgressDeps,
  folderExists,
  gitDataMayBeTouched,
} from '../../../src/main/git/progress'
import { guardedFolderOf } from '../../../src/shared/folderAccess'
import { setBackgroundAccess } from '../../../src/main/backgroundAccess'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { type StoredGit, forgetGitProgress, markGitGone, pruneGitProgress, storedGit, writeGitProgress } from '../../../src/main/store/gitProgress'
import { commitIn, git, repoTemplate, tempRepo } from './repo'

// The real-git cases' repository, made while the file loads rather than inside the first case's hook.
await repoTemplate('feat')

const SHA = 'abcdef0123456789abcdef0123456789abcdef01'
const reading = (over: Partial<GitReading> = {}): GitReading => ({
  branch: 'feat',
  headSha: SHA,
  state: 'committed',
  changed: 0,
  ahead: 1,
  base: 'main',
  commonDir: '/repo/.git',
  toplevel: '/repo/wt',
  ...over,
})

/**
 * A poller over an in-memory store, with every seam faked. Each folder's sessions were last active at `activity`
 * (default: the start time, so recent), or `activityAgo` ms before the start.
 */
function setup(
  opts: {
    folders?: string[]
    activityAgo?: Record<string, number>
    missing?: string[]
    rows?: Record<string, StoredGit>
    probe?: (f: string) => Promise<GitReading | null>
    /** Which paths background work may touch (setBackgroundAccess); default every one. */
    mayTouch?: (f: string) => boolean
  } = {},
) {
  const start = 1_000_000_000
  let clock = start
  const rows = new Map(Object.entries(opts.rows ?? {}))
  const missing = new Set(opts.missing)
  const deps = {
    folders: vi.fn((_since: number) => (opts.folders ?? ['/a']).map((folder) => ({ folder, activity: start - (opts.activityAgo?.[folder] ?? 0) }))),
    stored: vi.fn((f: string) => rows.get(f) ?? null),
    write: vi.fn((f: string, r: GitReading) => {
      const before = JSON.stringify(rows.get(f))
      rows.set(f, { ...r, gone: false })
      return before !== JSON.stringify(rows.get(f))
    }),
    markGone: vi.fn((f: string, merged: boolean) => {
      const row = rows.get(f)
      if (!row || row.gone) return false
      rows.set(f, { ...row, gone: true, state: merged ? 'merged' : row.state })
      return true
    }),
    forget: vi.fn((f: string) => rows.delete(f)),
    prune: vi.fn((listed: string[], removed: Set<string>) => {
      for (const [f, row] of rows) if (!row.gone && !listed.includes(f) && rows.delete(f)) removed.add(f)
      return removed.size > 0
    }),
    probe: vi.fn(opts.probe ?? (async (_f: string) => reading())),
    landed: vi.fn(async (_c: string, _s: string, _b: string) => true),
    exists: vi.fn(async (f: string) => !missing.has(f)),
    now: () => clock,
    log: vi.fn(),
  } satisfies GitProgressDeps
  if (opts.mayTouch) setBackgroundAccess(opts.mayTouch)
  const onChange = vi.fn()
  const poller = new GitProgressPoller(onChange, deps)
  return { poller, deps, onChange, rows, missing, advance: (ms: number) => (clock += ms), now: () => clock }
}

describe('GitProgressPoller', () => {
  it('asks for the folders of the last 30 days and stores each reading, calling onChange once for the pass', async () => {
    const { poller, deps, onChange, rows, now } = setup({ folders: ['/a', '/b'] })
    expect(await poller.refreshNow()).toBe(true)
    expect(deps.folders).toHaveBeenCalledWith(now() - GIT_ACTIVE_MS)
    expect(deps.probe.mock.calls.map(([f]) => f)).toEqual(['/a', '/b'])
    expect(rows.get('/b')).toEqual({ ...reading(), gone: false })
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('a folder that leaves the listing loses its row and the pass calls onChange; a gone one keeps its row', async () => {
    const { poller, deps, onChange, rows, advance } = setup({
      folders: ['/a'],
      rows: { '/stale': { ...reading(), gone: false }, '/removed': { ...reading(), gone: true } },
    })
    await poller.refreshNow()
    expect(deps.prune).toHaveBeenCalledWith(['/a'], expect.any(Set))
    expect(onChange).toHaveBeenCalledWith(new Set(['/a', '/stale']))
    expect([...rows.keys()].sort()).toEqual(['/a', '/removed'])
    expect(onChange).toHaveBeenCalledTimes(1)
    // Nothing left to prune and nothing changed: no second onChange.
    advance(GIT_PROBE_GAP_MS)
    expect(await poller.refreshNow()).toBe(false)
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('never checks nor reads a folder it may not touch, keeps its row, waits out its gap, and reads it right after a grant', async () => {
    let granted = false
    const { poller, deps, rows, advance } = setup({
      folders: ['/home/Documents/app', '/work/app'],
      rows: { '/home/Documents/app': { ...reading(), gone: false } },
      mayTouch: (f) => granted || !f.startsWith('/home/Documents'),
    })
    await poller.refreshNow()
    expect(deps.exists.mock.calls.map(([f]) => f)).toEqual(['/work/app'])
    expect(deps.probe.mock.calls.map(([f]) => f)).toEqual(['/work/app'])
    // Still listed: its row is not pruned.
    expect(deps.prune).toHaveBeenCalledWith(['/home/Documents/app', '/work/app'], expect.any(Set))
    expect(rows.has('/home/Documents/app')).toBe(true)
    // Allowed a moment later with no grant told: it waits out its gap like any folder.
    granted = true
    advance(1)
    await poller.refreshNow()
    expect(deps.probe.mock.calls.map(([f]) => f)).toEqual(['/work/app'])
    // A grant (still well within the gap): read on the next pass.
    poller.accessGranted()
    advance(1)
    await poller.refreshNow()
    expect(deps.exists.mock.calls.map(([f]) => f)).toEqual(['/work/app', '/home/Documents/app'])
    expect(deps.probe.mock.calls.map(([f]) => f)).toEqual(['/work/app', '/home/Documents/app'])
  })

  it('a grant during a pass that already held a folder back reads it in a pass right after', async () => {
    let granted = false
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const { poller, deps } = setup({
      folders: ['/home/Documents/app', '/work/app'],
      mayTouch: (f) => granted || !f.startsWith('/home/Documents'),
      probe: async () => (await gate, reading()),
    })
    const pass = poller.refreshNow()
    await vi.waitFor(() => expect(deps.probe).toHaveBeenCalledWith('/work/app'))
    // The guarded folder was held back already; the grant comes while /work/app's read is still under way.
    granted = true
    const after = poller.accessGranted()
    release()
    await pass
    await after
    expect(deps.probe.mock.calls.map(([f]) => f)).toEqual(['/work/app', '/home/Documents/app'])
  })

  it('follows where sessions work before listing their folders, so a session that moved is read there in the same pass', async () => {
    let at = '/repo'
    const { deps, now } = setup()
    deps.folders.mockImplementation(() => [{ folder: at, activity: now() }])
    const follow = vi.fn(async (_since: number, _stopped: () => boolean) => {
      at = '/repo/.claude/worktrees/feat'
      return true
    })
    const moved = new GitProgressPoller(vi.fn(), { ...deps, follow })
    await moved.refreshNow()
    expect(follow).toHaveBeenCalledWith(now() - GIT_ACTIVE_MS, expect.any(Function))
    expect(deps.probe.mock.calls.map(([f]) => f)).toEqual(['/repo/.claude/worktrees/feat'])
    // Its stop check is the poller's dispose.
    const stopped = follow.mock.calls[0]![1]
    expect(stopped()).toBe(false)
    moved.dispose()
    expect(stopped()).toBe(true)
  })

  it('a session that moved changes the pass even when no git row did, so its card shows the folder it moved to', async () => {
    const { deps, advance } = setup()
    const onChange = vi.fn()
    const follow = vi.fn(async (_since: number) => true)
    const poller = new GitProgressPoller(onChange, { ...deps, follow })
    await poller.refreshNow()
    advance(GIT_PROBE_GAP_MS)
    expect(await poller.refreshNow()).toBe(true)
    expect(onChange).toHaveBeenCalledTimes(2)
    follow.mockResolvedValue(false)
    advance(GIT_PROBE_GAP_MS)
    expect(await poller.refreshNow()).toBe(false)
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('a reading that changes nothing calls no onChange', async () => {
    const { poller, onChange, advance } = setup()
    await poller.refreshNow()
    advance(GIT_PROBE_GAP_MS)
    expect(await poller.refreshNow()).toBe(false)
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('reads a folder active within the hour at most once per 15 s', async () => {
    const { poller, deps, advance } = setup({ activityAgo: { '/a': GIT_RECENT_MS - GIT_PROBE_GAP_MS } })
    await poller.refreshNow()
    advance(GIT_PROBE_GAP_MS - 1)
    await poller.refreshNow()
    expect(deps.probe).toHaveBeenCalledTimes(1)
    advance(1)
    await poller.refreshNow()
    expect(deps.probe).toHaveBeenCalledTimes(2)
  })

  it('reads a folder idle for over an hour at most once per 5 minutes, while a recent one is read every 15 s', async () => {
    const { poller, deps, advance } = setup({ folders: ['/recent', '/old'], activityAgo: { '/old': GIT_RECENT_MS + 1 } })
    const probed = () => deps.probe.mock.calls.map(([f]) => f)
    await poller.refreshNow()
    expect(probed()).toEqual(['/recent', '/old'])
    for (let waited = GIT_PROBE_GAP_MS; waited < GIT_IDLE_GAP_MS; waited += GIT_PROBE_GAP_MS) {
      advance(GIT_PROBE_GAP_MS)
      await poller.refreshNow()
    }
    // Every 15 s for the recent one (the start, then 19 more before 5 minutes), never again for the old one.
    expect(probed().filter((f) => f === '/old')).toHaveLength(1)
    expect(probed().filter((f) => f === '/recent')).toHaveLength(GIT_IDLE_GAP_MS / GIT_PROBE_GAP_MS)
    advance(GIT_PROBE_GAP_MS)
    await poller.refreshNow()
    expect(probed().filter((f) => f === '/old')).toHaveLength(2)
  })

  it('reads a folder in no repository again only after 10 minutes, and forgets its row (one never at a commit) once', async () => {
    const { poller, deps, advance } = setup({ rows: { '/a': { ...reading({ headSha: null }), gone: false } }, probe: async () => null })
    expect(await poller.refreshNow()).toBe(true)
    expect(deps.forget).toHaveBeenCalledTimes(1)
    for (let waited = 0; waited < GIT_NOT_REPO_GAP_MS - GIT_PROBE_GAP_MS; waited += GIT_PROBE_GAP_MS) {
      advance(GIT_PROBE_GAP_MS)
      expect(await poller.refreshNow()).toBe(false)
    }
    expect(deps.probe).toHaveBeenCalledTimes(1)
    advance(GIT_PROBE_GAP_MS)
    expect(await poller.refreshNow()).toBe(false)
    expect(deps.probe).toHaveBeenCalledTimes(2)
    // Still in no repository: no row to drop again.
    expect(deps.forget).toHaveBeenCalledTimes(1)
  })

  it('a folder found in a repository again is read on the recent cadence and stored', async () => {
    let inRepo = false
    const { poller, deps, rows, advance } = setup({ probe: async () => (inRepo ? reading() : null) })
    await poller.refreshNow()
    inRepo = true
    advance(GIT_NOT_REPO_GAP_MS)
    expect(await poller.refreshNow()).toBe(true)
    expect(rows.get('/a')).toEqual({ ...reading(), gone: false })
    advance(GIT_PROBE_GAP_MS)
    await poller.refreshNow()
    expect(deps.probe).toHaveBeenCalledTimes(3)
  })

  it('forgets when it visited a folder no longer listed, so one listed again is due at once', async () => {
    const listed = { now: ['/a'] }
    const { poller, deps } = setup()
    deps.folders.mockImplementation(() => listed.now.map((folder) => ({ folder, activity: 1_000_000_000 })))
    await poller.refreshNow()
    listed.now = []
    await poller.refreshNow()
    listed.now = ['/a']
    await poller.refreshNow()
    expect(deps.probe).toHaveBeenCalledTimes(2)
  })

  it('is single-flight: a call while a pass runs gets that pass', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const { poller, deps } = setup({ probe: async () => (await gate, reading()) })
    const first = poller.refreshNow()
    const second = poller.refreshNow()
    expect(second).toBe(first)
    release()
    expect(await first).toBe(true)
    expect(deps.probe).toHaveBeenCalledTimes(1)
    expect(deps.folders).toHaveBeenCalledTimes(1)
  })

  it('reads at most four folders at once', async () => {
    let running = 0
    let most = 0
    const { poller } = setup({
      folders: ['/1', '/2', '/3', '/4', '/5', '/6', '/7'],
      probe: async () => {
        most = Math.max(most, ++running)
        await new Promise((r) => setTimeout(r, 5))
        running--
        return reading()
      },
    })
    await poller.refreshNow()
    expect(most).toBe(4)
  })

  it('a gone folder not yet merged is checked once against its base, marked gone and merged, and never read again', async () => {
    const { poller, deps, onChange, rows, advance } = setup({ missing: ['/a'], rows: { '/a': { ...reading(), gone: false } } })
    expect(await poller.refreshNow()).toBe(true)
    expect(deps.landed).toHaveBeenCalledWith('/repo/.git', SHA, 'main')
    expect(rows.get('/a')).toMatchObject({ state: 'merged', gone: true })
    expect(onChange).toHaveBeenCalledTimes(1)
    advance(GIT_PROBE_GAP_MS)
    expect(await poller.refreshNow()).toBe(false)
    expect(deps.landed).toHaveBeenCalledTimes(1)
    expect(deps.markGone).toHaveBeenCalledTimes(1)
    expect(deps.probe).not.toHaveBeenCalled()
  })

  it('a gone folder whose work is not on the base keeps its last state, marked gone', async () => {
    const { poller, deps, rows } = setup({ missing: ['/a'], rows: { '/a': { ...reading(), gone: false } } })
    deps.landed.mockResolvedValueOnce(false)
    await poller.refreshNow()
    expect(rows.get('/a')).toMatchObject({ state: 'committed', gone: true })
  })

  it('a gone folder already merged is marked gone without a check', async () => {
    const { poller, deps, rows } = setup({ missing: ['/a'], rows: { '/a': { ...reading({ state: 'merged' }), gone: false } } })
    await poller.refreshNow()
    expect(deps.landed).not.toHaveBeenCalled()
    expect(deps.markGone).toHaveBeenCalledWith('/a', false)
    expect(rows.get('/a')).toMatchObject({ state: 'merged', gone: true })
  })

  it('a failed check after removal is logged and the folder still marked gone, its state kept', async () => {
    const { poller, deps, rows } = setup({ missing: ['/a'], rows: { '/a': { ...reading(), gone: false } } })
    deps.landed.mockRejectedValueOnce(new Error('no repo'))
    expect(await poller.refreshNow()).toBe(true)
    expect(rows.get('/a')).toMatchObject({ state: 'committed', gone: true })
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('no repo'))
  })

  it('a missing folder never read does nothing', async () => {
    const { poller, deps, onChange } = setup({ missing: ['/a'] })
    expect(await poller.refreshNow()).toBe(false)
    expect(deps.probe).not.toHaveBeenCalled()
    expect(deps.markGone).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('a folder now in no repository, last read with no commit, is forgotten', async () => {
    const { poller, deps, rows, onChange } = setup({ rows: { '/a': { ...reading({ headSha: null }), gone: false } }, probe: async () => null })
    expect(await poller.refreshNow()).toBe(true)
    expect(deps.forget).toHaveBeenCalledWith('/a')
    expect(deps.markGone).not.toHaveBeenCalled()
    expect(rows.has('/a')).toBe(false)
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('a folder in no repository with no row goes the forget path, changing nothing', async () => {
    const { poller, deps, rows } = setup({ probe: async () => null })
    expect(await poller.refreshNow()).toBe(false)
    expect(deps.forget).toHaveBeenCalledWith('/a')
    expect(deps.markGone).not.toHaveBeenCalled()
    expect(rows.size).toBe(0)
  })

  it('a folder last read at a commit and in no repository now (its .git went first) is marked gone, not forgotten', async () => {
    const { poller, deps, rows } = setup({ rows: { '/a': { ...reading(), gone: false } }, probe: async () => null })
    expect(await poller.refreshNow()).toBe(true)
    expect(deps.forget).not.toHaveBeenCalled()
    expect(deps.landed).toHaveBeenCalledWith('/repo/.git', SHA, 'main')
    expect(rows.get('/a')).toEqual({ ...reading({ state: 'merged' }), gone: true })
  })

  it('a folder read in another worktree root mid-removal is marked gone, not stored as the outer repository', async () => {
    const outer = reading({ branch: 'main', state: 'clean', ahead: 0, toplevel: '/repo' })
    const { poller, deps, rows } = setup({ rows: { '/a': { ...reading(), gone: false } }, probe: async () => outer })
    expect(await poller.refreshNow()).toBe(true)
    expect(deps.write).not.toHaveBeenCalled()
    expect(deps.landed).toHaveBeenCalledWith('/repo/.git', SHA, 'main')
    expect(rows.get('/a')).toEqual({ ...reading({ state: 'merged' }), gone: true })
  })

  it.each([
    ['a deeper one (a repository made inside the folder)', { stored: '/repo', read: '/repo/wt' }],
    ['an unrelated one', { stored: '/repo/wt', read: '/elsewhere' }],
  ])('a folder whose worktree root moved to %s is stored as read', async (_move, { stored, read }) => {
    const { poller, deps, rows } = setup({ rows: { '/a': { ...reading({ toplevel: stored }), gone: false } }, probe: async () => reading({ toplevel: read, branch: 'main' }) })
    expect(await poller.refreshNow()).toBe(true)
    expect(deps.markGone).not.toHaveBeenCalled()
    expect(rows.get('/a')).toEqual({ ...reading({ toplevel: read, branch: 'main' }), gone: false })
  })

  it('a gone folder read in its own worktree root again is stored as read, no longer gone', async () => {
    const { poller, rows, missing, advance } = setup({ rows: { '/a': { ...reading(), gone: false } } })
    missing.add('/a')
    await poller.refreshNow()
    expect(rows.get('/a')?.gone).toBe(true)
    missing.delete('/a')
    advance(GIT_PROBE_GAP_MS)
    expect(await poller.refreshNow()).toBe(true)
    expect(rows.get('/a')).toEqual({ ...reading(), gone: false })
  })

  it('a failed read is logged and changes nothing, its row kept as stored; the other folders still store', async () => {
    const stored: StoredGit = { ...reading({ state: 'uncommitted', changed: 2 }), gone: false }
    const { poller, deps, rows } = setup({
      folders: ['/bad', '/good'],
      rows: { '/bad': stored },
      probe: async (f) => {
        if (f === '/bad') throw new Error('git status failed: timed out')
        return reading()
      },
    })
    expect(await poller.refreshNow()).toBe(true)
    expect(rows.get('/bad')).toEqual(stored)
    expect(deps.forget).not.toHaveBeenCalled()
    expect(deps.markGone).not.toHaveBeenCalled()
    expect(rows.has('/good')).toBe(true)
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('/bad'))
  })

  it('a folder whose existence cannot be told (refused access) is a failed read: row kept, logged once', async () => {
    const stored: StoredGit = { ...reading(), gone: false }
    const { poller, deps, rows, advance } = setup({ rows: { '/a': stored } })
    deps.exists.mockRejectedValue(Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }))
    expect(await poller.refreshNow()).toBe(false)
    advance(GIT_PROBE_GAP_MS)
    expect(await poller.refreshNow()).toBe(false)
    expect(deps.exists).toHaveBeenCalledTimes(2)
    expect(rows.get('/a')).toEqual(stored)
    expect(deps.probe).not.toHaveBeenCalled()
    expect(deps.markGone).not.toHaveBeenCalled()
    expect(deps.forget).not.toHaveBeenCalled()
    expect(deps.log).toHaveBeenCalledTimes(1)
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('EPERM'))
  })

  it.each([
    ['forgetting a row with no head', { headSha: null }, 'forget'],
    ['marking a row at a commit gone', {}, 'markGone'],
  ] as const)('a folder in no repository whose store throws on %s is dealt with again on the next pass', async (_what, over, op) => {
    const { poller, deps, rows, advance } = setup({ rows: { '/a': { ...reading(over), gone: false } }, probe: async () => null })
    deps[op].mockImplementationOnce(() => {
      throw new Error('database is locked')
    })
    await expect(poller.refreshNow()).rejects.toThrow('database is locked')
    advance(GIT_PROBE_GAP_MS)
    expect(await poller.refreshNow()).toBe(true)
    expect(deps[op]).toHaveBeenCalledTimes(2)
    if (op === 'forget') expect(rows.has('/a')).toBe(false)
    else expect(rows.get('/a')?.gone).toBe(true)
  })

  it('a store that throws rejects the pass, and the next call runs a fresh one', async () => {
    const { poller, deps, rows, advance } = setup()
    deps.write.mockImplementationOnce(() => {
      throw new Error('database is locked')
    })
    await expect(poller.refreshNow()).rejects.toThrow('database is locked')
    advance(GIT_PROBE_GAP_MS)
    expect(await poller.refreshNow()).toBe(true)
    expect(deps.folders).toHaveBeenCalledTimes(2)
    expect(rows.get('/a')).toEqual({ ...reading(), gone: false })
  })

  it('a folder that keeps failing the same way logs once, and again only after it read or failed differently', async () => {
    let failure: string | null = 'git status failed: timed out'
    const { poller, deps, advance } = setup({
      probe: async () => {
        if (failure) throw new Error(failure)
        return reading()
      },
    })
    const pass = async () => {
      await poller.refreshNow()
      advance(GIT_PROBE_GAP_MS)
    }
    await pass()
    await pass()
    expect(deps.probe).toHaveBeenCalledTimes(2)
    expect(deps.log).toHaveBeenCalledTimes(1)
    failure = 'git status failed: not permitted'
    await pass()
    expect(deps.log).toHaveBeenCalledTimes(2)
    failure = null
    await pass()
    failure = 'git status failed: not permitted'
    await pass()
    expect(deps.log).toHaveBeenCalledTimes(3)
    expect(deps.log).toHaveBeenLastCalledWith(expect.stringContaining('not permitted'))
  })

  it('stores nothing once disposed, even from a pass in flight', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const { poller, deps, onChange } = setup({ probe: async () => (await gate, reading()) })
    const pass = poller.refreshNow()
    await vi.waitFor(() => expect(deps.probe).toHaveBeenCalled())
    poller.dispose()
    release()
    expect(await pass).toBe(false)
    expect(deps.write).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
    expect(await poller.refreshNow()).toBe(false)
  })
})

/**
 * A stand-in home whose ~/Documents holds a main checkout, with a linked worktree of it outside (as the Codex app's
 * ~/.codex/worktrees/<name>/<repo> is), a submodule-style pointer into it, and a plain repository outside.
 */
describe('repository data kept in a guarded folder', () => {
  let root: string
  let home: string
  let common: string
  let worktree: string
  let granted: boolean
  const may = (path: string) => granted || guardedFolderOf(path, home) === null
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orbit-gitdata-'))
    home = join(root, 'home')
    common = join(home, 'Documents/app/.git')
    mkdirSync(join(common, 'worktrees/feat'), { recursive: true })
    worktree = join(home, '.codex/worktrees/feat/app')
    mkdirSync(join(worktree, 'src'), { recursive: true })
    writeFileSync(join(worktree, '.git'), `gitdir: ${common}/worktrees/feat\n`)
    mkdirSync(join(home, 'code/plain/.git'), { recursive: true })
    mkdirSync(join(home, 'code/sub'), { recursive: true })
    writeFileSync(join(home, 'code/sub/.git'), `gitdir: ../../Documents/app/.git/modules/sub\n`)
    granted = false
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('gitDataMayBeTouched follows the .git above a folder to its git dir and common dir, without git', async () => {
    setBackgroundAccess(may)
    expect(await gitDataMayBeTouched(join(worktree, 'src'), undefined)).toBe(false)
    expect(await gitDataMayBeTouched(join(home, 'code/sub'), undefined)).toBe(false)
    expect(await gitDataMayBeTouched(join(home, 'code/plain'), undefined)).toBe(true)
    expect(await gitDataMayBeTouched(join(home, 'code'), undefined)).toBe(true)
    // The common dir a reading stored counts too.
    expect(await gitDataMayBeTouched(join(home, 'code/plain'), common)).toBe(false)
    granted = true
    expect(await gitDataMayBeTouched(join(worktree, 'src'), common)).toBe(true)
  })

  it('reads the .git afresh: a folder read before its worktree pointer was written is held back once it is', async () => {
    setBackgroundAccess(may)
    const making = join(home, '.codex/worktrees/new/app')
    mkdirSync(making, { recursive: true })
    expect(await gitDataMayBeTouched(making, undefined)).toBe(true)
    writeFileSync(join(making, '.git'), `gitdir: ${common}/worktrees/new\n`)
    expect(await gitDataMayBeTouched(making, undefined)).toBe(false)
  })

  it('names the common dir as well as the git dir: a git dir outside with its common dir inside is held back', async () => {
    // The worktree's own git dir is granted, the common dir it sits in is not.
    const gitDir = join(common, 'worktrees/feat')
    setBackgroundAccess((p) => p === gitDir || guardedFolderOf(p, home) === null)
    expect(await gitDataMayBeTouched(worktree, undefined)).toBe(false)
  })

  it('holds back a folder in a repository rooted above a guarded root not granted (dotfiles at ~): status would walk into it', async () => {
    // Home itself is a repository, and a project folder in it has none of its own.
    mkdirSync(join(home, '.git'))
    mkdirSync(join(home, 'notes'))
    setBackgroundAccess(may, () => false, () => (granted ? [] : [join(home, 'Documents')]))
    expect(await gitDataMayBeTouched(join(home, 'notes'), undefined)).toBe(false)
    // A repository of its own inside home is rooted below every guarded root.
    expect(await gitDataMayBeTouched(join(home, 'code/plain'), undefined)).toBe(true)
    granted = true
    expect(await gitDataMayBeTouched(join(home, 'notes'), undefined)).toBe(true)
  })

  it('holds back a clone outside that borrows objects from a repository there (git clone --shared)', async () => {
    const clone = join(home, 'code/shared')
    mkdirSync(join(clone, '.git/objects/info'), { recursive: true })
    writeFileSync(join(clone, '.git/objects/info/alternates'), `# borrowed\n${common}/objects\n`)
    const relative = join(home, 'code/relative')
    mkdirSync(join(relative, '.git/objects/info'), { recursive: true })
    writeFileSync(join(relative, '.git/objects/info/alternates'), '../../../../Documents/app/.git/objects\n')
    const plain = join(home, 'code/borrows-outside')
    mkdirSync(join(plain, '.git/objects/info'), { recursive: true })
    writeFileSync(join(plain, '.git/objects/info/alternates'), `${join(home, 'code/plain/.git/objects')}\n`)
    setBackgroundAccess(may)
    expect(await gitDataMayBeTouched(clone, undefined)).toBe(false)
    expect(await gitDataMayBeTouched(relative, undefined)).toBe(false)
    expect(await gitDataMayBeTouched(plain, undefined)).toBe(true)
    granted = true
    expect(await gitDataMayBeTouched(clone, undefined)).toBe(true)
  })

  it('holds back a gone folder whose stored common dir borrows objects from a repository there: its merge check reads them', async () => {
    const clone = join(home, 'code/shared')
    mkdirSync(join(clone, '.git/objects/info'), { recursive: true })
    writeFileSync(join(clone, '.git/objects/info/alternates'), `${common}/objects\n`)
    setBackgroundAccess(may)
    // A removed worktree of that clone: no .git of its own is left to follow.
    const gone = join(home, 'code/removed-worktree')
    expect(await gitDataMayBeTouched(gone, join(clone, '.git'))).toBe(false)
    expect(await gitDataMayBeTouched(gone, join(home, 'code/plain/.git'))).toBe(true)
    granted = true
    expect(await gitDataMayBeTouched(gone, join(clone, '.git'))).toBe(true)
  })

  it('the poller holds back a gone folder whose stored common dir borrows objects from a repository there, its merge check unread', async () => {
    const clone = join(home, 'code/shared')
    mkdirSync(join(clone, '.git/objects/info'), { recursive: true })
    writeFileSync(join(clone, '.git/objects/info/alternates'), `${common}/objects\n`)
    const gone = join(home, 'code/removed-worktree')
    const rows = { [gone]: { ...reading({ commonDir: join(clone, '.git') }), gone: false } }
    const { poller, deps, advance } = setup({ folders: [gone], missing: [gone], rows, mayTouch: may })
    await poller.refreshNow()
    expect(deps.landed).not.toHaveBeenCalled()
    expect(deps.markGone).not.toHaveBeenCalled()
    granted = true
    advance(1)
    poller.accessGranted()
    await poller.refreshNow()
    expect(deps.landed).toHaveBeenCalledWith(join(clone, '.git'), SHA, 'main')
    expect(deps.markGone).toHaveBeenCalledWith(gone, true)
  })

  it('holds back a clone whose borrowed objects borrow in turn from a repository there: git follows them too', async () => {
    const mid = join(home, 'code/mid/.git/objects')
    mkdirSync(join(mid, 'info'), { recursive: true })
    writeFileSync(join(mid, 'info/alternates'), `${common}/objects\n`)
    const clone = join(home, 'code/chained')
    mkdirSync(join(clone, '.git/objects/info'), { recursive: true })
    writeFileSync(join(clone, '.git/objects/info/alternates'), `${mid}\n`)
    // Two stores outside that borrow from each other are each read once.
    const loop = join(home, 'code/loop/.git/objects')
    const plain = join(home, 'code/plain/.git/objects')
    for (const [store, other] of [[loop, plain], [plain, loop]] as const) {
      mkdirSync(join(store, 'info'), { recursive: true })
      writeFileSync(join(store, 'info/alternates'), `${other}\n`)
    }
    setBackgroundAccess(may)
    expect(await gitDataMayBeTouched(clone, undefined)).toBe(false)
    expect(await gitDataMayBeTouched(join(home, 'code/loop'), undefined)).toBe(true)
    granted = true
    expect(await gitDataMayBeTouched(clone, undefined)).toBe(true)
  })

  it('the poller reads no folder whose git data sits there until it may, then reads it right after a grant', async () => {
    const { poller, deps, advance } = setup({ folders: [worktree, join(home, 'code/plain')], mayTouch: may })
    await poller.refreshNow()
    expect(deps.probe.mock.calls.map(([f]) => f)).toEqual([join(home, 'code/plain')])
    granted = true
    advance(1)
    poller.accessGranted()
    await poller.refreshNow()
    expect(deps.probe.mock.calls.map(([f]) => f)).toEqual([join(home, 'code/plain'), worktree])
  })

  it("the poller reads no folder whose stored row's common dir is there", async () => {
    const folder = join(home, 'code/plain')
    const { poller, deps } = setup({ folders: [folder], rows: { [folder]: { ...reading({ commonDir: common }), gone: false } }, mayTouch: may })
    await poller.refreshNow()
    expect(deps.probe).not.toHaveBeenCalled()
  })

  it('a removed worktree whose merge check would read a common dir there waits, not gone, until it may', async () => {
    const folder = join(home, 'code/removed')
    const { poller, deps, rows, advance } = setup({
      folders: [folder],
      missing: [folder],
      rows: { [folder]: { ...reading({ commonDir: common }), gone: false } },
      mayTouch: may,
    })
    await poller.refreshNow()
    expect(deps.landed).not.toHaveBeenCalled()
    expect(rows.get(folder)?.gone).toBe(false)
    granted = true
    advance(1)
    poller.accessGranted()
    await poller.refreshNow()
    expect(deps.landed).toHaveBeenCalledWith(common, SHA, 'main')
    expect(rows.get(folder)).toMatchObject({ gone: true, state: 'merged' })
  })
})

// The poller over the real store and real git: a worktree read, then removed.
describe('GitProgressPoller with real git', { timeout: 120_000 }, () => {
  let root: string
  let repo: string
  let wt: string
  let db: DatabaseSync

  beforeEach(async () => {
    // A worktree on feat, which already holds its own commit (feat-0): one git launch per case.
    ;({ root, repo } = await tempRepo('orbit-git-poller-', 'feat'))
    wt = join(root, 'wt')
    process.env['ORBIT_HOME'] = join(root, 'orbit')
    db = openDb(dbPath())
    await git(repo, 'worktree', 'add', '-q', wt, 'feat')
  })
  afterEach(() => {
    db.close()
    delete process.env['ORBIT_HOME']
    rmSync(root, { recursive: true, force: true })
  })

  const poller = (now: () => number, folders = [wt]) =>
    new GitProgressPoller(vi.fn(), {
      folders: () => folders.map((folder) => ({ folder, activity: now() })),
      stored: (f) => storedGit(db, f),
      write: (f, r) => writeGitProgress(db, f, r),
      markGone: (f, merged) => markGitGone(db, f, merged),
      forget: (f) => forgetGitProgress(db, f),
      prune: (listed) => pruneGitProgress(db, listed),
      now,
    })

  it('starts one set of git reads per worktree across concurrent folders and batches', async () => {
    const folders = Array.from({ length: 6 }, (_, i) => join(repo, 'folder-' + i))
    for (const folder of folders) mkdirSync(folder)
    const trace = join(root, 'git-trace')
    vi.stubEnv('GIT_TRACE', trace)
    try {
      await poller(Date.now, folders).refreshNow()
    } finally {
      vi.unstubAllEnvs()
    }
    for (const folder of folders) expect(storedGit(db, folder)?.branch).toBe('main')
    const commands = readFileSync(trace, 'utf8').split('\n').filter((line) => line.includes('built-in: git '))
    const counts = ['rev-parse', 'config', 'status', 'for-each-ref'].map((command) =>
      commands.filter((line) => line.includes('built-in: git ' + command + ' ')).length)
    expect(counts).toEqual([1, 1, 1, 1])
  })

  it('marks a worktree removed after a --no-ff merge gone and merged', async () => {
    let clock = 1_000_000
    const p = poller(() => clock)
    await p.refreshNow()
    expect(storedGit(db, wt)).toMatchObject({ branch: 'feat', state: 'committed', ahead: 1, gone: false })
    await git(repo, 'merge', '-q', '--no-ff', 'feat', '-m', 'merge feat')
    await git(repo, 'worktree', 'remove', wt)
    await git(repo, 'branch', '-D', 'feat')
    clock += GIT_PROBE_GAP_MS
    expect(await p.refreshNow()).toBe(true)
    expect(storedGit(db, wt)).toMatchObject({ branch: 'feat', state: 'merged', ahead: 1, base: 'main', gone: true })
  })

  it('marks a worktree removed with unmerged work gone, its state still committed', async () => {
    let clock = 1_000_000
    const p = poller(() => clock)
    await p.refreshNow()
    await git(repo, 'worktree', 'remove', wt)
    clock += GIT_PROBE_GAP_MS
    expect(await p.refreshNow()).toBe(true)
    expect(storedGit(db, wt)).toMatchObject({ branch: 'feat', state: 'committed', ahead: 1, gone: true })
  })

  it('marks a worktree whose .git file went before its folder gone, its state kept', async () => {
    let clock = 1_000_000
    const p = poller(() => clock)
    await p.refreshNow()
    rmSync(join(wt, '.git'))
    clock += GIT_PROBE_GAP_MS
    expect(await p.refreshNow()).toBe(true)
    expect(storedGit(db, wt)).toMatchObject({ branch: 'feat', state: 'committed', ahead: 1, gone: true })
  })

  it('marks a worktree inside its repository whose .git file went first gone, never storing the repository around it', async () => {
    wt = join(repo, 'wt')
    await git(repo, 'worktree', 'add', '-q', '-b', 'inner', wt)
    await commitIn(wt, 'inner-0')
    let clock = 1_000_000
    const p = poller(() => clock)
    await p.refreshNow()
    expect(storedGit(db, wt)).toMatchObject({ branch: 'inner', state: 'committed', toplevel: wt, gone: false })
    rmSync(join(wt, '.git'))
    clock += GIT_PROBE_GAP_MS
    expect(await p.refreshNow()).toBe(true)
    expect(storedGit(db, wt)).toMatchObject({ branch: 'inner', state: 'committed', toplevel: wt, gone: true })
  })
})

describe('folderExists', () => {
  let root: string
  beforeEach(() => (root = mkdtempSync(join(tmpdir(), 'orbit-git-exists-'))))
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('is true for a folder there, false for a missing one or one under a file', async () => {
    writeFileSync(join(root, 'file'), '')
    expect(await folderExists(root)).toBe(true)
    expect(await folderExists(join(root, 'missing'))).toBe(false)
    expect(await folderExists(join(root, 'file', 'below'))).toBe(false)
  })

  it('rejects when the folder cannot be looked up (refused access), rather than calling it missing', async () => {
    const locked = join(root, 'locked')
    mkdirSync(join(locked, 'inside'), { recursive: true })
    chmodSync(locked, 0o000)
    try {
      await expect(folderExists(join(locked, 'inside'))).rejects.toMatchObject({ code: 'EACCES' })
    } finally {
      chmodSync(locked, 0o700)
    }
  })
})
