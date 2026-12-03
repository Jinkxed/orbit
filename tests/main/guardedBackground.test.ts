// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The regression net for Orbit's rule on guarded folders: with nothing granted, the work a launch does on its own
 * touches nothing under ~/Documents. Every fs call (node:fs, node:fs/promises), every process start and the git probe
 * that names a path there is recorded and refused, as macOS would refuse it.
 */
const net = vi.hoisted(() => {
  const state = { guarded: '', touched: [] as string[] }
  const inside = (v: unknown): v is string => typeof v === 'string' && state.guarded !== '' && (v === state.guarded || v.startsWith(`${state.guarded}/`))
  /** The first argument naming a guarded path, looking one level into option objects (a child process's cwd). */
  const hit = (args: unknown[]): string | undefined => {
    for (const a of args) {
      if (inside(a)) return a
      if (Array.isArray(a)) {
        const found = a.find(inside)
        if (found) return found
      } else if (a && typeof a === 'object' && inside((a as { cwd?: unknown }).cwd)) return (a as { cwd: string }).cwd
    }
    return undefined
  }
  const refusal = (what: string) => Object.assign(new Error(`EPERM: operation not permitted, ${what}`), { code: 'EPERM' })
  /** `mod` with each function refusing a guarded path: by rejecting when `async`, else by throwing. */
  const wrap = <T extends Record<string, unknown>>(mod: T, async: boolean): T => {
    const out: Record<string, unknown> = { ...mod }
    for (const [name, fn] of Object.entries(mod)) {
      if (typeof fn !== 'function' || /^[A-Z]/.test(name)) continue
      out[name] = function (this: unknown, ...args: unknown[]) {
        const path = hit(args)
        if (path === undefined) return (fn as (...a: unknown[]) => unknown).apply(this, args)
        state.touched.push(`${name} ${path}`)
        if (async) return Promise.reject(refusal(name))
        throw refusal(name)
      }
    }
    return out as T
  }
  return { state, inside, wrap }
})

vi.mock('node:fs', async (actual) => {
  const fs = await actual<typeof import('node:fs')>()
  const wrapped = net.wrap(fs as unknown as Record<string, unknown>, false)
  return { ...wrapped, default: wrapped }
})
vi.mock('node:fs/promises', async (actual) => {
  const fsp = await actual<typeof import('node:fs/promises')>()
  const wrapped = net.wrap(fsp as unknown as Record<string, unknown>, true)
  return { ...wrapped, default: wrapped }
})
vi.mock('node:child_process', async (actual) => {
  const cp = await actual<typeof import('node:child_process')>()
  const wrapped = net.wrap(cp as unknown as Record<string, unknown>, false)
  return { ...wrapped, default: wrapped }
})
// git reads a repository's git data wherever its `.git` points: the probe counts as touching that place too.
vi.mock('../../src/main/git/probe', async (actual) => {
  const probe = await actual<typeof import('../../src/main/git/probe')>()
  const { readFileSync } = await vi.importActual<typeof import('node:fs')>('node:fs')
  const { join, resolve } = await import('node:path')
  const gitDirOf = (folder: string): string | null => {
    try {
      const to = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(folder, '.git'), 'utf8'))?.[1]
      return to ? resolve(folder, to) : null
    } catch {
      return null
    }
  }
  return {
    ...probe,
    probeGit: async (folder: string) => {
      const reads = [folder, gitDirOf(folder)].find(net.inside)
      if (reads) net.state.touched.push(`probeGit ${reads}`)
      return null
    },
    landedAfterRemoval: async (commonDir: string) => {
      if (net.inside(commonDir)) net.state.touched.push(`landedAfterRemoval ${commonDir}`)
      return false
    },
  }
})

const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const { join } = await import('node:path')
const { setBackgroundAccess } = await import('../../src/main/backgroundAccess')
const { FolderGrants } = await import('../../src/main/folderGrant')
const { GitProgressPoller } = await import('../../src/main/git/progress')
const { HousekeeperJobs } = await import('../../src/main/housekeeper-jobs')
const { looseRunRows, outsideRows } = await import('../../src/main/outside/file')
const { dbPath } = await import('../../src/main/paths')
const { recentFolders } = await import('../../src/main/sessions')
const { currentVersions, recordVersions } = await import('../../src/main/store/artifacts')
const { openDb } = await import('../../src/main/store/db')
const { upsertExternalSession } = await import('../../src/main/store/external')
const { createGoal } = await import('../../src/main/store/goals')
const { forgetGitProgress, gitProbeFolders, markGitGone, pruneGitProgress, storedGit, writeGitProgress } = await import('../../src/main/store/gitProgress')
const { appendEvent, createStepAndRun } = await import('../../src/main/store/runs')

let root: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-guarded-')))
  process.env['ORBIT_HOME'] = join(root, 'orbit')
  net.state.touched.length = 0
})
afterEach(() => {
  net.state.guarded = ''
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

describe("a launch's background work with no guarded folder granted", () => {
  it('touches nothing under ~/Documents: lists, git progress, artifact scans and checks, recent folders', async () => {
    const home = join(root, 'home')
    const docs = join(home, 'Documents')
    const db = openDb(dbPath())
    const NOW = Date.now()
    const runIn = (goalId: string | null, folder: string) =>
      createStepAndRun(db, { goalId, instruction: 'x', action: null, provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder })
    const session = (ref: string, folder: string) =>
      upsertExternalSession(db, { provider: 'claude', nativeRef: ref, folder, title: 'T', firstMessage: 'x', lastActivityAt: NOW })

    // A checkout in ~/Documents with a linked worktree beside it, and a worktree of it outside (the Codex app's layout).
    mkdirSync(join(docs, 'app/.git/worktrees/feat'), { recursive: true })
    mkdirSync(join(docs, 'app/.git/worktrees/away'), { recursive: true })
    mkdirSync(join(docs, 'app-feat/src'), { recursive: true })
    writeFileSync(join(docs, 'app-feat/.git'), `gitdir: ${docs}/app/.git/worktrees/feat\n`)
    const away = join(home, '.codex/worktrees/away/app')
    mkdirSync(away, { recursive: true })
    writeFileSync(join(away, '.git'), `gitdir: ${docs}/app/.git/worktrees/away\n`)
    // A goal whose home and run are there, its run's tool writes there, its files recorded before.
    const goal = createGoal(db, { title: 'G', icon: 'rocket', color: 'blue' })
    db.prepare('UPDATE goals SET home_folder = ? WHERE id = ?').run(join(docs, 'goal'), goal.id)
    mkdirSync(join(docs, 'goal'), { recursive: true })
    writeFileSync(join(docs, 'goal/notes.md'), 'notes')
    const goalRun = runIn(goal.id, join(docs, 'app'))
    await recordVersions(db, goal.id, goalRun.id, [join(docs, 'goal/notes.md')], 'user')
    appendEvent(db, goalRun.id, { type: 'tool.started', name: 'Write', summary: 'x', paths: [join(docs, 'app/out.md'), 'rel.md'] })
    db.prepare("UPDATE runs SET status = 'completed', ended_at = ?, last_event_at = ?, artifacts_scanned_at = NULL WHERE id = ?").run(NOW, NOW, goalRun.id)
    // A board run and outside sessions working there, one in the worktree outside, one in a removed worktree whose
    // repository's common dir is there.
    runIn(null, join(docs, 'app-feat/src'))
    session('00000000-0000-4000-8000-0000000000a1', join(docs, 'app'))
    session('00000000-0000-4000-8000-0000000000a2', away)
    const removed = join(root, 'removed-wt')
    session('00000000-0000-4000-8000-0000000000a3', removed)
    writeGitProgress(db, removed, {
      branch: 'feat', headSha: 'abcdef0123456789abcdef0123456789abcdef01', state: 'committed', changed: 0, ahead: 1, base: 'main',
      commonDir: join(docs, 'app/.git'), toplevel: removed,
    })

    // The launch: nothing granted, then every pass that runs on its own.
    const grants = new FolderGrants(db, home)
    setBackgroundAccess(
      (path) => grants.mayTouch(path),
      () => grants.allGranted(),
    )
    net.state.guarded = docs
    outsideRows(db, home, [])
    looseRunRows(db, home, [])
    await new GitProgressPoller(() => {}, {
      folders: (since) => gitProbeFolders(db, since),
      stored: (folder) => storedGit(db, folder),
      write: (folder, reading) => writeGitProgress(db, folder, reading),
      markGone: (folder, merged) => markGitGone(db, folder, merged),
      forget: (folder) => forgetGitProgress(db, folder),
      prune: (listed) => pruneGitProgress(db, listed),
      log: () => {},
    }).refreshNow()
    const jobs = new HousekeeperJobs(db, () => null, () => {}, { log: () => {} })
    jobs.rescanUnscanned()
    await jobs.idle()
    await currentVersions(db, goal.id, 'background')
    recentFolders(db, 'background')

    expect(net.state.touched).toEqual([])
    db.close()
  })
})
