// @vitest-environment node
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setBackgroundAccess } from '../../../src/main/backgroundAccess'
import { GIT_RECENT_MS } from '../../../src/main/git/progress'
import { transcriptOf, WorkFolderFollower } from '../../../src/main/git/workFolders'
import { dbPath } from '../../../src/main/paths'
import { CLAUDE_TAIL_BYTES, readClaudeCwd } from '../../../src/main/providers/claude/history'
import { openDb } from '../../../src/main/store/db'
import { upsertExternalSession } from '../../../src/main/store/external'
import { gitProbeFolders } from '../../../src/main/store/gitProgress'
import { type FollowedSession, followedSessions, pruneWorkFolders, setWorkFolder, workFolderOf } from '../../../src/main/store/workFolders'

const REPO = '/Users/placeholder/fixture/repo'
const WORKTREE = `${REPO}/.claude/worktrees/feat`
const REF = 'fa241ef6-2160-48a7-a2ce-1a67b912eb4a'

const line = (o: Record<string, unknown>) => JSON.stringify(o)
const entry = (cwd: string, extra: Record<string, unknown> = {}) =>
  line({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'Placeholder answer' }] }, cwd, ...extra })

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-work-folder-'))
})
afterEach(() => {
  setBackgroundAccess(() => true)
  rmSync(dir, { recursive: true, force: true })
})

describe('readClaudeCwd', () => {
  const file = (lines: string[], trailing = '\n') => {
    const path = join(dir, `${REF}.jsonl`)
    writeFileSync(path, lines.join('\n') + trailing)
    return path
  }
  const read = (path: string) => readClaudeCwd(path, statSync(path).size)

  it("reads the newest main-thread line's cwd: the worktree a session entered", async () => {
    expect(await read(file([entry(REPO), entry(REPO), entry(WORKTREE), line({ type: 'worktree-state', worktreeSession: null })]))).toBe(WORKTREE)
  })

  it('reads the folder it moved back to after leaving a worktree', async () => {
    expect(await read(file([entry(REPO), entry(WORKTREE), entry(REPO)]))).toBe(REPO)
  })

  it("passes over a subagent's line (its own cwd) and a last line still being written", async () => {
    const path = file([entry(REPO), entry(WORKTREE), entry('/elsewhere/agent-tree', { isSidechain: true })], '\n' + entry('/cut').slice(0, 40))
    expect(await read(path)).toBe(WORKTREE)
  })

  it('reads only up to the size it is given: bytes written since are the next read', async () => {
    const path = file([entry(REPO)])
    const size = statSync(path).size
    appendFileSync(path, entry(WORKTREE) + '\n')
    expect(await readClaudeCwd(path, size)).toBe(REPO)
  })

  it('reads a line cut across read chunks whole, and passes over one too long to read (a large tool result)', async () => {
    const long = entry(WORKTREE, { message: { role: 'user', content: 'x'.repeat(150 * 1024) } })
    expect(await read(file([entry('/first'), long]))).toBe(WORKTREE)
    const huge = entry('/huge', { message: { role: 'user', content: 'y'.repeat(400 * 1024) } })
    expect(await read(file([entry(REPO), huge]))).toBe(REPO)
  })

  it('reads at most the tail: a cwd only before it is none, as is a transcript naming none', async () => {
    const filler = line({ type: 'progress', data: 'z'.repeat(200 * 1024) })
    const fillers = Array.from({ length: Math.ceil(CLAUDE_TAIL_BYTES / (200 * 1024)) + 1 }, () => filler)
    expect(await read(file([entry(WORKTREE), ...fillers]))).toBeNull()
    expect(await read(file([line({ type: 'summary' })]))).toBeNull()
  })
})

describe('WorkFolderFollower', () => {
  const START = 1_000_000_000
  const session = (nativeRef: string, activity = START): FollowedSession => ({ nativeRef, folder: REPO, workFolder: null, activity })
  function setup(opts: { sessions?: FollowedSession[]; cwd?: string | null; path?: string | null } = {}) {
    const sizes = new Map<string, number>([['/t/a.jsonl', 10]])
    const deps = {
      sessions: vi.fn((_since: number) => opts.sessions ?? [session('a')]),
      set: vi.fn((_s: FollowedSession, _f: string) => true),
      prune: vi.fn((_listed: string[]) => false),
      projectsDir: () => '/t',
      find: vi.fn(async (_s: FollowedSession, _dir: string) => (opts.path === undefined ? '/t/a.jsonl' : opts.path)),
      read: vi.fn(async (_p: string, _size: number) => (opts.cwd === undefined ? WORKTREE : opts.cwd)),
      size: vi.fn(async (p: string) => sizes.get(p) ?? null),
      now: () => START,
      log: vi.fn(),
    }
    return { follower: new WorkFolderFollower(deps), deps, sizes }
  }

  it('records where a session works now from its transcript, and reads it again only once its size changed', async () => {
    const { follower, deps, sizes } = setup()
    expect(await follower.follow(0)).toBe(true)
    expect(deps.set).toHaveBeenCalledWith(session('a'), WORKTREE)
    expect(deps.read).toHaveBeenCalledWith('/t/a.jsonl', 10)
    expect(await follower.follow(0)).toBe(false)
    expect(deps.read).toHaveBeenCalledTimes(1)
    sizes.set('/t/a.jsonl', 20)
    await follower.follow(0)
    expect(deps.read).toHaveBeenLastCalledWith('/t/a.jsonl', 20)
  })

  it('reads a transcript again at its new path once it moved (the CLI moves it into the worktree project folder)', async () => {
    const { follower, deps, sizes } = setup()
    await follower.follow(0)
    sizes.set('/t/moved.jsonl', 10)
    deps.find.mockResolvedValue('/t/moved.jsonl')
    await follower.follow(0)
    expect(deps.read).toHaveBeenLastCalledWith('/t/moved.jsonl', 10)
  })

  it('changes nothing for a session with no transcript, or one whose transcript names no folder', async () => {
    const none = setup({ path: null })
    expect(await none.follower.follow(0)).toBe(false)
    expect(none.deps.read).not.toHaveBeenCalled()
    const nameless = setup({ cwd: null })
    expect(await nameless.follower.follow(0)).toBe(false)
    expect(nameless.deps.set).not.toHaveBeenCalled()
  })

  it('looks for a missing transcript again only once its session was active again', async () => {
    const sessions = [session('a')]
    const { follower, deps } = setup({ sessions, path: null })
    await follower.follow(0)
    await follower.follow(0)
    expect(deps.find).toHaveBeenCalledTimes(1)
    sessions[0] = session('a', START + 1)
    await follower.follow(0)
    expect(deps.find).toHaveBeenCalledTimes(2)
  })

  it('visits a session idle over the hour once per launch, and a recent one on every pass', async () => {
    const { follower, deps } = setup({ sessions: [session('idle', START - GIT_RECENT_MS - 1), session('recent')] })
    await follower.follow(0)
    await follower.follow(0)
    expect(deps.find.mock.calls.map(([s]) => s.nativeRef)).toEqual(['idle', 'recent', 'recent'])
  })

  it("looks for nothing while background work may not touch Claude's projects folder, and follows every session once it may", async () => {
    setBackgroundAccess((p) => p !== '/t')
    const { follower, deps } = setup({ sessions: [session('idle', START - GIT_RECENT_MS - 1)] })
    expect(await follower.follow(0)).toBe(false)
    expect(deps.find).not.toHaveBeenCalled()
    setBackgroundAccess(() => true)
    expect(await follower.follow(0)).toBe(true)
    expect(deps.read).toHaveBeenCalledTimes(1)
  })

  it('prunes the working folders of sessions no longer listed before each pass, a pruned row counting as a change', async () => {
    const { follower, deps } = setup({ cwd: null })
    deps.prune.mockReturnValueOnce(true)
    expect(await follower.follow(42)).toBe(true)
    expect(deps.sessions).toHaveBeenCalledWith(42)
    expect(deps.prune).toHaveBeenCalledWith(['a'])
    expect(await follower.follow(42)).toBe(false)
  })

  it('stops once told to: nothing more is looked for, and a read that finishes after the stop stores nothing', async () => {
    const stopped = setup()
    expect(await stopped.follower.follow(0, () => true)).toBe(false)
    expect(stopped.deps.find).not.toHaveBeenCalled()
    let stop = false
    const midway = setup()
    midway.deps.read.mockImplementation(async () => {
      stop = true
      return WORKTREE
    })
    expect(await midway.follower.follow(0, () => stop)).toBe(false)
    expect(midway.deps.set).not.toHaveBeenCalled()
  })

  it('logs a failed read once while it fails the same way, tries again once the session was active again, and the others still follow', async () => {
    const sessions = [session('bad'), session('a')]
    const { follower, deps, sizes } = setup({ sessions })
    sizes.set('/t/bad.jsonl', 10)
    deps.find.mockImplementation(async (s) => `/t/${s.nativeRef}.jsonl`)
    deps.read.mockImplementation(async (p) => {
      if (p === '/t/bad.jsonl') throw new Error('EACCES')
      return WORKTREE
    })
    expect(await follower.follow(0)).toBe(true)
    await follower.follow(0)
    expect(deps.read.mock.calls.filter(([p]) => p === '/t/bad.jsonl')).toHaveLength(1)
    sessions[0] = session('bad', START + 1)
    await follower.follow(0)
    expect(deps.read.mock.calls.filter(([p]) => p === '/t/bad.jsonl')).toHaveLength(2)
    expect(deps.log).toHaveBeenCalledTimes(1)
    expect(deps.log.mock.calls[0]![0]).toContain('bad')
    expect(deps.set).toHaveBeenCalledTimes(1)
  })
})

describe('following a real transcript into the store', () => {
  let db: DatabaseSync
  beforeEach(() => {
    process.env['ORBIT_HOME'] = dir
    db = openDb(dbPath())
  })
  afterEach(() => {
    db.close()
    delete process.env['ORBIT_HOME']
  })

  /** The CLI's project folder for `folder`: its path with every character but a letter or digit made `-`. */
  const projectDir = (projects: string, folder: string) => join(projects, folder.replace(/[^A-Za-z0-9]/g, '-'))
  const follower = (projects: string) =>
    new WorkFolderFollower({
      sessions: (since) => followedSessions(db, since),
      set: (s, folder) => setWorkFolder(db, s.nativeRef, s.folder, folder),
      prune: (listed) => pruneWorkFolders(db, listed),
      projectsDir: () => projects,
    })

  it('a session that entered a worktree is probed there, and back in its start folder once it left', async () => {
    const projects = join(dir, 'projects')
    mkdirSync(projectDir(projects, REPO), { recursive: true })
    mkdirSync(projectDir(projects, WORKTREE), { recursive: true })
    const started = join(projectDir(projects, REPO), `${REF}.jsonl`)
    writeFileSync(started, entry(REPO) + '\n')
    upsertExternalSession(db, { provider: 'claude', nativeRef: REF, folder: REPO, title: null, firstMessage: 'go', lastActivityAt: Date.now() })
    const following = follower(projects)
    expect(await following.follow(0)).toBe(false)
    expect(gitProbeFolders(db, 0).map((f) => f.folder)).toEqual([REPO])

    // The session enters a worktree, and the CLI moves its transcript into that worktree's project folder.
    appendFileSync(started, entry(WORKTREE) + '\n')
    const moved = join(projectDir(projects, WORKTREE), `${REF}.jsonl`)
    renameSync(started, moved)
    process.env['CLAUDE_PROJECTS_DIR'] = projects
    try {
      expect(await following.follow(0)).toBe(true)
    } finally {
      delete process.env['CLAUDE_PROJECTS_DIR']
    }
    expect(workFolderOf(db, 'claude', REF, REPO)).toBe(WORKTREE)
    expect(gitProbeFolders(db, 0).map((f) => f.folder)).toEqual([WORKTREE])

    appendFileSync(moved, entry(REPO) + '\n')
    expect(await following.follow(0)).toBe(true)
    expect(gitProbeFolders(db, 0).map((f) => f.folder)).toEqual([REPO])
  })

  it("never follows a Cowork session into its VM: its folder stays the one Chad selected, and its git chip reads there", async () => {
    const projects = join(dir, 'projects')
    mkdirSync(projects)
    const cowork = join(dir, 'cowork')
    const org = join(cowork, 'acct', 'org')
    const vmProjects = join(org, 'local_cw1', '.claude', 'projects', '-sessions-vm1')
    mkdirSync(vmProjects, { recursive: true })
    writeFileSync(join(org, 'local_cw1.json'), JSON.stringify({ cliSessionId: REF, vmProcessName: 'vm1', userSelectedFolders: [REPO] }))
    // Cowork's transcript names the VM's root as its cwd, a path that is nowhere on this Mac.
    writeFileSync(join(vmProjects, `${REF}.jsonl`), entry('/sessions/vm1') + '\n')
    upsertExternalSession(db, { provider: 'claude', nativeRef: REF, folder: REPO, title: null, firstMessage: 'go', lastActivityAt: Date.now(), startedIn: 'cowork' })
    expect(followedSessions(db, 0)).toEqual([])
    const before = process.env['CLAUDE_COWORK_SESSIONS_DIR']
    process.env['CLAUDE_COWORK_SESSIONS_DIR'] = cowork
    try {
      expect(await follower(projects).follow(0)).toBe(false)
    } finally {
      process.env['CLAUDE_COWORK_SESSIONS_DIR'] = before
    }
    expect(workFolderOf(db, 'claude', REF, REPO)).toBe(REPO)
    expect(gitProbeFolders(db, 0).map((f) => f.folder)).toEqual([REPO])
  })

  it("finds a transcript in the project folder of where the session works, then where it started, else by a search", async () => {
    const projects = join(dir, 'projects')
    const at = (folder: string) => {
      mkdirSync(folder, { recursive: true })
      const path = join(folder, `${REF}.jsonl`)
      writeFileSync(path, entry(REPO) + '\n')
      return path
    }
    const moved: FollowedSession = { nativeRef: REF, folder: REPO, workFolder: WORKTREE, activity: 0 }
    const inWorktree = at(projectDir(projects, WORKTREE))
    expect(await transcriptOf(moved, projects)).toBe(inWorktree)
    rmSync(inWorktree)
    const inRepo = at(projectDir(projects, REPO))
    expect(await transcriptOf(moved, projects)).toBe(inRepo)
    rmSync(inRepo)
    const elsewhere = at(join(projects, '-somewhere-else'))
    process.env['CLAUDE_PROJECTS_DIR'] = projects
    try {
      expect(await transcriptOf(moved, projects)).toBe(elsewhere)
      expect(await transcriptOf({ ...moved, nativeRef: '../escape' }, projects)).toBeNull()
    } finally {
      delete process.env['CLAUDE_PROJECTS_DIR']
    }
  })
})
