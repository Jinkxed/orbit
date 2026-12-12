// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setBackgroundAccess } from '../../../src/main/backgroundAccess'
import { deleteBranchAt } from '../../../src/main/git/branches'
import { gitPointerOf } from '../../../src/main/git/pointer'
import { inWorktreeTurn } from '../../../src/main/git/worktreeTurn'
import type { ProcessListing } from '../../../src/main/outside/liveness'
import { isInside } from '../../../src/main/paths'
import { type ShiftTidyDeps, tidyShifts } from '../../../src/main/shifts/tidy'
import { checkLogPath, evidenceDir } from '../../../src/main/shifts/workspace'
import { openDb } from '../../../src/main/store/db'
import { createRun as createSessionRun, setRunExtraFolders, setRunStatus } from '../../../src/main/store/runs'
import { addItem, removeItem, setSession } from '../../../src/main/store/shifts'
import { setWorkFolder, workFoldersByRef } from '../../../src/main/store/workFolders'
import type { ShiftItemPhase } from '../../../src/shared/shifts'
import { shortOrbitHome } from '../../processes'
import { git, tempRepo } from '../git/repo'
import { finishedShiftItem } from './fixtures'

// The sweep of old shift items on real git and a real store: what goes (a worktree, its branch, its check logs), what
// is kept so nothing is lost (leftovers committed onto the branch, which stays until merged), and what is left alone.

const DAY = 86_400_000

let home: string
let prior: string | undefined
let root: string
let repo: string
let db: DatabaseSync
let now: number
let logs: string[]
/** The working folders of the processes running: the sweep counts those inside the folder it asks about. */
let processes: string[]
/** How many worktrees the sweeps told were removed. */
let removals: number

beforeEach(async () => {
  prior = process.env['ORBIT_HOME']
  home = shortOrbitHome()
  process.env['ORBIT_HOME'] = home
  ;({ root, repo } = await tempRepo('orbit-shift-tidy-'))
  db = openDb(join(home, 'orbit.db'))
  now = Date.now()
  logs = []
  processes = []
  removals = 0
  setBackgroundAccess(() => true)
})

afterEach(() => {
  setBackgroundAccess(() => true)
  db.close()
  if (prior === undefined) delete process.env['ORBIT_HOME']
  else process.env['ORBIT_HOME'] = prior
  rmSync(home, { recursive: true, force: true })
  rmSync(root, { recursive: true, force: true })
})

/** The processes running as Orbit lists them: one working in each of `folders`, none of them Orbit's. */
const listing = (folders: string[]): ProcessListing => ({ table: new Map(), cwds: new Map(folders.map((f, i) => [100_000 + i, f])), ours: new Set() })
const deps = (over: Partial<ShiftTidyDeps> = {}): ShiftTidyDeps => ({
  db,
  now,
  log: (m) => logs.push(m),
  perItem: (_id, fn) => fn(),
  stopped: () => false,
  removed: () => removals++,
  listProcesses: async () => listing(processes),
  ...over,
})
/** One sweep; true when it removed a worktree. */
const sweep = async (over: Partial<ShiftTidyDeps> = {}): Promise<boolean> => {
  const before = removals
  await tidyShifts(deps(over))
  return removals > before
}
/** A gone folder as git names it: its parent's real path (the home is under /tmp, git says /private/tmp). */
const realOf = (path: string) => join(realpathSync(dirname(path)), basename(path))

/** An item of a run that finished `daysAgo` days ago (finishedShiftItem), with a check log. */
async function finishedItem({ daysAgo = 8, ...rest }: { daysAgo?: number; phase?: ShiftItemPhase; worktree?: boolean; task?: string } = {}) {
  const finishedAt = now - daysAgo * DAY
  const item = await finishedShiftItem(db, repo, { finishedAt, ...rest })
  mkdirSync(evidenceDir(), { recursive: true })
  writeFileSync(checkLogPath(item.id, finishedAt), 'checking\n')
  return item
}

/** When the sweep marked the item tidied (nothing of it left), or null. */
const tidiedAt = (id: string) => (db.prepare('SELECT tidied_at FROM shift_items WHERE id = ?').get(id) as { tidied_at: number | null }).tidied_at
const branches = async () => (await git(repo, 'branch', '--format=%(refname:short)')).split('\n')
const logsOf = (id: string) => (existsSync(evidenceDir()) ? readdirSync(evidenceDir()).filter((n) => n.startsWith(id)) : [])
/** The item's session: a run in its worktree, its last event `daysAgo` days ago, its provider session `nativeRef`. */
const sessionOf = (id: string, folder: string, daysAgo: number, nativeRef: string | null = null) => {
  const run = createSessionRun(db, { instruction: 'x', provider: 'claude', model: 'claude-opus-5-5', effort: null, permissionProfile: 'auto', folder, nativeRef })
  setSession(db, id, run.id)
  setRunStatus(db, run.id, 'completed')
  db.prepare('UPDATE runs SET started_at = ?, last_event_at = ? WHERE id = ?').run(now - daysAgo * DAY, now - daysAgo * DAY, run.id)
  return run.id
}

describe('tidyShifts', () => {
  it('removes a worktree, its branch and its check logs once its run finished 7 days ago and nothing in them would be lost', async () => {
    const { id, ws, branch } = await finishedItem()
    // Another item's check log, which stays.
    const other = await finishedItem({ daysAgo: 2 })
    sessionOf(id, ws!.folder, 8)
    expect(await git(repo, 'worktree', 'list')).toContain(realOf(ws!.root))
    expect(await sweep()).toBe(true)
    expect(existsSync(ws!.root)).toBe(false)
    expect(await git(repo, 'worktree', 'list')).not.toContain(realOf(ws!.root))
    expect(logsOf(other.id)).toHaveLength(1)
    expect(await branches()).not.toContain(branch)
    expect(logsOf(id)).toEqual([])
    expect(tidiedAt(id)).toBe(now)
    expect(logs).toEqual([])
    // Nothing is left for the next sweep.
    expect(await sweep()).toBe(false)
  })

  it('commits what was left uncommitted onto its branch, as Orbit with no hooks or signing, then removes the worktree and keeps the branch', async () => {
    const { id, ws, branch } = await finishedItem({ task: 'Fix the export rows\nArchived customers stay out.' })
    writeFileSync(join(ws!.root, 'README'), 'changed\n')
    writeFileSync(join(ws!.root, 'added.txt'), 'new file\n')
    writeFileSync(join(repo, '.git', 'info', 'exclude'), 'build/\n')
    mkdirSync(join(ws!.root, 'build'))
    writeFileSync(join(ws!.root, 'build', 'out.bin'), 'ignored\n')
    // A hook that refuses every commit, and signing that cannot work: neither stops the save.
    writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(repo, '.git', 'hooks', 'pre-commit'), 0o755)
    await git(repo, 'config', 'commit.gpgSign', 'true')
    await git(repo, 'config', 'gpg.program', 'false')
    // An identity the login shell exports, which Orbit takes with the rest of its environment.
    const shell = { GIT_AUTHOR_NAME: 'Someone', GIT_AUTHOR_EMAIL: 'someone@example.com', GIT_COMMITTER_NAME: 'Someone', GIT_COMMITTER_EMAIL: 'someone@example.com' }
    const saved = Object.keys(shell).map((name) => [name, process.env[name]] as const)
    Object.assign(process.env, shell)
    try {
      expect(await sweep()).toBe(true)
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
    expect(existsSync(ws!.root)).toBe(false)
    expect(await branches()).toContain(branch)
    expect(await git(repo, 'log', '-1', '--format=%an <%ae>, %cn <%ce>%n%B', branch!)).toBe(
      "Orbit <orbit@localhost>, Orbit <orbit@localhost>\nShift leftovers: Fix the export rows\n\nWhat a shift item's session left uncommitted, saved by Orbit before it removed the item's worktree.",
    )
    expect(await git(repo, 'show', `${branch}:README`)).toBe('changed')
    expect(await git(repo, 'show', `${branch}:added.txt`)).toBe('new file')
    expect(await git(repo, 'ls-tree', '--name-only', branch!)).not.toContain('build')
    expect(logsOf(id)).toEqual([])
    expect(tidiedAt(id)).toBeNull()
  })

  it('keeps the branch of commits no other branch holds, and deletes it on a later sweep once they are merged', async () => {
    const { id, ws, branch } = await finishedItem()
    writeFileSync(join(ws!.root, 'feature.txt'), 'feature\n')
    await git(ws!.root, 'add', '.')
    await git(ws!.root, 'commit', '-q', '-m', 'feature')
    await sweep()
    expect(existsSync(ws!.root)).toBe(false)
    expect(await branches()).toContain(branch)
    expect(tidiedAt(id)).toBeNull()
    // Not merged yet: the next sweep keeps it.
    expect(await sweep()).toBe(false)
    expect(await branches()).toContain(branch)
    await git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', branch!)
    await sweep()
    expect(await branches()).not.toContain(branch)
    expect(tidiedAt(id)).toBe(now)
  })

  it('deletes a kept branch once its work landed on the main branch as one squashed commit', async () => {
    const { id, ws, branch } = await finishedItem()
    writeFileSync(join(ws!.root, 'feature.txt'), 'feature\n')
    await git(ws!.root, 'add', '.')
    await git(ws!.root, 'commit', '-q', '-m', 'feature')
    writeFileSync(join(ws!.root, 'more.txt'), 'more\n')
    await git(ws!.root, 'add', '.')
    await git(ws!.root, 'commit', '-q', '-m', 'more')
    await sweep()
    expect(await branches()).toContain(branch)
    expect(tidiedAt(id)).toBeNull()
    await git(repo, 'merge', '-q', '--squash', branch!)
    await git(repo, 'commit', '-q', '-m', 'squashed')
    await sweep()
    expect(await branches()).not.toContain(branch)
    expect(tidiedAt(id)).toBe(now)
    expect(logs).toEqual([])
  })

  it('leaves an item until its run has been finished 7 days, while it waits on the user, and while its session runs or worked lately', async () => {
    const recent = await finishedItem({ daysAgo: 6 })
    const asks = await finishedItem({ phase: 'needs_you' })
    const running = await finishedItem()
    setRunStatus(db, sessionOf(running.id, running.ws!.folder, 9), 'running', { allowTerminal: true })
    const continued = await finishedItem()
    // The user went on in its session two days ago.
    sessionOf(continued.id, continued.ws!.folder, 2)
    // Another session opened in its worktree lately.
    const visited = await finishedItem()
    sessionOf(visited.id, visited.ws!.folder, 9)
    createSessionRun(db, { instruction: 'y', provider: 'codex', model: 'gpt-6.2-sol', effort: null, permissionProfile: 'auto', folder: join(visited.ws!.root, 'sub') })
    expect(await sweep()).toBe(false)
    for (const item of [recent, asks, running, continued, visited]) {
      expect(existsSync(item.ws!.root)).toBe(true)
      expect(logsOf(item.id)).toHaveLength(1)
      expect(tidiedAt(item.id)).toBeNull()
    }
    // A day on, the first is due.
    now += DAY + 1
    await sweep()
    expect(existsSync(recent.ws!.root)).toBe(false)
  })

  it('leaves a worktree a process works in until it is gone', async () => {
    const { id, ws } = await finishedItem()
    processes = [join(realpathSync(ws!.root), 'web')]
    expect(await sweep()).toBe(false)
    expect(existsSync(ws!.root)).toBe(true)
    processes = ['/tmp']
    expect(await sweep()).toBe(true)
    expect(tidiedAt(id)).toBe(now)
  })

  it('leaves an item whose repository macOS has not let Orbit into in the background', async () => {
    const { id, ws } = await finishedItem()
    setBackgroundAccess((path) => !isInside(repo, path))
    expect(await sweep()).toBe(false)
    expect(existsSync(ws!.root)).toBe(true)
    expect(tidiedAt(id)).toBeNull()
    setBackgroundAccess(() => true)
    expect(await sweep()).toBe(true)
  })

  it('keeps, saying why, a worktree git will not remove plainly and one with no branch checked out, its work untouched', async () => {
    const locked = await finishedItem()
    await git(repo, 'worktree', 'lock', locked.ws!.root)
    const detached = await finishedItem()
    await git(detached.ws!.root, 'checkout', '-q', '--detach')
    writeFileSync(join(detached.ws!.root, 'README'), 'changed\n')
    expect(await sweep()).toBe(false)
    expect(existsSync(locked.ws!.root)).toBe(true)
    expect(existsSync(detached.ws!.root)).toBe(true)
    expect(await git(detached.ws!.root, 'status', '--porcelain')).toBe('M README')
    expect(logs).toEqual([
      expect.stringMatching(new RegExp(`shift item ${locked.id}: could not tidy it: git worktree failed: .*locked`)),
      `[orbit] shift item ${detached.id}: could not tidy it: Its worktree has no branch checked out, so a commit of its work would be held by nothing`,
    ])
    expect([tidiedAt(locked.id), tidiedAt(detached.id)]).toEqual([null, null])
  })

  it('logs an item failing the same way on every sweep once, and again once it fails another way', async () => {
    const { id, ws } = await finishedItem()
    await git(ws!.root, 'checkout', '-q', '--detach')
    const failures = new Map<string, string>()
    expect(await sweep({ failures })).toBe(false)
    expect(await sweep({ failures })).toBe(false)
    const detached = `[orbit] shift item ${id}: could not tidy it: Its worktree has no branch checked out, so a commit of its work would be held by nothing`
    expect(logs).toEqual([detached])
    await git(ws!.root, 'checkout', '-q', '-b', 'mine')
    expect(await sweep({ failures })).toBe(false)
    await git(ws!.root, 'checkout', '-q', '--detach')
    expect(await sweep({ failures })).toBe(false)
    expect(logs).toEqual([detached, expect.stringMatching(new RegExp(`shift item ${id}: could not tidy it: Its worktree has mine checked out`)), detached])
    expect(tidiedAt(id)).toBeNull()
  })

  it('finishes an item whose worktree went already: Done on its card, or its folder deleted by hand', async () => {
    const done = await finishedItem()
    await git(repo, 'worktree', 'remove', done.ws!.root)
    await git(repo, 'branch', '-D', done.branch!)
    const deleted = await finishedItem()
    rmSync(deleted.ws!.root, { recursive: true, force: true })
    expect(await sweep()).toBe(false)
    expect(await branches()).toEqual(['main'])
    expect(await git(repo, 'worktree', 'list')).not.toContain(realOf(deleted.ws!.root))
    expect([tidiedAt(done.id), tidiedAt(deleted.id)]).toEqual([now, now])
    expect(logs).toEqual([])
  })

  it('removes the check logs of an item that worked in its folder itself, and leaves the folder', async () => {
    const { id } = await finishedItem({ worktree: false })
    await sweep()
    expect(logsOf(id)).toEqual([])
    expect(tidiedAt(id)).toBe(now)
    expect(await git(repo, 'status', '--porcelain')).toBe('')
  })

  it('reads each item again right before it is tidied: one whose session started meanwhile is left', async () => {
    const { id, ws } = await finishedItem()
    const session = sessionOf(id, ws!.folder, 9)
    await sweep({
      perItem: async (_id, fn) => {
        setRunStatus(db, session, 'running', { allowTerminal: true })
        await fn()
      },
    })
    expect(existsSync(ws!.root)).toBe(true)
    expect(tidiedAt(id)).toBeNull()
  })

  it('stops between items once Orbit is quitting', async () => {
    const first = await finishedItem()
    const second = await finishedItem()
    let quitting = false
    await sweep({
      perItem: async (_id, fn) => {
        await fn()
        quitting = true
      },
      stopped: () => quitting,
    })
    expect(existsSync(first.ws!.root)).toBe(false)
    expect(existsSync(second.ws!.root)).toBe(true)
  })

  it("leaves a worktree whose item's session the user went on with lately, though that session works in another folder now", async () => {
    const { id, ws } = await finishedItem()
    sessionOf(id, ws!.folder, 2, 'session-moved')
    setWorkFolder(db, 'session-moved', ws!.folder, join(root, 'elsewhere'))
    expect(await sweep()).toBe(false)
    expect(existsSync(ws!.root)).toBe(true)
    expect(tidiedAt(id)).toBeNull()
  })

  it('drops the working folders sessions had in a removed worktree, however its path was spelled', async () => {
    const { id, ws } = await finishedItem()
    sessionOf(id, ws!.folder, 9, 'session-old')
    // The home is under /tmp, so the worktree's real path is another spelling of it (/private/tmp).
    expect(realpathSync(ws!.root)).not.toBe(ws!.root)
    setWorkFolder(db, 'session-old', ws!.folder, join(realpathSync(ws!.root), 'web'))
    expect(await sweep()).toBe(true)
    expect(workFoldersByRef(db).size).toBe(0)
  })

  it('checks each worktree against the processes running right before it goes: one a terminal opened in meanwhile stays', async () => {
    const first = await finishedItem({ daysAgo: 9 })
    const second = await finishedItem({ daysAgo: 8 })
    await sweep({
      perItem: async (id, fn) => {
        // Opened after the first item was checked and its worktree removed.
        if (id === second.id) processes = [realpathSync(second.ws!.root)]
        await fn()
      },
    })
    expect(existsSync(first.ws!.root)).toBe(false)
    expect(existsSync(second.ws!.root)).toBe(true)
    expect(tidiedAt(second.id)).toBeNull()
  })

  it('leaves a worktree, saying why, while the processes running cannot be listed', async () => {
    const { id, ws } = await finishedItem()
    expect(await sweep({ listProcesses: () => Promise.reject(new Error('lsof failed')) })).toBe(false)
    expect(existsSync(ws!.root)).toBe(true)
    expect(tidiedAt(id)).toBeNull()
    expect(logs).toEqual([`[orbit] shift item ${id}: could not tidy it: Could not list processes to check that nothing runs in the worktree: lsof failed`])
  })

  it("finds the kept branch of an item made before its repository was recorded from the repository above its folder once that folder, a worktree of the user's, is gone", async () => {
    // A worktree of the user's inside the repository, as a coding agent makes one.
    const linked = join(repo, '.claude', 'worktrees', 'export')
    await git(repo, 'worktree', 'add', '-q', '-b', 'export', linked)
    // Made before Orbit recorded its repository: found from the repository above its folder.
    const { id, ws, branch } = await finishedShiftItem(db, linked, { finishedAt: now - 8 * DAY, recorded: false })
    writeFileSync(join(ws!.root, 'feature.txt'), 'feature\n')
    await sweep()
    expect(await branches()).toContain(branch)
    expect(tidiedAt(id)).toBeNull()
    await git(repo, 'worktree', 'remove', linked)
    await git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', branch!)
    await sweep()
    expect(await branches()).not.toContain(branch)
    expect(tidiedAt(id)).toBe(now)
    expect(logs).toEqual([])
  })

  it('looks again on a later sweep for the branch of an item whose folder is gone with no repository above it (a disk not mounted)', async () => {
    const disk = await tempRepo('orbit-shift-tidy-disk-')
    try {
      const { id, ws } = await finishedShiftItem(db, disk.repo, { finishedAt: now - 8 * DAY })
      // Done on its card removed its worktree; then the disk went away.
      await git(disk.repo, 'worktree', 'remove', ws!.root)
      renameSync(disk.repo, `${disk.repo}-away`)
      expect(await sweep()).toBe(false)
      expect(tidiedAt(id)).toBeNull()
      expect(logs).toEqual([])
      renameSync(`${disk.repo}-away`, disk.repo)
      await sweep()
      expect(tidiedAt(id)).toBe(now)
      expect(await git(disk.repo, 'branch', '--format=%(refname:short)')).toBe('main')
    } finally {
      rmSync(disk.root, { recursive: true, force: true })
    }
  })

  it('keeps, without a word, a branch the user checked out in a worktree of their own, and deletes it once that goes', async () => {
    const { id, ws, branch } = await finishedItem()
    // Done on its card removed its worktree; the user checked its branch out to look at it.
    await git(repo, 'worktree', 'remove', ws!.root)
    const review = join(root, 'review')
    await git(repo, 'worktree', 'add', '-q', review, branch!)
    expect(await sweep()).toBe(false)
    expect(await branches()).toContain(branch)
    expect(existsSync(review)).toBe(true)
    expect(tidiedAt(id)).toBeNull()
    expect(logs).toEqual([])
    await git(repo, 'worktree', 'remove', review)
    await sweep()
    expect(await branches()).not.toContain(branch)
    expect(tidiedAt(id)).toBe(now)
  })

  it('leaves an item whose worktree went already while macOS has not let Orbit into its repository', async () => {
    const { id, ws, branch } = await finishedItem()
    await git(repo, 'worktree', 'remove', ws!.root)
    setBackgroundAccess((path) => !isInside(repo, path))
    expect(await sweep()).toBe(false)
    expect(await branches()).toContain(branch)
    expect(tidiedAt(id)).toBeNull()
    setBackgroundAccess(() => true)
    await sweep()
    expect(await branches()).not.toContain(branch)
    expect(tidiedAt(id)).toBe(now)
  })

  it("finds a kept branch in the repository recorded for it once its folder, a worktree of the user's outside that repository, is gone", async () => {
    const linked = join(root, 'export-worktree')
    await git(repo, 'worktree', 'add', '-q', '-b', 'export', linked)
    const { id, ws, branch } = await finishedShiftItem(db, linked, { finishedAt: now - 8 * DAY })
    writeFileSync(join(ws!.root, 'feature.txt'), 'feature\n')
    await sweep()
    expect(await branches()).toContain(branch)
    await git(repo, 'worktree', 'remove', linked)
    await git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', branch!)
    await sweep()
    expect(await branches()).not.toContain(branch)
    expect(tidiedAt(id)).toBe(now)
    expect(logs).toEqual([])
  })

  it('leaves a branch whose worktree and source folder are gone while the repository recorded for it borrows objects from a folder macOS has not let Orbit into', async () => {
    const linked = join(root, 'export-worktree')
    await git(repo, 'worktree', 'add', '-q', '-b', 'export', linked)
    const { id, ws, branch } = await finishedShiftItem(db, linked, { finishedAt: now - 8 * DAY })
    await git(repo, 'worktree', 'remove', ws!.root)
    await git(repo, 'worktree', 'remove', linked)
    // A `git clone --shared` of a repository in ~/Documents: git reads the lender's objects on every command.
    const lender = join(root, 'lender.git')
    await git(root, 'init', '-q', '--bare', lender)
    writeFileSync(join(repo, '.git', 'objects', 'info', 'alternates'), `${join(lender, 'objects')}\n`)
    setBackgroundAccess((path) => !isInside(lender, path))
    expect(await sweep()).toBe(false)
    expect(await branches()).toContain(branch)
    expect(tidiedAt(id)).toBeNull()
    setBackgroundAccess(() => true)
    await sweep()
    expect(await branches()).not.toContain(branch)
    expect(tidiedAt(id)).toBe(now)
    expect(logs).toEqual([])
  })

  it('looks again on a later sweep for the branch of an item made before its repository was recorded whose folder is gone with no repository above it', async () => {
    const disk = await tempRepo('orbit-shift-tidy-disk-')
    try {
      const { id, ws } = await finishedShiftItem(db, disk.repo, { finishedAt: now - 8 * DAY, recorded: false })
      await git(disk.repo, 'worktree', 'remove', ws!.root)
      renameSync(disk.repo, `${disk.repo}-away`)
      expect(await sweep()).toBe(false)
      expect(tidiedAt(id)).toBeNull()
      renameSync(`${disk.repo}-away`, disk.repo)
      await sweep()
      expect(tidiedAt(id)).toBe(now)
      expect(await git(disk.repo, 'branch', '--format=%(refname:short)')).toBe('main')
      expect(logs).toEqual([])
    } finally {
      rmSync(disk.root, { recursive: true, force: true })
    }
  })

  it('finishes an item made before its repository was recorded whose folder is there but in no repository now', async () => {
    const { id, ws } = await finishedShiftItem(db, repo, { finishedAt: now - 8 * DAY, recorded: false })
    await git(repo, 'worktree', 'remove', ws!.root)
    rmSync(join(repo, '.git'), { recursive: true, force: true })
    await sweep()
    expect(tidiedAt(id)).toBe(now)
    expect(logs).toEqual([])
  })

  it('commits a new file the session never added, though the repository hides untracked files from status', async () => {
    const { id, ws, branch } = await finishedItem()
    await git(repo, 'config', 'status.showUntrackedFiles', 'no')
    writeFileSync(join(ws!.root, 'feature.py'), 'print(1)\n')
    expect(await sweep()).toBe(true)
    expect(existsSync(ws!.root)).toBe(false)
    expect(await git(repo, 'show', `${branch}:feature.py`)).toBe('print(1)')
    expect(await branches()).toContain(branch)
    expect(tidiedAt(id)).toBeNull()
  })

  it('keeps, saying why, a worktree with an edit git is told not to look for, the edit untouched', async () => {
    const assumed = await finishedItem({ daysAgo: 9 })
    await git(assumed.ws!.root, 'update-index', '--assume-unchanged', 'README')
    writeFileSync(join(assumed.ws!.root, 'README'), 'edited\n')
    const skipped = await finishedItem()
    await git(skipped.ws!.root, 'update-index', '--skip-worktree', 'README')
    writeFileSync(join(skipped.ws!.root, 'README'), 'edited\n')
    for (const { ws } of [assumed, skipped]) expect(await git(ws!.root, 'status', '--porcelain')).toBe('')
    expect(await sweep()).toBe(false)
    const why = 'could not tidy it: Its worktree has files git is told not to check for changes (assume-unchanged or skip-worktree), so what is left there stays as it is'
    expect(logs).toEqual([`[orbit] shift item ${assumed.id}: ${why}`, `[orbit] shift item ${skipped.id}: ${why}`])
    for (const { id, ws } of [assumed, skipped]) {
      expect(readFileSync(join(ws!.root, 'README'), 'utf8')).toBe('edited\n')
      expect(tidiedAt(id)).toBeNull()
    }
  })

  it('keeps a branch whose change differs from the one landed on the main branch only in whitespace', async () => {
    const { id, ws, branch } = await finishedItem()
    writeFileSync(join(ws!.root, 'total.py'), 'for x in xs:\n    t += x\n    return t\n')
    await git(ws!.root, 'add', '.')
    await git(ws!.root, 'commit', '-q', '-m', 'total')
    await git(repo, 'merge', '-q', '--squash', branch!)
    await git(repo, 'commit', '-q', '-m', 'squashed')
    // After that squash, the session moved the return out of the loop: only its indent changed.
    writeFileSync(join(ws!.root, 'total.py'), 'for x in xs:\n    t += x\nreturn t\n')
    await git(ws!.root, 'commit', '-q', '-am', 'return after the loop')
    await sweep()
    expect(existsSync(ws!.root)).toBe(false)
    expect(await branches()).toContain(branch)
    expect(tidiedAt(id)).toBeNull()
    expect(logs).toEqual([])
  })

  it('keeps what was left on another branch the session checked out in its worktree, and removes a clean one beside it', async () => {
    const other = await finishedItem()
    await git(other.ws!.root, 'checkout', '-q', '-b', 'side-work')
    writeFileSync(join(other.ws!.root, 'README'), 'changed\n')
    const clean = await finishedItem()
    expect(await sweep()).toBe(true)
    expect(existsSync(clean.ws!.root)).toBe(false)
    expect(existsSync(other.ws!.root)).toBe(true)
    expect(await git(other.ws!.root, 'status', '--porcelain')).toBe('M README')
    expect(await git(repo, 'rev-parse', 'side-work')).toBe(await git(repo, 'rev-parse', 'main'))
    expect(logs).toEqual([
      `[orbit] shift item ${other.id}: could not tidy it: Its worktree has side-work checked out, not its own branch ${other.branch}, so what is left there stays as it is`,
    ])
  })

  it('keeps a repository the session made inside its worktree: the worktree stays once its leftovers are committed', async () => {
    const { id, ws, branch } = await finishedItem()
    const nested = join(ws!.root, 'vendor-lib')
    await git(ws!.root, 'init', '-q', '-b', 'main', 'vendor-lib')
    writeFileSync(join(nested, 'lib.txt'), 'lib\n')
    await git(nested, 'add', '.')
    await git(nested, 'commit', '-q', '-m', 'lib')
    expect(await sweep()).toBe(false)
    expect(readFileSync(join(nested, 'lib.txt'), 'utf8')).toBe('lib\n')
    expect(await git(nested, 'log', '-1', '--format=%s')).toBe('lib')
    expect(await branches()).toContain(branch)
    expect(tidiedAt(id)).toBeNull()
    expect(logs).toEqual([expect.stringMatching(new RegExp(`shift item ${id}: could not tidy it: git worktree failed`))])
  })

  it('leaves a worktree a session moved into lately, though it started elsewhere', async () => {
    const { id, ws } = await finishedItem()
    sessionOf(id, ws!.folder, 9)
    const elsewhere = createSessionRun(db, { instruction: 'y', provider: 'claude', model: 'claude-opus-5-5', effort: null, permissionProfile: 'auto', folder: join(root, 'elsewhere'), nativeRef: 'session-in' })
    db.prepare('UPDATE runs SET started_at = ?, last_event_at = ? WHERE id = ?').run(now - 2 * DAY, now - 2 * DAY, elsewhere.id)
    setWorkFolder(db, 'session-in', join(root, 'elsewhere'), join(ws!.root, 'web'))
    expect(await sweep()).toBe(false)
    expect(existsSync(ws!.root)).toBe(true)
  })

  it('leaves a worktree a session named by its real path worked in lately, and one a session has as an extra folder', async () => {
    const named = await finishedItem()
    createSessionRun(db, { instruction: 'y', provider: 'codex', model: 'gpt-6.2-sol', effort: null, permissionProfile: 'auto', folder: realpathSync(named.ws!.root) })
    const extra = await finishedItem()
    const session = createSessionRun(db, { instruction: 'z', provider: 'claude', model: 'claude-opus-5-5', effort: null, permissionProfile: 'auto', folder: join(root, 'elsewhere') })
    setRunExtraFolders(db, session.id, [extra.ws!.folder])
    expect(await sweep()).toBe(false)
    for (const { id, ws } of [named, extra]) {
      expect(existsSync(ws!.root)).toBe(true)
      expect(tidiedAt(id)).toBeNull()
    }
  })

  it("leaves a worktree another item starts in, one added from its session's thread, until that one is due too", async () => {
    const { id, ws } = await finishedItem()
    // A follow-up added from the session's thread, run two days ago in a worktree of its own made from this one.
    const followUp = await finishedShiftItem(db, ws!.folder, { finishedAt: now - 2 * DAY })
    // And one still queued.
    const queued = addItem(db, { task: 'And then', folder: ws!.folder, model: null, effort: null, check: '', sourceRunId: null, groupId: null })
    expect(await sweep()).toBe(false)
    expect(existsSync(ws!.root)).toBe(true)
    // The queued one is taken off its group; the follow-up is due a few days on.
    removeItem(db, queued.id, now)
    now += 6 * DAY
    await sweep()
    expect(existsSync(ws!.root)).toBe(false)
    expect(existsSync(followUp.ws!.root)).toBe(false)
    expect([tidiedAt(id), tidiedAt(followUp.id)]).toEqual([now, now])
    expect(logs).toEqual([])
  })

  it("lists the processes in the repository's turn, right before the removal: a terminal opened while it waited for the turn keeps the worktree", async () => {
    const { id, ws } = await finishedItem()
    let sweeping!: Promise<boolean>
    // Another change to the repository's worktrees is under way (a new item's being made).
    await inWorktreeTurn(join(repo, '.git'), async () => {
      sweeping = sweep()
      // A git start takes far longer than the file reads before a sweep that listed up front would list.
      await git(repo, '--version')
      processes = [realpathSync(ws!.root)]
    })
    expect(await sweeping).toBe(false)
    expect(existsSync(ws!.root)).toBe(true)
    expect(tidiedAt(id)).toBeNull()
    expect(logs).toEqual([])
  })

  it('stops before it stages what was left once a process opens in the worktree after the plain removal found it', async () => {
    const { id, ws, branch } = await finishedItem()
    writeFileSync(join(ws!.root, 'added.txt'), 'new file\n')
    const tip = await git(repo, 'rev-parse', branch!)
    let listed = 0
    // The listing right before the plain removal (which git refuses) finds nothing; a terminal opens right after.
    expect(await sweep({ listProcesses: async () => listing(++listed > 1 ? [realpathSync(ws!.root)] : []) })).toBe(false)
    expect(listed).toBe(2)
    expect(await git(repo, 'rev-parse', branch!)).toBe(tip)
    expect(await git(ws!.root, 'status', '--porcelain')).toBe('?? added.txt')
    expect(tidiedAt(id)).toBeNull()
    expect(logs).toEqual([])
  })

  it('stages nothing onto another branch the user checked out there after it read which one was', async () => {
    const { id, ws, branch } = await finishedItem()
    writeFileSync(join(ws!.root, 'added.txt'), 'new file\n')
    const tip = await git(repo, 'rev-parse', branch!)
    let listed = 0
    const swept = await sweep({
      listProcesses: async () => {
        // Right before staging, a branch of the user's is checked out there (what was left comes along).
        if (++listed === 2) await git(ws!.root, 'checkout', '-q', '-b', 'mine')
        return listing([])
      },
    })
    expect(swept).toBe(false)
    expect(await git(repo, 'rev-parse', 'mine')).toBe(tip)
    expect(await git(repo, 'rev-parse', branch!)).toBe(tip)
    expect(await git(ws!.root, 'status', '--porcelain')).toBe('?? added.txt')
    expect(tidiedAt(id)).toBeNull()
    expect(logs).toEqual([expect.stringMatching(new RegExp(`shift item ${id}: could not tidy it: Its worktree has mine checked out, not its own branch ${branch}`))])
  })

  it.each([
    ['before it read which one was', false],
    ['in the repository\'s turn, right before the removal', true],
  ])('leaves a clean worktree where the user checked out a branch of their own %s', async (_when, late) => {
    const { id, ws, branch } = await finishedItem()
    const tip = await git(repo, 'rev-parse', branch!)
    if (!late) await git(ws!.root, 'checkout', '-q', '-b', 'mine')
    let listed = 0
    const swept = await sweep({
      listProcesses: async () => {
        // The first listing is the removal's own, in the repository's turn.
        if (late && ++listed === 1) await git(ws!.root, 'checkout', '-q', '-b', 'mine')
        return listing([])
      },
    })
    expect(swept).toBe(false)
    expect(existsSync(ws!.root)).toBe(true)
    expect(await git(ws!.root, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('mine')
    expect(await git(repo, 'rev-parse', branch!)).toBe(tip)
    expect(tidiedAt(id)).toBeNull()
    expect(logs).toEqual([expect.stringMatching(new RegExp(`shift item ${id}: could not tidy it: Its worktree has mine checked out, not its own branch ${branch}`))])
  })

  it('stops before it removes a worktree whose session started after it was checked', async () => {
    const { id, ws } = await finishedItem()
    const session = sessionOf(id, ws!.folder, 9)
    expect(
      await sweep({
        // Listed after the store was read: the user replied to the session meanwhile.
        listProcesses: async () => {
          setRunStatus(db, session, 'running', { allowTerminal: true })
          return listing([])
        },
      }),
    ).toBe(false)
    expect(existsSync(ws!.root)).toBe(true)
    expect(tidiedAt(id)).toBeNull()
    expect(logs).toEqual([])
  })

  it('tells a worktree went as it goes, though the step after it fails', async () => {
    const { id, ws, branch } = await finishedItem()
    // A lock git left on the branch's ref: its delete fails.
    writeFileSync(join(repo, '.git', 'refs', 'heads', `${branch!}.lock`), '')
    expect(await sweep()).toBe(true)
    expect(existsSync(ws!.root)).toBe(false)
    expect(await branches()).toContain(branch)
    expect(tidiedAt(id)).toBeNull()
    expect(logs).toEqual([expect.stringMatching(new RegExp(`shift item ${id}: could not tidy it: git branch failed`))])
  })

  it('forgets what it read of a removed worktree as a git folder', async () => {
    const { ws } = await finishedItem()
    expect(gitPointerOf(ws!.folder)).toMatchObject({ refused: false, pointer: { commonDir: expect.any(String) } })
    await sweep()
    expect(gitPointerOf(ws!.folder)).toEqual({ refused: false, pointer: null })
  })

  it("leaves the entry git keeps for a worktree deleted by hand while its branch is checked out in the user's own, then deletes the branch once that goes", async () => {
    const { id, ws, branch } = await finishedItem()
    // The session left its worktree on no branch; the user checked the branch out to look at it; the folder was deleted.
    await git(ws!.root, 'checkout', '-q', '--detach')
    const review = join(root, 'review')
    await git(repo, 'worktree', 'add', '-q', review, branch!)
    rmSync(ws!.root, { recursive: true, force: true })
    expect(await sweep()).toBe(false)
    expect(await branches()).toContain(branch)
    expect(await git(repo, 'worktree', 'list')).toContain(realOf(ws!.root))
    expect(logs).toEqual([])
    await git(repo, 'worktree', 'remove', review)
    await sweep()
    expect(await branches()).not.toContain(branch)
    expect(tidiedAt(id)).toBe(now)
  })

  it('never reads a worktree whose .git went as the repository above it', async () => {
    // The data root inside a repository (a home folder kept in git, say).
    await git(home, 'init', '-q', '-b', 'main')
    await git(home, 'commit', '-q', '--allow-empty', '-m', 'home')
    const { id, ws } = await finishedItem()
    rmSync(join(ws!.root, '.git'))
    expect(await sweep()).toBe(false)
    expect(existsSync(ws!.root)).toBe(true)
    expect(tidiedAt(id)).toBeNull()
    expect(logs).toEqual([expect.stringMatching(new RegExp(`shift item ${id}: could not tidy it: git rev-parse failed: .*not a git repository`))])
  })
})

describe('deleteBranchAt', () => {
  it('deletes a branch at the commit the checks passed, and makes one that moved on meanwhile again where it was', async () => {
    const tip = await git(repo, 'rev-parse', 'HEAD')
    await git(repo, 'branch', 'feature', tip)
    expect(await deleteBranchAt(join(repo, '.git'), 'feature', tip)).toBe(true)
    expect(await branches()).toEqual(['main'])
    await git(repo, 'branch', 'feature', tip)
    await git(repo, 'commit', '-q', '--allow-empty', '-m', 'later')
    const later = await git(repo, 'rev-parse', 'HEAD')
    await git(repo, 'branch', '-f', 'feature', later)
    expect(await deleteBranchAt(join(repo, '.git'), 'feature', tip)).toBe(false)
    expect(await git(repo, 'rev-parse', 'feature')).toBe(later)
  })
})
