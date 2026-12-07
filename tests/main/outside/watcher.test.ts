// @vitest-environment node
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Housekeeper, HousekeepingTask } from '../../../src/main/housekeeping/types'
import { validate } from '../../../src/main/housekeeping/prompts'
import { outsideRows } from '../../../src/main/outside/file'
import { claudeSource, listClaudeSessions } from '../../../src/main/outside/sources/claude'
import type { AppState, OutsideSession, SessionSource } from '../../../src/main/outside/sources/types'
import { loadSuggestContext, suggestGoal } from '../../../src/main/outside/suggest'
import {
  cursorKey, FIRST_SCAN_WINDOW_MS, type RowDataChange, SessionWatcher, SUGGEST_PER_SCAN, SUGGEST_RETRY_MS, SUGGEST_WINDOW_MS, WAITING_PER_SCAN, type WatcherDeps,
} from '../../../src/main/outside/watcher'
import type { ProviderHistory, ProviderHistoryTurn } from '../../../src/main/providers/types'
import { RECENT_MS } from '../../../src/shared/outside'
import { type DesktopFields, type ProviderDeps, REAL_SOURCES, watcherDeps } from './fakeSources'
import { dbPath, orbitHome } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { getExternalSession, listExternalSessions, markDismissed, markFiled, upsertExternalSession, waitingDue } from '../../../src/main/store/external'
import { createGoal, markDone } from '../../../src/main/store/goals'
import { createStepAndRun, getRun, setNativeRef } from '../../../src/main/store/runs'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import { costsBySession } from '../../../src/main/store/costs'
import { storedRoutines } from '../../../src/main/store/routines'
import { scansOf, setScan } from '../../../src/main/store/scans'
import { ticketsForSession } from '../../../src/main/store/tickets'
import { http, listBody, trigger, TRIGGER_ID, triggerCall, triggerResult } from '../tickets/routineFixtures'

const NOW = Date.parse('2026-11-26T12:00:00Z')
const FOLDER = '/Users/placeholder/fixture/outside'

/** Claude desktop metadata for one session: nothing set unless given. */
const desktopMetaOf = (over: Partial<DesktopFields> = {}): DesktopFields => ({
  title: null,
  desktopSessionId: null,
  lastFocusedAt: null,
  awaitingPerson: false,
  parentRef: null,
  cwd: null,
  archived: false,
  scheduledTaskId: null,
  scheduled: false,
  startedAt: null,
  turnOpen: false,
  ...over,
})

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-watcher-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

let refs = 0
const claude = (over: Partial<OutsideSession> = {}): OutsideSession => ({
  provider: 'claude',
  nativeRef: `0000000${refs}-0000-4000-8000-${String(++refs).padStart(12, '0')}`,
  folder: FOLDER,
  title: null,
  firstMessage: 'Placeholder outside ask',
  lastActivityAt: NOW - 60_000,
  startedIn: 'claude',
  excluded: null,
  archived: false,
  scheduled: false,
  ...over,
})
const codex = (over: Partial<OutsideSession> = {}): OutsideSession => ({
  provider: 'codex',
  nativeRef: `019a0000-0000-7000-8000-${String(++refs).padStart(12, '0')}`,
  folder: FOLDER,
  title: null,
  firstMessage: 'Placeholder codex ask',
  lastActivityAt: NOW - 60_000,
  startedIn: 'codex_app',
  excluded: null,
  ...over,
})

function goal(title: string, homeFolder: string | null = null): string {
  const g = createGoal(db, { title, icon: 'circle', color: 'blue' })
  if (homeFolder) db.prepare('UPDATE goals SET home_folder = ? WHERE id = ?').run(homeFolder, g.id)
  return g.id
}

function run(goalId: string, folder: string, at: number, opts: { nativeRef?: string; action?: string | null } = {}): string {
  const r = createStepAndRun(db, {
    goalId,
    instruction: 'Placeholder instruction',
    action: opts.action ?? null,
    provider: 'claude',
    model: 'placeholder-model',
    effort: null,
    permissionProfile: 'auto',
    folder,
  })
  db.prepare('UPDATE runs SET started_at = ?, last_event_at = ? WHERE id = ?').run(at, at, r.id)
  if (opts.nativeRef) setNativeRef(db, r.id, opts.nativeRef)
  return r.id
}

/**
 * A housekeeper that answers `task` (suggest_goal unless given) with `answer`, awaited so a test can hold it, and
 * records each input it was given.
 */
function fakeHousekeeper(answer: (input: string) => unknown, expected: HousekeepingTask = 'suggest_goal') {
  const inputs: string[] = []
  const hk: Housekeeper = {
    async run<T>(task: HousekeepingTask, input: string) {
      if (task !== expected) throw new Error(`unexpected task ${task}`)
      inputs.push(input)
      const value = await answer(input)
      if (!validate(task, value)) throw new Error(`housekeeping ${task}: malformed model output`)
      return { value: value as T, model: 'fake', backend: 'claude', ms: 1 }
    },
  }
  return { hk, inputs }
}

function watcher(over: Partial<Omit<WatcherDeps, 'sources'>> & ProviderDeps = {}) {
  const changes: number[] = []
  const w = new SessionWatcher(db, watcherDeps({
    listClaude: async () => [],
    listCodex: async () => [],
    housekeeper: () => null,
    onChange: () => changes.push(1),
    now: () => NOW,
    log: () => {},
    ...over,
  }))
  return { w, changes }
}

describe('SessionWatcher exclusions', () => {
  it('orbit runs are never listed', async () => {
    const g = goal('Placeholder goal')
    const orbitClaude = claude()
    const orbitCodex = codex()
    run(g, '/Users/placeholder/fixture/run', NOW - 5_000, { nativeRef: orbitClaude.nativeRef })
    run(g, '/Users/placeholder/fixture/run', NOW - 4_000, { nativeRef: orbitCodex.nativeRef })
    const keep = [claude({ startedIn: 'terminal' }), claude({ excluded: null }), codex({ startedIn: 'terminal', excluded: null })]
    const { w, changes } = watcher({
      listClaude: async () => [
        orbitClaude,
        claude({ archived: true }),
        claude({ scheduled: true }),
        claude({ excluded: 'sdk entry point' }),
        claude({ excluded: 'sdk entry point' }),
        keep[0]!,
        keep[1]!,
      ],
      listCodex: async () => [orbitCodex, codex({ excluded: 'orbit thread' }), codex({ excluded: 'non-interactive source' }), codex({ excluded: 'non-interactive source' }), keep[2]!],
    })

    expect(await w.scan()).toBe(3)

    expect(listExternalSessions(db).map((s) => s.nativeRef).sort()).toEqual(keep.map((s) => s.nativeRef).sort())
    expect(changes).toHaveLength(1)
  })

  it('a Tasks session ref is excluded from the board', async () => {
    const forYou = claude()
    db.prepare('INSERT INTO for_you_session (provider, model, native_ref, started_at) VALUES (?, ?, ?, ?)').run(
      'claude',
      'claude-opus-4-7',
      forYou.nativeRef,
      NOW,
    )
    const keep = claude({ startedIn: 'terminal' })
    const { w } = watcher({ listClaude: async () => [forYou, keep] })

    expect(await w.scan()).toBe(1)

    expect(listExternalSessions(db).map((s) => s.nativeRef)).toEqual([keep.nativeRef])
  })

  it('removes a new row once an orbit run takes its native ref', async () => {
    const g = goal('Placeholder goal')
    const s = codex()
    const { id } = upsertExternalSession(db, s)
    run(g, '/Users/placeholder/fixture/run', NOW, { nativeRef: s.nativeRef })
    const { w } = watcher()

    await w.scan()

    expect(getExternalSession(db, id)).toBeNull()
  })

  it('comparison and temp folders are excluded; Claude desktop scratch workspaces and other folders are kept', async () => {
    const tmp = tmpdir()
    const keep = claude({ folder: '/Users/placeholder/fixture/work' })
    const desktopScratch = claude({ folder: join(homedir(), 'Library', 'Application Support', 'Claude', 'scratch-workspaces', 'a', 'b') })
    const { w } = watcher({
      listClaude: async () => [
        claude({ folder: join(orbitHome(), 'comparisons', 'run-1') }),
        claude({ folder: join(orbitHome(), 'comparisons', 'run-2', 'nested') }),
        claude({ folder: join(tmp, 'orbit-housekeeping-abc123') }),
        claude({ folder: join(realpathSync(tmp), 'orbit-housekeeping-def456') }),
        claude({ folder: join(tmp, 'orbit-live-claude-xyz') }),
        claude({ folder: join(tmp, 'orbit-claude-fixture-2') }),
        claude({ folder: join('/tmp', 'claude-502', 'some-session', 'scratchpad', 'probe') }),
        claude({ folder: join(realpathSync('/tmp'), 'orbit-accept-pqr', 'projects', 'x') }),
        claude({ folder: join(tmp, 'tmp.0oteC2TCHf') }),
        claude({ folder: realpathSync('/tmp') }),
        keep,
        desktopScratch,
      ],
      listCodex: async () => [
        codex({ folder: join(tmp, 'orbit-housekeeping-ghi789', 'sub') }),
        codex({ folder: join(tmp, 'orbit-smoke-jkl012') }),
        codex({ folder: join(realpathSync(tmp), 'orbit-accept-mno345', 'projects', 'compare') }),
      ],
    })

    expect(await w.scan()).toBe(2)
    expect(listExternalSessions(db).map((s) => s.nativeRef).sort()).toEqual([keep.nativeRef, desktopScratch.nativeRef].sort())
  })
  it('a new row stored before its folder was excluded is removed on the next scan', async () => {
    const tmp = realpathSync(tmpdir())
    const stale = upsertExternalSession(db, claude({ folder: join(tmp, 'orbit-accept-old', 'projects', 'x') }))
    const keep = upsertExternalSession(db, claude({ folder: '/Users/me/work' }))
    const { w } = watcher({ listClaude: async () => [], listCodex: async () => [] })

    await w.scan()
    expect(getExternalSession(db, stale.id)).toBeNull()
    expect(getExternalSession(db, keep.id)).not.toBeNull()
  })
})

describe('SessionWatcher scanning', () => {
  it('first scan covers 30 days, later scans only since the cursor', async () => {
    expect(FIRST_SCAN_WINDOW_MS).toBe(30 * 24 * 3_600_000)
    const since: Record<string, number[]> = { claude: [], codex: [] }
    let claudeBatch = [claude({ lastActivityAt: NOW - 9_000 }), claude({ lastActivityAt: NOW - 7_000 })]
    let codexBatch = [codex({ lastActivityAt: NOW - 8_000 })]
    const { w } = watcher({
      listClaude: async (s) => (since['claude']!.push(s), claudeBatch),
      listCodex: async (s) => (since['codex']!.push(s), codexBatch),
    })

    expect(await w.scan()).toBe(3)
    // The cursor is the newest activity listed per provider, never the clock.
    expect(getSetting(db, cursorKey('claude'))).toBe(String(NOW - 7_000))
    expect(getSetting(db, cursorKey('codex'))).toBe(String(NOW - 8_000))

    claudeBatch = []
    codexBatch = [codex({ lastActivityAt: NOW - 2_000 })]
    expect(await w.scan()).toBe(1)
    // A provider that listed nothing keeps its cursor.
    expect(getSetting(db, cursorKey('claude'))).toBe(String(NOW - 7_000))
    expect(getSetting(db, cursorKey('codex'))).toBe(String(NOW - 2_000))

    expect(since['claude']).toEqual([NOW - FIRST_SCAN_WINDOW_MS, NOW - 7_000])
    expect(since['codex']).toEqual([NOW - FIRST_SCAN_WINDOW_MS, NOW - 8_000])
  })

  it('drops a cursor set under an older listing version and lists the first-scan window once', async () => {
    // A cursor from before the Claude listing could find sessions it now finds (version 1, the default).
    setSetting(db, cursorKey('claude'), String(NOW - 1_000))
    setSetting(db, cursorKey('codex'), String(NOW - 1_000))
    const since: Record<string, number[]> = { claude: [], codex: [] }
    const deps = watcherDeps({
      listClaude: async (s) => (since['claude']!.push(s), [claude({ lastActivityAt: NOW - 5_000 })]),
      listCodex: async (s) => (since['codex']!.push(s), []),
      housekeeper: () => null,
      onChange: () => {},
      now: () => NOW,
      log: () => {},
    })
    deps.sources[0]!.listingVersion = 2
    const w = new SessionWatcher(db, deps)

    expect(await w.scan()).toBe(1)
    await w.scan()

    // Claude lists the 30-day window once, then from its new cursor; Codex, still on its version, keeps its cursor.
    expect(since['claude']).toEqual([NOW - FIRST_SCAN_WINDOW_MS, NOW - 5_000])
    expect(since['codex']).toEqual([NOW - 1_000, NOW - 1_000])
    expect(getSetting(db, cursorKey('claude', 2))).toBe(String(NOW - 5_000))
  })

  it('a cursor never moves back, and a failed listing keeps it', async () => {
    setSetting(db, cursorKey('claude'), String(NOW - 1_000))
    setSetting(db, cursorKey('codex'), String(NOW - 1_000))
    const logs: string[] = []
    const { w } = watcher({
      // An already-listed session seen again at the boundary, plus an older one: the cursor stays put.
      listClaude: async () => [claude({ lastActivityAt: NOW - 1_000 }), claude({ lastActivityAt: NOW - 50_000 })],
      listCodex: async () => {
        throw new Error('placeholder app-server failure')
      },
      log: (m) => logs.push(m),
    })

    expect(await w.scan()).toBe(2)

    expect(getSetting(db, cursorKey('claude'))).toBe(String(NOW - 1_000))
    expect(getSetting(db, cursorKey('codex'))).toBe(String(NOW - 1_000))
    expect(logs.join('\n')).toContain('placeholder app-server failure')
  })

  it('a session written during a listing, after its own stat, is listed again on the next scan', async () => {
    // The clock moves while a scan lists: each listing starts at a later time.
    let clock = NOW
    const since: Record<string, number[]> = { claude: [], codex: [] }
    // Session A is stat'd early in the listing at its old mtime, then written at listStart + 200 ms; session B is
    // stat'd after its write at listStart + 500 ms. Codex: a thread updated in the listing's own second.
    const a = claude({ lastActivityAt: NOW - 60_000 })
    let claudeBatch = [a, claude({ lastActivityAt: NOW + 500 })]
    let codexBatch = [codex({ lastActivityAt: NOW + 2_000 })]
    const { w } = watcher({
      now: () => clock,
      listClaude: async (s) => (since['claude']!.push(s), claudeBatch),
      listCodex: async (s) => (since['codex']!.push(s), codexBatch),
    })

    await w.scan()
    // Capped at the listing's start (less a second for a coarse mtime), never past a write that landed during it.
    expect(getSetting(db, cursorKey('claude'))).toBe(String(NOW - 1_000))
    // Codex keeps whole seconds: capped at the listing's start second.
    expect(getSetting(db, cursorKey('codex'))).toBe(String(NOW))

    clock = NOW + 60_000
    claudeBatch = []
    codexBatch = []
    await w.scan()
    // A's write at NOW + 200 is at or after the next scan's since, so the listing finds it.
    expect(since['claude']![1]).toBeLessThanOrEqual(NOW + 200)
    expect(since['codex']![1]).toBeLessThanOrEqual(NOW + 1_000)
  })

  it('a throwing dependency is logged, never an unhandled rejection', async () => {
    const logs: string[] = []
    const timers: (() => void)[] = []
    const listed = claude()
    const { w } = watcher({
      listClaude: async () => [listed],
      onChange: () => {
        throw new Error('placeholder onChange failure')
      },
      housekeeper: () => {
        throw new Error('placeholder housekeeper failure')
      },
      log: (m) => logs.push(m),
      setInterval: (fn) => (timers.push(fn), { unref() {} } as unknown as NodeJS.Timeout),
      clearInterval: () => {},
    })
    const unhandled: unknown[] = []
    const onUnhandled = (err: unknown) => unhandled.push(err)
    process.on('unhandledRejection', onUnhandled)
    try {
      // The scan itself (as IPC and the focus handler call it) resolves.
      await expect(w.scan()).resolves.toBe(0)
      await w.suggestionsSettled()
      // The interval tick (start runs one at once, then the timer).
      w.start()
      timers[0]!()
      await new Promise((r) => setTimeout(r, 20))
      w.stop()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    expect(unhandled).toEqual([])
    expect(logs.join('\n')).toContain('placeholder onChange failure')
    expect(logs.join('\n')).toContain('placeholder housekeeper failure')
  })

  it('overlapping scans run once', async () => {
    let calls = 0
    let release!: (s: OutsideSession[]) => void
    const { w } = watcher({
      listClaude: () => {
        calls++
        return new Promise((resolve) => (release = resolve))
      },
    })

    const first = w.scan()
    const second = w.scan()
    await new Promise((r) => setImmediate(r))
    release([claude()])

    expect(await first).toBe(1)
    expect(await second).toBe(1)
    expect(calls).toBe(1)
    // Once it settles, the next scan lists again.
    const third = w.scan()
    await new Promise((r) => setImmediate(r))
    release([])
    expect(await third).toBe(0)
    expect(calls).toBe(2)
  })

  it('is idle while there is no window and scans on its interval otherwise', async () => {
    let calls = 0
    let open = false
    const timers: (() => void)[] = []
    const { w } = watcher({
      listClaude: async () => (calls++, []),
      hasWindow: () => open,
      setInterval: (fn) => (timers.push(fn), { unref() {} } as unknown as NodeJS.Timeout),
      clearInterval: () => {},
    })

    w.start()
    timers[0]!()
    await w.scan()
    expect(calls).toBe(1) // the explicit scan only: the tick with no window did nothing
    open = true
    timers[0]!()
    await new Promise((r) => setImmediate(r))
    expect(calls).toBe(2)
    w.stop()
  })

  describe('watched record folders', () => {
    /** A fake fs.watch and timer pair: `write(dir)` fires a change, `elapse()` runs due debounce timers. */
    function watchedWatcher(over: Partial<Omit<WatcherDeps, 'sources'>> & ProviderDeps = {}) {
      const listeners = new Map<string, () => void>()
      const closed: string[] = []
      let timers: { fn: () => void; cleared: boolean }[] = []
      const calls = { claude: 0, codex: 0, archived: 0, history: [] as string[] }
      const { w, changes } = watcher({
        listClaude: async () => (calls.claude++, []),
        listCodex: async () => (calls.codex++, []),
        codexArchived: async () => (calls.archived++, new Set()),
        readHistory: async (provider) => (calls.history.push(provider), null),
        watch: (dir, onChange) => {
          if (dir.includes('missing')) throw new Error('ENOENT: no such file or directory')
          listeners.set(dir, onChange)
          return { close: () => closed.push(dir) }
        },
        setTimeout: (fn) => {
          const t = { fn, cleared: false }
          timers.push(t)
          return t as unknown as NodeJS.Timeout
        },
        clearTimeout: (t) => ((t as unknown as { cleared: boolean }).cleared = true),
        folders: FOLDERS,
        ...over,
      })
      const write = (dir: string) => listeners.get(dir)!()
      const elapse = async () => {
        const due = timers.filter((t) => !t.cleared)
        timers = []
        for (const t of due) t.fn()
        await new Promise((r) => setImmediate(r))
        await new Promise((r) => setImmediate(r))
      }
      return { w, changes, calls, write, elapse, closed }
    }
    const FOLDERS = [
      { provider: 'claude' as const, dir: '/records/claude/projects' },
      { provider: 'claude' as const, dir: '/records/claude/desktop' },
      { provider: 'codex' as const, dir: '/records/codex/sessions' },
    ]

    it('a burst of writes scans only the provider whose records changed, once, after the pause', async () => {
      const { w, calls, write, elapse } = watchedWatcher()
      // One tracked session per provider, so a scan's observation pass has a record of each to read.
      upsertExternalSession(db, claude())
      upsertExternalSession(db, codex())
      w.watchFolders()
      write('/records/claude/projects')
      write('/records/claude/projects')
      write('/records/claude/desktop')
      expect(calls.claude).toBe(0) // nothing until the writes pause
      await elapse()
      expect(calls).toEqual({ claude: 1, codex: 0, archived: 0, history: ['claude'] })

      write('/records/codex/sessions')
      await elapse()
      expect(calls.codex).toBe(1)
      expect(calls.claude).toBe(1)
      expect(calls.history).toEqual(['claude', 'codex'])
    })

    it('a write during a scan scans that provider again once the scan ends', async () => {
      let release!: () => void
      let listings = 0
      const { w, write, elapse } = watchedWatcher({
        listClaude: () => {
          listings++
          return listings === 1 ? new Promise((resolve) => (release = () => resolve([]))) : Promise.resolve([])
        },
      })
      w.watchFolders()
      const scanning = w.scan()
      await new Promise((r) => setImmediate(r))
      write('/records/claude/projects')
      await elapse()
      expect(listings).toBe(1) // folded into the scan in flight
      release()
      await scanning
      await new Promise((r) => setImmediate(r))
      expect(listings).toBe(2)
    })

    it('a full scan asked for during a one-provider scan still lists the other provider once it ends', async () => {
      let release!: () => void
      let codexListings = 0
      const { w, write, elapse } = watchedWatcher({
        listClaude: () => new Promise((resolve) => (release = () => resolve([]))),
        listCodex: async () => (codexListings++, []),
      })
      w.watchFolders()
      write('/records/claude/projects')
      await elapse() // a Claude-only scan is now waiting on its listing
      const focus = w.scan()
      release()
      await focus
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))
      expect(codexListings).toBe(1)
    })

    it('does nothing with no window open, logs a folder it cannot watch, and stops watching on stop', async () => {
      const logs: string[] = []
      let open = false
      const { w, calls, write, elapse, closed } = watchedWatcher({
        hasWindow: () => open,
        log: (m) => logs.push(m),
        folders: [...FOLDERS, { provider: 'codex', dir: '/records/missing' }],
      })
      w.watchFolders()
      expect(logs).toEqual([expect.stringContaining('watching /records/missing failed; codex sessions update each minute')])
      write('/records/claude/projects')
      await elapse()
      expect(calls.claude).toBe(0)
      open = true
      write('/records/claude/projects')
      await elapse()
      expect(calls.claude).toBe(1)
      w.stop()
      expect(closed).toEqual(FOLDERS.map((f) => f.dir))
    })

    it('really watches a folder: a new transcript scans within the pause', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'orbit-watch-records-'))
      try {
        let listings = 0
        const { w } = watcher({ listClaude: async () => (listings++, []), folders: [{ provider: 'claude', dir }] })
        w.watchFolders()
        await new Promise((r) => setTimeout(r, 100))
        mkdirSync(join(dir, 'project'))
        writeFileSync(join(dir, 'project', 'session.jsonl'), '{}\n')
        const start = Date.now()
        while (listings === 0 && Date.now() - start < 3_000) await new Promise((r) => setTimeout(r, 25))
        expect(listings).toBe(1)
        expect(Date.now() - start).toBeLessThan(2_000)
        w.stop()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  it('scan of 500 fixture transcripts finishes without blocking (yields between files)', async () => {
    const projects = join(root, 'claude-projects')
    const dir = join(projects, '-tmp-orbit-fixture-outside')
    mkdirSync(dir, { recursive: true })
    const at = new Date(NOW - 3_600_000)
    for (let i = 0; i < 500; i++) {
      const id = `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`
      const path = join(dir, `${id}.jsonl`)
      const lines = [
        { type: 'session-owner', sessionId: id },
        { type: 'user', cwd: FOLDER, entrypoint: 'cli', isSidechain: false, message: { role: 'user', content: `Placeholder ask ${i}` } },
      ]
      writeFileSync(path, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`)
      utimesSync(path, at, at)
    }
    const env = { CLAUDE_PROJECTS_DIR: projects, CLAUDE_DESKTOP_SESSIONS_DIR: join(root, 'none') }
    // A few hundred runs (with native refs and folders) make every exclusion and folder check do real work.
    const g = goal('Placeholder goal', '/Users/placeholder/fixture/home')
    for (let i = 0; i < 300; i++) run(g, `/Users/placeholder/fixture/runs/${i}`, NOW - i, { nativeRef: `orbit-run-${i}` })
    let filesRead = 0
    // Once the listing is done, a timer due at once must fire while the store loop is still storing rows.
    let storedWhenTimerFired = -1
    const stored = () => (db.prepare('SELECT count(*) AS n FROM external_sessions').get() as { n: number }).n
    const { w } = watcher({
      listClaude: async (since) => {
        const sessions = await listClaudeSessions(since, { env, onFile: () => filesRead++ })
        setTimeout(() => (storedWhenTimerFired = stored()), 0)
        return sessions
      },
    })

    // A timer due now must fire while the scan is still going, after only part of the files.
    let readWhenTimerFired = -1
    setTimeout(() => (readWhenTimerFired = filesRead), 0)
    const created = await w.scan()

    expect(created).toBe(500)
    expect(readWhenTimerFired).toBeGreaterThanOrEqual(0)
    expect(readWhenTimerFired).toBeLessThan(500)
    expect(storedWhenTimerFired).toBeGreaterThan(0)
    expect(storedWhenTimerFired).toBeLessThan(500)
  }, 30_000)
})

describe('suggestGoal', () => {
  const session = (folder: string | null) => ({ folder, firstMessage: 'Placeholder outside ask', title: null })

  it('folder match beats housekeeping', async () => {
    const home = goal('Placeholder home goal', '/Users/placeholder/fixture/home')
    const older = goal('Placeholder older goal')
    const newer = goal('Placeholder newer goal')
    const done = goal('Placeholder done goal')
    run(older, '/Users/placeholder/fixture/repo', NOW - 50_000)
    run(newer, '/Users/placeholder/fixture/repo', NOW - 10_000)
    run(done, '/Users/placeholder/fixture/repo', NOW - 1_000)
    markDone(db, done)
    // A comparison run's folder (under <orbitHome>/comparisons) never matches, however recent.
    const cmp = goal('Placeholder comparison goal')
    run(cmp, join(orbitHome(), 'comparisons', 'r1'), NOW, { action: 'second_opinion' })
    const { hk, inputs } = fakeHousekeeper(() => ({ goalId: home }))

    expect(await suggestGoal(loadSuggestContext(db), session('/Users/placeholder/fixture/repo/packages/app'), hk)).toEqual({ goalId: newer, source: 'folder' })
    expect(await suggestGoal(loadSuggestContext(db), session('/Users/placeholder/fixture/home'), hk)).toEqual({ goalId: home, source: 'folder' })
    expect(await suggestGoal(loadSuggestContext(db), session(join(orbitHome(), 'comparisons', 'r1')), null)).toBeNull()
    // A sibling whose name only starts the same is not inside.
    expect(await suggestGoal(loadSuggestContext(db), session('/Users/placeholder/fixture/repository'), null)).toBeNull()
    expect(inputs).toEqual([])
  })

  it('the deepest matching folder wins before recency', async () => {
    const broad = goal('Placeholder broad goal')
    const exact = goal('Placeholder exact goal', '/Users/placeholder/fixture/work/repo')
    run(broad, '/Users/placeholder/fixture/work', NOW)
    run(exact, '/Users/placeholder/fixture/work/repo', NOW - 900_000)
    expect(await suggestGoal(loadSuggestContext(db), session('/Users/placeholder/fixture/work/repo/src'), null)).toEqual({ goalId: exact, source: 'folder' })
    // Outside the repo, only the broad folder holds it.
    expect(await suggestGoal(loadSuggestContext(db), session('/Users/placeholder/fixture/work/other'), null)).toEqual({ goalId: broad, source: 'folder' })
  })

  it('falls back to housekeeping, labeled generated, offering only open goals', async () => {
    const open = goal('Placeholder open goal')
    const done = goal('Placeholder finished goal')
    markDone(db, done)
    const { hk, inputs } = fakeHousekeeper(() => ({ goalId: open }))

    expect(await suggestGoal(loadSuggestContext(db), session('/Users/placeholder/fixture/unrelated'), hk)).toEqual({ goalId: open, source: 'generated' })
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toContain(open)
    expect(inputs[0]).toContain('Placeholder open goal')
    expect(inputs[0]).not.toContain(done)
    expect(inputs[0]).toContain('Placeholder outside ask')
  })

  it('housekeeping suggestion of an unknown id is dropped', async () => {
    const g = goal('Placeholder goal')
    const done = goal('Placeholder finished goal')
    markDone(db, done)
    expect(await suggestGoal(loadSuggestContext(db), session(null), fakeHousekeeper(() => ({ goalId: 'not-a-goal' })).hk)).toBeNull()
    // A done goal's id is not among those offered either.
    expect(await suggestGoal(loadSuggestContext(db), session(null), fakeHousekeeper(() => ({ goalId: done })).hk)).toBeNull()
    expect(await suggestGoal(loadSuggestContext(db), session(null), fakeHousekeeper(() => ({ goalId: null })).hk)).toBeNull()
    const failing: Housekeeper = { run: async () => Promise.reject(new Error('placeholder timeout')) }
    expect(await suggestGoal(loadSuggestContext(db), session(null), failing, () => {})).toBeNull()
    expect(await suggestGoal(loadSuggestContext(db), session(null), fakeHousekeeper(() => ({ goalId: g })).hk)).toEqual({ goalId: g, source: 'generated' })
  })

  it('housekeeping off leaves no suggestion', async () => {
    goal('Placeholder goal')
    expect(await suggestGoal(loadSuggestContext(db), session('/Users/placeholder/fixture/unrelated'), null)).toBeNull()
  })

  it('the watcher stores folder suggestions at once and generated ones after', async () => {
    const g = goal('Placeholder goal', '/Users/placeholder/fixture/home')
    const other = goal('Placeholder other goal')
    const { hk, inputs } = fakeHousekeeper(() => ({ goalId: other }))
    const inFolder = claude({ folder: '/Users/placeholder/fixture/home/sub' })
    const elsewhere = codex({ folder: '/Users/placeholder/fixture/elsewhere' })
    const { w, changes } = watcher({
      listClaude: async () => [inFolder],
      listCodex: async () => [elsewhere],
      housekeeper: () => hk,
    })

    expect(await w.scan()).toBe(2)
    await w.suggestionsSettled()

    const byRef = new Map(listExternalSessions(db).map((s) => [s.nativeRef, s]))
    expect(byRef.get(inFolder.nativeRef)).toMatchObject({ suggestedGoalId: g, suggestionSource: 'folder' })
    expect(byRef.get(elsewhere.nativeRef)).toMatchObject({ suggestedGoalId: other, suggestionSource: 'generated' })
    expect(inputs).toHaveLength(1)
    expect(changes.length).toBeGreaterThanOrEqual(2)

    // A rescan of the same sessions creates nothing and asks nothing again.
    expect(await w.scan()).toBe(0)
    await w.suggestionsSettled()
    expect(inputs).toHaveLength(1)
  })
})

describe('SessionWatcher upkeep', () => {
  it('removes a new row whose session is later archived or excluded; filed and dismissed rows are kept', async () => {
    const archivedLater = claude()
    const automatedLater = claude()
    const stillNew = claude()
    const filed = claude()
    const dismissed = claude()
    const ids = Object.fromEntries(
      Object.entries({ archivedLater, automatedLater, stillNew, filed, dismissed }).map(([k, s]) => [k, upsertExternalSession(db, s).id]),
    )
    db.prepare("UPDATE external_sessions SET state = 'filed' WHERE id = ?").run(ids['filed']!)
    db.prepare("UPDATE external_sessions SET state = 'dismissed' WHERE id = ?").run(ids['dismissed']!)
    const { w, changes } = watcher({
      // The desktop app now has three of them archived; one transcript is relisted with an SDK entry point.
      desktopMeta: async () =>
        new Map([archivedLater, filed, dismissed].map((s) => [s.nativeRef, desktopMetaOf({ archived: true })])),
      listClaude: async () => [{ ...automatedLater, excluded: 'sdk entry point' }],
    })

    expect(await w.scan()).toBe(0)

    expect(getExternalSession(db, ids['archivedLater']!)).toBeNull()
    expect(getExternalSession(db, ids['automatedLater']!)).toBeNull()
    expect(getExternalSession(db, ids['stillNew']!)?.state).toBe('new')
    expect(getExternalSession(db, ids['filed']!)?.state).toBe('filed')
    expect(getExternalSession(db, ids['dismissed']!)?.state).toBe('dismissed')
    expect(changes).toHaveLength(1)
  })

  it('generated suggestions cover the last 7 days, at most 20 per scan, and retry on later scans', async () => {
    expect(SUGGEST_WINDOW_MS).toBe(7 * 24 * 3_600_000)
    expect(SUGGEST_PER_SCAN).toBe(20)
    const g = goal('Placeholder goal')
    let now = NOW
    let answer: string | null = null
    const { hk, inputs } = fakeHousekeeper(() => ({ goalId: answer }))
    const recent = Array.from({ length: 25 }, (_, i) => codex({ lastActivityAt: NOW - 60_000 - i }))
    const old = codex({ lastActivityAt: NOW - SUGGEST_WINDOW_MS - 1 })
    let batch = [...recent, old]
    const { w } = watcher({ listCodex: async () => batch, housekeeper: () => hk, now: () => now })

    expect(await w.scan()).toBe(26)
    await w.suggestionsSettled()
    expect(inputs).toHaveLength(20) // newest first; all answered "none fits"

    batch = []
    await w.scan()
    await w.suggestionsSettled()
    expect(inputs).toHaveLength(25) // the 5 left over; the old one never

    await w.scan()
    await w.suggestionsSettled()
    expect(inputs).toHaveLength(25) // tried recently: not asked again

    // A day on, still unsuggested and within 7 days: asked again (Chad may have added the goal since).
    now = NOW + SUGGEST_RETRY_MS
    answer = g
    await w.scan()
    await w.suggestionsSettled()
    expect(inputs).toHaveLength(45)
    expect(listExternalSessions(db).filter((s) => s.suggestedGoalId === g)).toHaveLength(20)
    expect(getExternalSession(db, listExternalSessions(db).find((s) => s.nativeRef === old.nativeRef)!.id)?.suggestedGoalId).toBeNull()
  })

  it('a session listed while housekeeping is off is suggested once it is on', async () => {
    const g = goal('Placeholder goal')
    let hkOn: Housekeeper | null = null
    const { hk } = fakeHousekeeper(() => ({ goalId: g }))
    const s = codex()
    const { w } = watcher({ listCodex: async () => [s], housekeeper: () => hkOn })

    await w.scan()
    await w.suggestionsSettled()
    expect(listExternalSessions(db)[0]?.suggestedGoalId).toBeNull()

    hkOn = hk
    await w.scan()
    await w.suggestionsSettled()
    expect(listExternalSessions(db)[0]).toMatchObject({ suggestedGoalId: g, suggestionSource: 'generated' })
  })

  it('housekeeping calls share the jobs concurrency limit', async () => {
    goal('Placeholder goal')
    let throughLimit = 0
    let calls = 0
    const { hk } = fakeHousekeeper(() => (calls++, { goalId: null }))
    const { w } = watcher({
      listCodex: async () => [codex(), codex(), codex()],
      housekeeper: () => hk,
      limit: (fn) => (throughLimit++, fn()),
    })

    await w.scan()
    await w.suggestionsSettled()

    expect(calls).toBe(3)
    expect(throughLimit).toBe(3)
  })

  it('removes new codex rows whose thread was archived since, asking about every new row, newest first', async () => {
    const rows = Array.from({ length: 105 }, (_, i) => codex({ lastActivityAt: NOW - 1_000 - i }))
    for (const r of rows) upsertExternalSession(db, r)
    const filed = codex({ lastActivityAt: NOW })
    db.prepare("UPDATE external_sessions SET state = 'filed' WHERE id = ?").run(upsertExternalSession(db, filed).id)
    const asked: string[][] = []
    const archived = new Set([rows[0]!.nativeRef, rows[3]!.nativeRef, filed.nativeRef])
    const { w } = watcher({
      codexArchived: async (ids) => (asked.push(ids), new Set(ids.filter((id) => archived.has(id)))),
    })

    await w.scan()

    expect(asked).toHaveLength(1)
    // The source caps how many it asks the app-server about (codex.test.ts); the watcher hands it every new row.
    expect(asked[0]).toEqual(rows.map((r) => r.nativeRef))
    const left = new Set(listExternalSessions(db).map((s) => s.nativeRef))
    expect(left.has(rows[0]!.nativeRef)).toBe(false)
    expect(left.has(rows[3]!.nativeRef)).toBe(false)
    expect(left.size).toBe(103)
    expect(listExternalSessions(db, 'filed').map((s) => s.nativeRef)).toEqual([filed.nativeRef])
  })
})

describe('scheduled task runs on the Board', () => {
  // The real Claude source over fixture transcripts and desktop metadata: the Board rule lives in its listing and its
  // archived check, so a fake would only restate it.
  let projects: string
  let desktop: string
  let env: NodeJS.ProcessEnv
  beforeEach(() => {
    projects = join(root, 'claude-projects')
    desktop = join(root, 'claude-desktop')
    mkdirSync(join(projects, '-tmp-orbit-fixture-outside'), { recursive: true })
    mkdirSync(join(desktop, 'acct', 'org'), { recursive: true })
    env = { CLAUDE_PROJECTS_DIR: projects, CLAUDE_DESKTOP_SESSIONS_DIR: desktop }
  })
  const source = () => claudeSource({ env, readHistory: async () => null, live: async () => null })
  const scanner = () => new SessionWatcher(db, { sources: [source()], housekeeper: () => null, onChange: () => {}, now: () => NOW, log: () => {} })

  function transcript(ref: string, activeAt: number): void {
    const path = join(projects, '-tmp-orbit-fixture-outside', `${ref}.jsonl`)
    writeFileSync(path, `${JSON.stringify({ type: 'user', cwd: FOLDER, entrypoint: 'claude-desktop', isSidechain: false, message: { role: 'user', content: 'Placeholder ask' } })}\n`)
    utimesSync(path, new Date(activeAt), new Date(activeAt))
  }
  /** A scheduled run's desktop metadata: its turn ended an hour after it started, blocked on Chad while `waiting`, and he replied once `replied`. */
  function run(ref: string, desktopId: string, { waiting = false, replied = false } = {}): void {
    const path = join(desktop, 'acct', 'org', `${desktopId}.json`)
    const started = NOW - 3 * 3_600_000
    writeFileSync(
      path,
      JSON.stringify({
        sessionId: desktopId,
        cliSessionId: ref,
        scheduledTaskId: 'placeholder-task',
        createdAt: started,
        latestUserFrameAt: replied ? NOW - 60_000 : started + 1_000,
        lastTurnEdgeAt: started + 3_600_000,
        postTurnSummary: { status_category: waiting ? 'blocked' : 'completed', needs_action: waiting ? 'Placeholder ask' : '', status_detail: '', summarizes_uuid: 'u' },
      }),
    )
    // Each write reads as a change, however quickly it follows the last.
    const mtime = new Date(Date.now() + (replied ? 10_000 : 0))
    utimesSync(path, mtime, mtime)
  }
  const WAITING = '5c000000-0000-4000-8000-000000000001'
  const FINISHED = '5c000000-0000-4000-8000-000000000002'
  const stored = () => listExternalSessions(db).map((s) => s.nativeRef)
  const needsYou = (ref: string) => outsideRows(db, '/Users/placeholder', [source()]).find((r) => r.cardKey.endsWith(ref))?.needsYou

  it('a waiting run is stored and needs Chad, a finished one is not stored, and the waiting one leaves once he replies', async () => {
    run(WAITING, 'local_waiting', { waiting: true })
    run(FINISHED, 'local_finished')
    transcript(WAITING, NOW - 2 * 3_600_000)
    transcript(FINISHED, NOW - 2 * 3_600_000)
    const w = scanner()

    expect(await w.scan()).toBe(1)
    expect(stored()).toEqual([WAITING])
    // The scan that stores it records the app's view of it too: it waits on Chad from the first scan.
    expect(needsYou(WAITING)).toBe(true)

    // Chad replies in the desktop app: the run no longer waits, and the archived check drops its row.
    run(WAITING, 'local_waiting', { waiting: true, replied: true })
    await w.scan()
    expect(stored()).toEqual([])
  })

  it('a waiting run is listed and stored though its transcript is older than the cursor', async () => {
    run(WAITING, 'local_waiting', { waiting: true })
    run(FINISHED, 'local_finished')
    transcript(WAITING, NOW - 2 * 3_600_000)
    transcript(FINISHED, NOW - 2 * 3_600_000)
    const s = source()
    setSetting(db, cursorKey('claude', s.listingVersion), String(NOW - 60_000))

    expect(await scanner().scan()).toBe(1)
    expect(stored()).toEqual([WAITING])
    // The old transcript does not move the cursor back.
    expect(getSetting(db, cursorKey('claude', s.listingVersion))).toBe(String(NOW - 60_000))
  })

  it('a waiting run Chad dismissed stays dismissed', async () => {
    run(WAITING, 'local_waiting', { waiting: true })
    transcript(WAITING, NOW - 2 * 3_600_000)
    const w = scanner()
    await w.scan()
    markDismissed(db, listExternalSessions(db)[0]!.id)
    await w.scan()
    expect(stored()).toEqual([])
    expect(listExternalSessions(db, 'dismissed').map((s) => s.nativeRef)).toEqual([WAITING])
  })
})

describe('Claude desktop ids', () => {
  it('a scan records the desktop app\'s view of the sessions it has: its id, focus time and waiting flag', async () => {
    const desktopSession = claude()
    const terminalSession = claude()
    const ids = [desktopSession, terminalSession].map((x) => upsertExternalSession(db, x).id)
    const { w } = watcher({
      desktopMeta: async () =>
        new Map([[desktopSession.nativeRef, desktopMetaOf({ desktopSessionId: 'local_placeholder-desktop-id', lastFocusedAt: 1_700_000_000_000, awaitingPerson: true })]]),
      listClaude: async () => [],
      listCodex: async () => [],
    })
    await w.scan()
    expect(getExternalSession(db, ids[0]!)).toMatchObject({
      desktopSessionId: 'local_placeholder-desktop-id',
      seenAt: 1_700_000_000_000,
      desktopAwaiting: true,
    })
    expect(getExternalSession(db, ids[1]!)).toMatchObject({ desktopSessionId: null, seenAt: null, desktopAwaiting: false })
  })
})

describe('SessionWatcher tickets', () => {
  /** A Claude save_issue call and its result, as two transcript lines. */
  const createdLines = (id: string): string =>
    [
      {
        type: 'assistant',
        timestamp: '2026-11-26T11:00:00.000Z',
        message: { content: [{ type: 'tool_use', id: `toolu_${id}`, name: 'mcp__claude_ai_Linear__save_issue', input: { team: 'Intelligence', title: `Ticket ${id}` } }] },
      },
      {
        type: 'user',
        timestamp: '2026-11-26T11:00:01.000Z',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: `toolu_${id}`,
              content: [{ type: 'text', text: JSON.stringify({ id, title: `Ticket ${id}`, url: `https://linear.app/sectionai/issue/${id}/ticket`, status: 'Todo', statusType: 'unstarted' }) }],
            },
          ],
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n') + '\n'

  /** A watcher listing `sessions`, each Claude session's record at `records[nativeRef]`. */
  function ticketWatcher(sessions: OutsideSession[], records: Record<string, string>) {
    const ticketChanges: RowDataChange[] = []
    const routineChanges: number[] = []
    const deps = watcherDeps({
      listClaude: async () => sessions,
      listCodex: async () => [],
      housekeeper: () => null,
      onChange: () => {},
      onRowDataChange: (changed) => ticketChanges.push(changed),
      onRoutinesChange: () => routineChanges.push(1),
      now: () => NOW,
      log: () => {},
    })
    const sources = deps.sources.map((s) => (s.provider === 'claude' ? { ...s, recordPath: async (ref: string) => records[ref] ?? null } : s))
    return { w: new SessionWatcher(db, { ...deps, sources }), ticketChanges, routineChanges }
  }

  it('tells onRoutinesChange when a scan stores a cloud routine, and not when it stores only tickets', async () => {
    const withTicket = claude()
    const ticketRecord = join(root, 'ticket-only.jsonl')
    writeFileSync(ticketRecord, createdLines('INT-2548'))
    const tickets = ticketWatcher([withTicket], { [withTicket.nativeRef]: ticketRecord })
    await tickets.w.scan()
    // The ticket, beside the session's first cost (a total of nothing), and no routine.
    expect([tickets.ticketChanges, tickets.routineChanges.length]).toEqual([[{ tickets: true, costs: true }], 0])

    const withRoutine = claude()
    const routineRecord = join(root, 'routine.jsonl')
    writeFileSync(
      routineRecord,
      [triggerCall('toolu_l', { action: 'list' }, '2026-11-26T11:00:00.000Z'), triggerResult('toolu_l', http(listBody([trigger()])), '2026-11-26T11:00:01.000Z')]
        .map((line) => line + '\n')
        .join(''),
    )
    const routines = ticketWatcher([withRoutine], { [withRoutine.nativeRef]: routineRecord })
    await routines.w.scan()
    expect(storedRoutines(db).map((r) => r.id)).toEqual([TRIGGER_ID])
    // No ticket changed: the only row data told is the session's first cost.
    expect([routines.ticketChanges, routines.routineChanges.length]).toEqual([[{ tickets: false, costs: true }], 1])
    // Read through already: the next scan changes nothing and says nothing.
    await routines.w.scan()
    expect(routines.routineChanges).toHaveLength(1)
    expect(routines.ticketChanges).toHaveLength(1)
  })

  it('a scan reads the tickets listed sessions created and tells onRowDataChange once when one lands, beside its first cost', async () => {
    const s = claude()
    const record = join(root, 'with-ticket.jsonl')
    writeFileSync(record, createdLines('INT-2548') + createdLines('INT-2549'))
    const { w, ticketChanges } = ticketWatcher([s], { [s.nativeRef]: record })
    await w.scan()
    expect(ticketsForSession(db, 'claude', s.nativeRef).map((t) => t.id)).toEqual(['INT-2548', 'INT-2549'])
    // The session's usage was read too, for the first time, to nothing: its cost is now a total of nothing.
    expect(ticketChanges).toEqual([{ tickets: true, costs: true }])
    // Read through already: the next scan changes nothing and says nothing.
    await w.scan()
    expect(ticketChanges).toHaveLength(1)
  })

  it('a scan reads the tokens listed sessions used and tells onRowDataChange once, as costs alone, and not again when nothing was added', async () => {
    const s = claude()
    const record = join(root, 'with-usage.jsonl')
    const usage = { input_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 100 }
    writeFileSync(record, JSON.stringify({ type: 'assistant', message: { id: 'msg_0001', model: 'claude-sonnet-4-5', content: [], usage } }) + '\n')
    const costChanges: RowDataChange[] = []
    const deps = watcherDeps({
      listClaude: async () => [s],
      listCodex: async () => [],
      housekeeper: () => null,
      onChange: () => {},
      onRowDataChange: (changed) => costChanges.push(changed),
      now: () => NOW,
      log: () => {},
    })
    const sources = deps.sources.map((src) => (src.provider === 'claude' ? { ...src, recordPath: async () => record } : src))
    const w = new SessionWatcher(db, { ...deps, sources })
    await w.scan()
    // 1,000 input tokens at $3/M and 100 output at $15/M (Sonnet 4.5).
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)).toEqual({ usd: expect.closeTo(0.0045, 10), unpriced: [], partial: false })
    expect(costChanges).toEqual([{ tickets: false, costs: true }])
    await w.scan()
    expect(costChanges).toHaveLength(1)
  })

  it('readUsage reads the sessions named up to now, outside a pass, and tells onRowDataChange as a pass would', async () => {
    const s = claude()
    const record = join(root, 'read-now.jsonl')
    const usage = (id: string) =>
      JSON.stringify({ type: 'assistant', message: { id, model: 'claude-sonnet-4-5', content: [], usage: { input_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 100 } } }) + '\n'
    writeFileSync(record, usage('msg_0001'))
    const costChanges: RowDataChange[] = []
    const deps = watcherDeps({
      listClaude: async () => [s],
      listCodex: async () => [],
      housekeeper: () => null,
      onChange: () => {},
      onRowDataChange: (changed) => costChanges.push(changed),
      now: () => NOW,
      log: () => {},
    })
    const sources = deps.sources.map((src) => (src.provider === 'claude' ? { ...src, recordPath: async () => record } : src))
    const w = new SessionWatcher(db, { ...deps, sources })
    await w.scan()
    expect(costChanges).toHaveLength(1)
    // The turn in progress writes again; nothing lists the session as moved.
    appendFileSync(record, usage('msg_0002'))
    await w.readUsage([{ provider: 'claude', nativeRef: s.nativeRef }])
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)).toEqual({ usd: expect.closeTo(0.009, 10), unpriced: [], partial: false })
    expect(costChanges).toEqual([{ tickets: false, costs: true }, { tickets: false, costs: true }])
    // Nothing new: nothing told.
    await w.readUsage([{ provider: 'claude', nativeRef: s.nativeRef }])
    expect(costChanges).toHaveLength(2)
    w.dispose()
  })

  describe('readUsage rejects, saying why, when its figure falls short of the records, keeping what it could read', () => {
    const usage = (id: string) =>
      JSON.stringify({ type: 'assistant', message: { id, model: 'claude-sonnet-4-5', content: [], usage: { input_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 100 } } }) + '\n'
    /** A watcher whose Claude source is `claudeSource` over the defaults, and what it logged. */
    const watcherWith = (s: OutsideSession, claudeSource: Partial<SessionSource>) => {
      const logged: string[] = []
      const deps = watcherDeps({ listClaude: async () => [s], listCodex: async () => [], housekeeper: () => null, onChange: () => {}, now: () => NOW, log: (m) => logged.push(m) })
      const sources = deps.sources.map((src) => (src.provider === 'claude' ? { ...src, ...claudeSource } : src))
      return { w: new SessionWatcher(db, { ...deps, sources }), logged }
    }

    it('a record lookup that fails', async () => {
      const s = claude()
      const { w, logged } = watcherWith(s, { recordPath: async () => Promise.reject(new Error('placeholder lookup failure')) })
      await expect(w.readUsage([{ provider: 'claude', nativeRef: s.nativeRef }])).rejects.toThrow(
        `reading usage from claude session ${s.nativeRef} failed: placeholder lookup failure`,
      )
      // Logged as a pass logs it.
      expect(logged).toContain(`[orbit] reading usage from claude session ${s.nativeRef} failed: placeholder lookup failure`)
      w.dispose()
    })

    it('a subagent listing that fails, its own record read all the same', async () => {
      const s = claude()
      const record = join(root, 'listing-fails.jsonl')
      writeFileSync(record, usage('msg_0001'))
      const { w } = watcherWith(s, { recordPath: async () => record, subRecords: async () => Promise.reject(new Error('placeholder listing failure')) })
      await expect(w.readUsage([{ provider: 'claude', nativeRef: s.nativeRef }])).rejects.toThrow(
        `listing the subagent records of claude session ${s.nativeRef} failed: placeholder listing failure`,
      )
      expect(costsBySession(db).get(`claude:${s.nativeRef}`)?.usd).toBeCloseTo(0.0045, 10)
      w.dispose()
    })

    it('a record that cannot be read', async () => {
      const s = claude()
      // A folder where the record should be: listed and found, but no read of it can succeed.
      const record = join(root, 'not-a-file.jsonl')
      mkdirSync(record)
      const { w } = watcherWith(s, { recordPath: async () => record })
      await expect(w.readUsage([{ provider: 'claude', nativeRef: s.nativeRef }])).rejects.toThrow(
        `reading usage from claude session ${s.nativeRef} (${record}) failed: `,
      )
      w.dispose()
    })

    it('a watcher disposed before it read', async () => {
      const s = claude()
      const { w } = watcherWith(s, {})
      w.dispose()
      await expect(w.readUsage([{ provider: 'claude', nativeRef: s.nativeRef }])).rejects.toThrow('Orbit quit before it finished reading')
    })
  })

  it('a scan in which both a ticket and a cost changed calls onRowDataChange once, saying both', async () => {
    const s = claude()
    const record = join(root, 'ticket-and-usage.jsonl')
    const usage = { input_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 100 }
    const usageLine = JSON.stringify({ type: 'assistant', message: { id: 'msg_0002', model: 'claude-sonnet-4-5', content: [], usage } }) + '\n'
    writeFileSync(record, createdLines('INT-2550') + usageLine)
    const { w, ticketChanges } = ticketWatcher([s], { [s.nativeRef]: record })
    await w.scan()
    expect(ticketsForSession(db, 'claude', s.nativeRef).map((t) => t.id)).toEqual(['INT-2550'])
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)?.usd).toBeCloseTo(0.0045, 10)
    expect(ticketChanges).toEqual([{ tickets: true, costs: true }])
  })

  it('a scan whose sessions created no ticket and used no tokens tells onRowDataChange only of their first cost, then nothing', async () => {
    const s = claude()
    const record = join(root, 'no-ticket.jsonl')
    writeFileSync(record, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Nothing filed' }] } }) + '\n')
    const { w, ticketChanges } = ticketWatcher([s], { [s.nativeRef]: record })
    await w.scan()
    expect(ticketsForSession(db, 'claude', s.nativeRef)).toEqual([])
    expect(scansOf(db, 'ticket_scans', 'claude', s.nativeRef).map((x) => x.path)).toEqual([record])
    // Its first usage scan turns its cost from nothing so far into a total of nothing.
    expect(ticketChanges).toEqual([{ tickets: false, costs: true }])
    await w.scan()
    expect(ticketChanges).toHaveLength(1)
  })

  /**
   * A watcher listing `sessions`, each of whose record reads puts 'record <title>' in `order` (the ticket read, then the
   * usage read, each asks the source for the session's record path), running `during` inside each; onChange,
   * onRowDataChange and onScanned go in `order` too. Each session's record shows one ticket created.
   */
  function scannedWatcher(sessions: OutsideSession[], order: string[], during: (w: SessionWatcher) => void = () => {}) {
    const record = join(root, 'scanned.jsonl')
    writeFileSync(record, createdLines('INT-2550'))
    const deps = watcherDeps({
      listClaude: async () => sessions,
      listCodex: async () => [],
      housekeeper: () => null,
      onChange: () => order.push('change'),
      onRowDataChange: () => order.push('row data'),
      onScanned: () => order.push('scanned'),
      now: () => NOW,
      log: () => {},
    })
    let w!: SessionWatcher
    const titleOf = (ref: string) => sessions.find((s) => s.nativeRef === ref)?.title
    const recordPath = async (ref: string) => (order.push(`record ${titleOf(ref)}`), during(w), titleOf(ref) ? record : null)
    w = new SessionWatcher(db, { ...deps, sources: deps.sources.map((src) => (src.provider === 'claude' ? { ...src, recordPath } : src)) })
    return w
  }

  it('tells onScanned once per scan pass, after the ticket and usage reads, whether or not anything changed', async () => {
    const order: string[] = []
    const w = scannedWatcher([claude({ title: 'A' })], order)
    await w.scan()
    expect(order).toEqual(['change', 'record A', 'record A', 'row data', 'scanned'])
    order.length = 0
    // Read through already: no record read, nothing changed, and onScanned is still told.
    await w.scan()
    expect(order).toEqual(['scanned'])
  })

  it("hands onScanned each scanned source's app state, and its archived check the state that same scan read", async () => {
    const s = claude()
    const state = new Map<string, AppState>([
      [
        s.nativeRef,
        { title: 'Placeholder', desktopSessionId: 'local_x', lastFocusedAt: null, awaitingPerson: true, cwd: null, archived: false, scheduledTaskId: 'task-1', scheduled: true, startedAt: null, turnOpen: false, summary: null, wrapUp: null, parentRef: null },
      ],
    ])
    const archived = vi.fn(async (_refs: string[], _appState?: Map<string, AppState>) => new Set<string>())
    const scanned: unknown[] = []
    const deps = watcherDeps({ listClaude: async () => [s], listCodex: async () => [], housekeeper: () => null, onChange: () => {}, onScanned: (states) => scanned.push(states), now: () => NOW, log: () => {} })
    const w = new SessionWatcher(db, { ...deps, sources: deps.sources.map((src) => (src.provider === 'claude' ? { ...src, appState: async () => state, archived } : src)) })
    await w.scan()
    // The second scan has a 'new' row to ask about.
    await w.scan()
    expect(archived).toHaveBeenLastCalledWith([s.nativeRef], state)
    // Codex has no app state: absent, not empty.
    expect(scanned).toEqual([new Map([['claude', state]]), new Map([['claude', state]])])
  })

  it('tells nothing once disposed, even when disposed during the pass, and stops the pass before the next session', async () => {
    const order: string[] = []
    // A is the most recently active, so the ticket scan reads it first.
    const sessions = [claude({ title: 'A', lastActivityAt: NOW - 1_000 }), claude({ title: 'B', lastActivityAt: NOW - 2_000 })]
    const w = scannedWatcher(sessions, order, (watcher) => watcher.dispose())
    await w.scan()
    // Disposed during the ticket read of A: B is never read, A's read is not stored, and the usage read never starts.
    expect(order).toEqual(['change', 'record A'])
    for (const s of sessions) expect(scansOf(db, 'ticket_scans', 'claude', s.nativeRef)).toEqual([])
    expect(ticketsForSession(db, 'claude', sessions[0]!.nativeRef)).toEqual([])
    await w.scan()
    expect(order).toEqual(['change', 'record A'])
  })

  /**
   * A watcher over `s`, already a row (so a scan creates nothing), whose record observation reads as a turn under way
   * and whose record file holds `text`: every record read, onChange and onRowDataChange put in `told`, in order.
   */
  function trackedWatcher(s: OutsideSession, text: string, told: string[]) {
    upsertExternalSession(db, s)
    const path = join(root, 'tracked.jsonl')
    writeFileSync(path, text)
    const turn: ProviderHistory = {
      turns: [{ userText: 'Placeholder ask', status: 'in_progress', assistantFinal: null, startedAt: null, endedAt: null }],
      lastActivityAt: new Date(s.lastActivityAt).toISOString(),
      precision: 'ms',
    }
    const deps = watcherDeps({
      listClaude: async () => [s],
      listCodex: async () => [],
      housekeeper: () => null,
      readHistory: async () => turn,
      onChange: () => told.push('change'),
      onRowDataChange: () => told.push('row data'),
      now: () => NOW,
      log: () => {},
    })
    const recordPath = async () => (told.push('record'), path)
    return new SessionWatcher(db, { ...deps, sources: deps.sources.map((src) => (src.provider === 'claude' ? { ...src, recordPath } : src)) })
  }

  it('a pass in which a tracked session moved tells the board at once, before its record reads, and its cost after them', async () => {
    const told: string[] = []
    const usage = { input_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 100 }
    const s = claude()
    const w = trackedWatcher(s, JSON.stringify({ type: 'assistant', message: { id: 'msg_0003', model: 'claude-sonnet-4-5', content: [], usage } }) + '\n', told)
    await w.scan()
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)?.usd).toBeCloseTo(0.0045, 10)
    // The moved session reaches the board without waiting on the ticket and usage reads; their change follows once.
    expect(told).toEqual(['change', 'record', 'record', 'row data'])
  })

  it('a pass in which a tracked session moved and no row data changed tells onChange alone, before its record reads', async () => {
    const told: string[] = []
    const s = claude()
    const w = trackedWatcher(s, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Nothing billed' }] } }) + '\n', told)
    // An earlier pass read its usage scan through (to the start of an empty record), so this one is not its first.
    setScan(db, 'usage_scans', 'claude', s.nativeRef, join(root, 'tracked.jsonl'), 0, NOW - 3_600_000)
    await w.scan()
    expect(told).toEqual(['change', 'record', 'record'])
  })

  it('a ticket read that fails is logged and the usage read still runs and is told', async () => {
    const told: string[] = []
    const logged: string[] = []
    const usage = { input_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 100 }
    const s = claude()
    const record = join(root, 'failing-tickets.jsonl')
    writeFileSync(record, JSON.stringify({ type: 'assistant', message: { id: 'msg_0004', model: 'claude-sonnet-4-5', content: [], usage } }) + '\n')
    const deps = watcherDeps({
      listClaude: async () => [s],
      listCodex: async () => [],
      housekeeper: () => null,
      onChange: () => {},
      onRowDataChange: () => told.push('row data'),
      now: () => NOW,
      log: (m) => logged.push(m),
    })
    // The ticket scan's own table is gone from this test's database, so its candidates query throws.
    db.exec('DROP TABLE ticket_scans')
    const w = new SessionWatcher(db, { ...deps, sources: deps.sources.map((src) => (src.provider === 'claude' ? { ...src, recordPath: async () => record } : src)) })
    await w.scan()
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)?.usd).toBeCloseTo(0.0045, 10)
    expect(told).toEqual(['row data'])
    expect(logged.some((m) => m.startsWith('[orbit] reading session tickets failed'))).toBe(true)
  })
})

describe('SessionWatcher waiting checks', () => {
  const QUESTION = 'Placeholder plan. Which of the two placeholder options should I take?'
  const iso = (ms: number) => new Date(ms).toISOString()
  /** A record whose one turn ended (or runs) with `final`, last written at `at`. */
  const record = (status: ProviderHistoryTurn['status'], at: number, final: string | null = status === 'completed' ? QUESTION : null): ProviderHistory => ({
    turns: [{ userText: 'Placeholder ask', status, assistantFinal: final, startedAt: null, endedAt: status === 'in_progress' ? null : iso(at) }],
    lastActivityAt: iso(at),
    precision: 'ms',
  })

  /** fakeHousekeeper for the waiting task, answering whether the message waits. */
  const waitingHousekeeper = (answer: (input: string) => boolean | Promise<boolean>) =>
    fakeHousekeeper(async (input) => ({ waiting: await answer(input) }), 'waiting')

  /**
   * A watcher listing `sessions` (each scan lists what the array holds then) whose records are `records` by native ref,
   * counting every record read by ref.
   */
  function setup(sessions: OutsideSession[], records: Map<string, ProviderHistory>, over: Partial<Omit<WatcherDeps, 'sources'>> & ProviderDeps = {}) {
    const reads = new Map<string, number>()
    const logs: string[] = []
    const { w, changes } = watcher({
      listClaude: async () => sessions,
      readHistory: async (_provider, ref) => (reads.set(ref, (reads.get(ref) ?? 0) + 1), records.get(ref) ?? null),
      log: (m) => logs.push(m),
      ...over,
    })
    const scan = async () => {
      await w.scan()
      await w.waitingSettled()
    }
    const idOf = (s: OutsideSession) => listExternalSessions(db).find((r) => r.nativeRef === s.nativeRef)!.id
    const needsYou = (s: OutsideSession) =>
      outsideRows(db, '/Users/placeholder', Object.values(REAL_SOURCES)).find((r) => r.id === idOf(s))!.needsYou
    const judgedAt = (s: OutsideSession) =>
      (db.prepare('SELECT waiting_judged_at FROM external_sessions WHERE id = ?').get(idOf(s)) as { waiting_judged_at: number | null }).waiting_judged_at
    return { w, changes, reads, logs, scan, idOf, needsYou, judgedAt }
  }

  /** The shared model-call slots held busy until `free()`: a call through `limit` waits for it. */
  function heldSlot() {
    let free!: () => void
    const slot = new Promise<void>((r) => (free = r))
    const limit = async <T,>(fn: () => Promise<T>): Promise<T> => (await slot, fn())
    return { free, limit }
  }

  it('a completed last turn judged waiting puts the session in Needs you, judged once per record', async () => {
    const s = claude({ lastActivityAt: NOW - 30_000 })
    const records = new Map([[s.nativeRef, record('completed', NOW - 30_000)]])
    const { hk, inputs } = waitingHousekeeper(() => true)
    const { scan, needsYou, changes } = setup([s], records, { housekeeper: () => hk })

    await scan()
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toContain(QUESTION)
    expect(needsYou(s)).toBe(true)
    const broadcasts = changes.length

    // The same record on later scans: not judged again, still waiting, nothing broadcast.
    await scan()
    await scan()
    expect(inputs).toHaveLength(1)
    expect(needsYou(s)).toBe(true)
    expect(changes.length).toBe(broadcasts)
  })

  it('a completed last turn judged not waiting stays out of Needs you, and is not asked again', async () => {
    const s = claude({ lastActivityAt: NOW - 30_000 })
    const records = new Map([[s.nativeRef, record('completed', NOW - 30_000, 'Placeholder summary of finished work.')]])
    const { hk, inputs } = waitingHousekeeper(() => false)
    const { scan, needsYou, idOf } = setup([s], records, { housekeeper: () => hk })

    await scan()
    await scan()
    expect(inputs).toHaveLength(1)
    expect(needsYou(s)).toBe(false)
    expect(getExternalSession(db, idOf(s))!.waitsOnYou).toBe(false)
  })

  it('a newer record stops the old judgment counting at once, before it is judged again', async () => {
    const s = claude({ lastActivityAt: NOW - 30_000 })
    const sessions = [s]
    const records = new Map([[s.nativeRef, record('completed', NOW - 30_000)]])
    let release: (waits: boolean) => void = () => {}
    let hold = false
    const { hk, inputs } = waitingHousekeeper(() => (hold ? new Promise<boolean>((resolve) => (release = resolve)) : true))
    const { w, scan, needsYou } = setup(sessions, records, { housekeeper: () => hk })
    await scan()
    expect(needsYou(s)).toBe(true)

    // Chad answered where it runs: a turn in progress is never judged, and the old judgment no longer counts.
    sessions[0] = { ...s, lastActivityAt: NOW - 20_000 }
    records.set(s.nativeRef, record('in_progress', NOW - 20_000))
    await scan()
    expect(needsYou(s)).toBe(false)
    expect(inputs).toHaveLength(1)

    // That turn ends on another question: out of Needs you until its own judgment lands.
    sessions[0] = { ...s, lastActivityAt: NOW - 10_000 }
    records.set(s.nativeRef, record('completed', NOW - 10_000))
    hold = true
    await w.scan()
    await vi.waitFor(() => expect(inputs).toHaveLength(2))
    expect(needsYou(s)).toBe(false)
    release(true)
    await w.waitingSettled()
    expect(needsYou(s)).toBe(true)
  })

  it('a judgment landing after the record moved on is dropped', async () => {
    const s = claude({ lastActivityAt: NOW - 30_000 })
    const sessions = [s]
    const records = new Map([[s.nativeRef, record('completed', NOW - 30_000)]])
    let release: (waits: boolean) => void = () => {}
    const { hk, inputs } = waitingHousekeeper(() => new Promise<boolean>((resolve) => (release = resolve)))
    const { w, needsYou, idOf } = setup(sessions, records, { housekeeper: () => hk })
    await w.scan()
    await vi.waitFor(() => expect(inputs).toHaveLength(1))

    // The record moves on while the call is out; the late answer is for the old record.
    sessions[0] = { ...s, lastActivityAt: NOW - 20_000 }
    records.set(s.nativeRef, record('in_progress', NOW - 20_000))
    await w.scan()
    release(true)
    await w.waitingSettled()
    expect(needsYou(s)).toBe(false)
    const row = db.prepare('SELECT last_turn, record_activity_at, waits_on_you, waiting_judged_at FROM external_sessions WHERE id = ?').get(idOf(s))
    expect(row).toEqual({ last_turn: 'in_progress', record_activity_at: NOW - 20_000, waits_on_you: null, waiting_judged_at: null })
  })

  it('in progress, interrupted and failed last turns are not judged; an empty final message is settled without a call', async () => {
    const statuses = ['in_progress', 'interrupted', 'failed'] as const
    const sessions = statuses.map(() => claude({ lastActivityAt: NOW - 30_000 }))
    const empty = claude({ lastActivityAt: NOW - 30_000 })
    const records = new Map(sessions.map((s, i) => [s.nativeRef, record(statuses[i]!, NOW - 30_000)]))
    records.set(empty.nativeRef, record('completed', NOW - 30_000, '  '))
    const { hk, inputs } = waitingHousekeeper(() => true)
    const { scan, needsYou, reads } = setup([...sessions, empty], records, { housekeeper: () => hk })

    await scan()
    await scan()
    expect(inputs).toHaveLength(0)
    for (const s of [...sessions, empty]) expect(needsYou(s)).toBe(false)
    // Read by observation, then once more for its final message; settled, it is not read again for that record.
    expect(reads.get(empty.nativeRef)).toBe(2)
    for (const s of sessions) expect(reads.get(s.nativeRef)).toBe(1)
  })

  it('housekeeping off makes no calls and reads nothing more; a record read meanwhile is judged once it is on', async () => {
    const s = claude({ lastActivityAt: NOW - 30_000 })
    const records = new Map([[s.nativeRef, record('completed', NOW - 30_000)]])
    let current: Housekeeper | null = null
    const { hk, inputs } = waitingHousekeeper(() => true)
    const { scan, needsYou, reads } = setup([s], records, { housekeeper: () => current })

    await scan()
    await scan()
    expect(inputs).toHaveLength(0)
    expect(reads.get(s.nativeRef)).toBe(1)
    expect(needsYou(s)).toBe(false)

    current = hk
    await scan()
    expect(inputs).toHaveLength(1)
    expect(needsYou(s)).toBe(true)
  })

  it('a record that cannot be read when judged is settled as not waiting, and says so in the log', async () => {
    const s = claude({ lastActivityAt: NOW - 30_000 })
    const records = new Map([[s.nativeRef, record('completed', NOW - 30_000)]])
    const { hk, inputs } = waitingHousekeeper(() => true)
    let on = false
    const { scan, needsYou, logs, idOf } = setup([s], records, { housekeeper: () => (on ? hk : null) })
    // Observed while housekeeping is off; the record is gone by the time a judging pass reads it.
    await scan()
    records.delete(s.nativeRef)
    on = true
    await scan()
    expect(inputs).toHaveLength(0)
    expect(needsYou(s)).toBe(false)
    expect(logs).toEqual([`[orbit] outside session ${idOf(s)}: its record could not be read as stored, so it is not judged for whether it waits on you`])
  })

  it('a call that fails twice is logged without the message and not retried for the same record, only a later one', async () => {
    const s = claude({ lastActivityAt: NOW - 30_000 })
    const sessions = [s]
    const records = new Map([[s.nativeRef, record('completed', NOW - 30_000)]])
    let fail = true
    const { hk, inputs } = waitingHousekeeper(() => {
      if (fail) throw new Error('housekeeping waiting: placeholder failure')
      return true
    })
    const { scan, needsYou, logs, idOf } = setup(sessions, records, { housekeeper: () => hk })

    await scan()
    await scan()
    // Two tries in the first pass (judgeWaiting tries once more), none in the second.
    expect(inputs).toHaveLength(2)
    expect(needsYou(s)).toBe(false)
    expect(logs).toEqual([`[orbit] judging whether outside session ${idOf(s)} waits on you failed: housekeeping waiting: placeholder failure`])
    expect(logs.join('\n')).not.toContain(QUESTION)

    fail = false
    sessions[0] = { ...s, lastActivityAt: NOW - 10_000 }
    records.set(s.nativeRef, record('completed', NOW - 10_000))
    await scan()
    expect(inputs).toHaveLength(3)
    expect(needsYou(s)).toBe(true)
  })

  it('a call cut short by quitting stores nothing, so the record is judged after a relaunch', async () => {
    const s = claude({ lastActivityAt: NOW - 30_000 })
    const records = new Map([[s.nativeRef, record('completed', NOW - 30_000)]])
    let reject: (err: Error) => void = () => {}
    let quitting = false
    // A disposed housekeeper refuses every later call, the retry included.
    const disposedError = () => new Error('housekeeping waiting: disposed (Orbit is quitting)')
    const { hk, inputs } = waitingHousekeeper(() => (quitting ? Promise.reject(disposedError()) : new Promise<boolean>((_, r) => (reject = r))))
    const { w, idOf, logs } = setup([s], records, { housekeeper: () => hk })
    await w.scan()
    await vi.waitFor(() => expect(inputs).toHaveLength(1))
    w.dispose()
    quitting = true
    reject(disposedError())
    await w.waitingSettled()
    const row = db.prepare('SELECT waits_on_you, waiting_judged_at FROM external_sessions WHERE id = ?').get(idOf(s))
    expect(row).toEqual({ waits_on_you: null, waiting_judged_at: null })
    expect(logs).toEqual([])
  })

  it('at most WAITING_PER_SCAN a pass, newest first, each call through the shared model-call limit', async () => {
    const sessions = Array.from({ length: WAITING_PER_SCAN + 2 }, (_, i) => claude({ lastActivityAt: NOW - 30_000 - i }))
    const records = new Map(sessions.map((s) => [s.nativeRef, record('completed', s.lastActivityAt)]))
    let throughLimit = 0
    const { hk, inputs } = waitingHousekeeper(() => true)
    const { scan, needsYou } = setup(sessions, records, { housekeeper: () => hk, limit: (fn) => (throughLimit++, fn()) })

    await scan()
    expect(inputs).toHaveLength(WAITING_PER_SCAN)
    expect(throughLimit).toBe(WAITING_PER_SCAN)
    expect(sessions.map(needsYou)).toEqual([...Array(WAITING_PER_SCAN).fill(true), false, false])

    await scan()
    expect(inputs).toHaveLength(sessions.length)
    expect(sessions.every(needsYou)).toBe(true)
  })

  it('a tracked session judged waiting is broadcast by the judging pass itself', async () => {
    const s = claude({ lastActivityAt: NOW - 30_000 })
    const records = new Map([[s.nativeRef, record('completed', NOW - 30_000)]])
    let current: Housekeeper | null = null
    const { hk, inputs } = waitingHousekeeper(() => true)
    const { scan, changes, needsYou } = setup([s], records, { housekeeper: () => current })
    await scan()
    const before = changes.length

    // Nothing new listed and the record unchanged: only the judging pass can broadcast on this scan.
    current = hk
    await scan()
    expect(inputs).toHaveLength(1)
    expect(needsYou(s)).toBe(true)
    expect(changes.length).toBe(before + 1)
  })

  it('a session filed while it is judged broadcasts the goal it is filed under now', async () => {
    const s = claude({ lastActivityAt: NOW - 30_000 })
    const records = new Map([[s.nativeRef, record('completed', NOW - 30_000)]])
    let release: (waits: boolean) => void = () => {}
    const { hk, inputs } = waitingHousekeeper(() => new Promise<boolean>((resolve) => (release = resolve)))
    const goals: (string | null)[] = []
    const { w, changes, idOf } = setup([s], records, { housekeeper: () => hk, onRunChange: (goalId) => goals.push(goalId) })
    await w.scan()
    await vi.waitFor(() => expect(inputs).toHaveLength(1))
    const goalId = goal('Placeholder goal')
    const runId = run(goalId, FOLDER, NOW)
    markFiled(db, idOf(s), runId)
    const before = changes.length

    release(true)
    await w.waitingSettled()
    expect(getRun(db, runId)!.waitsOnYou).toBe(true)
    expect(goals).toContain(goalId)
    expect(changes.length).toBe(before)
  })

  it('a filed turn that ended before a step Chad started in its goal is not judged, though exit lines moved its record later', async () => {
    const s = claude({ lastActivityAt: NOW - 10_000 })
    // The turn asked at NOW - 120s; lines the session wrote as it exited moved the record to NOW - 10s.
    const asked: ProviderHistory = {
      turns: [{ userText: 'Placeholder ask', status: 'completed', assistantFinal: QUESTION, startedAt: null, endedAt: iso(NOW - 120_000) }],
      lastActivityAt: iso(NOW - 10_000),
      precision: 'ms',
    }
    const records = new Map([[s.nativeRef, asked]])
    const { hk, inputs } = waitingHousekeeper(() => true)
    let on = false
    const { scan, idOf } = setup([s], records, { housekeeper: () => (on ? hk : null) })
    await scan()
    const id = idOf(s)
    const goalId = goal('Placeholder goal')
    const sessionRun = run(goalId, FOLDER, NOW - 200_000)
    markFiled(db, id, sessionRun)
    // Chad started a step in the goal after the question, before the exit lines.
    run(goalId, FOLDER, NOW - 60_000)
    on = true
    await scan()
    expect(inputs).toHaveLength(0)
    expect(getRun(db, sessionRun)!.waitsOnYou).toBe(false)
    // Settled for its record, dated by its turn's end.
    expect(db.prepare('SELECT waits_on_you, waiting_judged_at, waiting_turn_ended_at FROM external_sessions WHERE id = ?').get(id)).toEqual({
      waits_on_you: 0,
      waiting_judged_at: NOW - 10_000,
      waiting_turn_ended_at: NOW - 120_000,
    })
  })

  it('housekeeping off while a goal suggestion waits for its slot leaves the session due for one', async () => {
    const s = claude({ lastActivityAt: NOW - 30_000 })
    goal('Placeholder goal')
    let current: Housekeeper | null = fakeHousekeeper(async () => ({ goalId: null })).hk
    const { free, limit } = heldSlot()
    const { w, idOf } = setup([s], new Map(), { housekeeper: () => current, limit })
    await w.scan()
    current = null
    free()
    await w.suggestionsSettled()
    expect(db.prepare('SELECT suggestion_tried_at FROM external_sessions WHERE id = ?').get(idOf(s))).toEqual({ suggestion_tried_at: null })
  })

  it('housekeeping switched off mid-pass makes no more calls; the sessions left are not judged and stay due', async () => {
    const sessions = Array.from({ length: 6 }, (_, i) => claude({ lastActivityAt: NOW - 30_000 - i }))
    const records = new Map(sessions.map((s) => [s.nativeRef, record('completed', s.lastActivityAt)]))
    let current: Housekeeper | null = null
    // Chad switches it off as the first answers come back.
    const { hk, inputs } = waitingHousekeeper(() => ((current = null), true))
    const { scan, judgedAt } = setup(sessions, records, { housekeeper: () => current })
    await scan()
    current = hk
    await scan()

    // The first batch was already asked; no later one is.
    expect(inputs.length).toBeGreaterThan(0)
    expect(inputs.length).toBeLessThan(sessions.length)
    expect(sessions.filter((s) => judgedAt(s) !== null)).toHaveLength(inputs.length)
    expect(waitingDue(db, 0, 10)).toHaveLength(sessions.length - inputs.length)
  })

  it('housekeeping switched off while a call waits for its slot sends nothing, and the session stays due', async () => {
    const s = claude({ lastActivityAt: NOW - 30_000 })
    const records = new Map([[s.nativeRef, record('completed', NOW - 30_000)]])
    const { hk, inputs } = waitingHousekeeper(() => true)
    let current: Housekeeper | null = hk
    // The shared slots are busy: the call waits, and Chad switches housekeeping off meanwhile.
    const { free, limit } = heldSlot()
    const { w, idOf, logs, judgedAt } = setup([s], records, { housekeeper: () => current, limit })
    await w.scan()
    current = null
    free()
    await w.waitingSettled()
    expect(inputs).toHaveLength(0)
    expect(logs).toEqual([])
    expect(judgedAt(s)).toBeNull()
    expect(waitingDue(db, 0, 10).map((d) => d.id)).toEqual([idOf(s)])
  })

  it('a record quiet longer than Needs you holds is not judged', async () => {
    const s = claude({ lastActivityAt: NOW - RECENT_MS - 1 })
    const records = new Map([[s.nativeRef, record('completed', NOW - RECENT_MS - 1)]])
    const { hk, inputs } = waitingHousekeeper(() => true)
    const { scan, reads } = setup([s], records, { housekeeper: () => hk })
    await scan()
    expect(reads.get(s.nativeRef)).toBe(1)
    expect(inputs).toHaveLength(0)
  })
})
