// @vitest-environment node
import { observeFixture } from '../../folderWatchFixture'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { zstdCompressSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { codexSource } from '../../../src/main/outside/sources/codex'
import type { CodexCaller } from '../../../src/main/providers/codex/pages'
import type { ThreadListParams } from '../../../src/main/providers/codex/protocol/v2/ThreadListParams'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { scanSessionUsage } from '../../../src/main/cost/scan'
import { scanSessionTickets } from '../../../src/main/tickets/scan'
import { readThreadRecord } from '../../../src/main/outside/thread/tail'
import { ContextualReplies } from '../../../src/main/housekeeping/contextualReplies'
import type { Housekeeper, HousekeepingTask } from '../../../src/main/housekeeping/types'
import { validate } from '../../../src/main/housekeeping/prompts'
import { outsideRows } from '../../../src/main/outside/file'
import { claudeSource, listClaudeSessions } from '../../../src/main/outside/sources/claude'
import type { AppState, OutsideSession, SessionSource } from '../../../src/main/outside/sources/types'
import {
  cursorKey, FIRST_SCAN_WINDOW_MS, type RowDataChange, SessionWatcher, STORE_BATCH, WAITING_PER_SCAN, WATCH_DEBOUNCE_MS, type WatcherDeps,
} from '../../../src/main/outside/watcher'
import type { ProviderHistory, ProviderHistoryTurn } from '../../../src/main/providers/types'
import { RECENT_MS } from '../../../src/shared/outside'
import { type DesktopFields, type ProviderDeps, fakeSource, REAL_SOURCES, watcherDeps } from './fakeSources'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { getExternalSession, listExternalSessions, markDismissed, markFiled, setTrackedRecord, setWaitingJudgment, upsertExternalSession, waitingDue } from '../../../src/main/store/external'
import { createRun, getRun, setNativeRef } from '../../../src/main/store/runs'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import { costsBySession } from '../../../src/main/store/costs'
import { storedRoutines } from '../../../src/main/store/routines'
import { scansOf, setScan } from '../../../src/main/store/scans'
import { ticketsForSession } from '../../../src/main/store/tickets'
import { waitUntil } from '../../processes'
import { linearEvent } from '../tickets/linearFixtures'
import { http, listBody, trigger, TRIGGER_ID, triggerCall, triggerResult } from '../tickets/routineFixtures'

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, stat: vi.fn(fs.stat), readdir: vi.fn(fs.readdir) }
})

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

/** An Orbit run started at `at`. */
function run(folder: string, at: number, opts: { nativeRef?: string } = {}): string {
  const r = createRun(db, {
    instruction: 'Placeholder instruction',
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

it('skips automatic usage record reads while hidden and catches up on return', async () => {
  let visible = false
  const nativeRef = 'aaaaaaaa-0000-4000-8000-000000000201'
  const run = createRun(db, { instruction: 'Test', provider: 'copilot', model: 'm', effort: null, permissionProfile: 'auto', folder: root })
  setNativeRef(db, run.id, nativeRef)
  let profile = root
  const find = vi.fn(async () => null)
  const watcher = new SessionWatcher(db, {
    sources: [{ ...REAL_SOURCES.copilot, recordLookup: () => ({ find, root: () => profile }) }],
    housekeeper: () => null, onChange: () => {}, usageVisible: () => visible,
  })
  try {
    await watcher.scan()
    expect(find).not.toHaveBeenCalled()
    visible = true
    await watcher.scan()
    expect(find).toHaveBeenCalledExactlyOnceWith(nativeRef)
    // A background read queued while visible must recheck visibility after the queue drains.
    const queued = watcher.refreshCopilot(nativeRef)
    visible = false
    await queued
    expect(find).toHaveBeenCalledTimes(1)
    await watcher.refreshCopilot(nativeRef, join(root, 'different'))
    expect(scansOf(db, 'usage_scans', 'copilot', nativeRef)[0]?.scannedAt).not.toBe(0)
    // A finishing older read must not overwrite the release marker.
    const older = watcher.readUsage([{ provider: 'copilot', nativeRef }])
    await Promise.all([older, watcher.refreshCopilot(nativeRef, root)])
    expect(scansOf(db, 'usage_scans', 'copilot', nativeRef)[0]?.scannedAt).toBe(0)
    visible = true
    await watcher.scan()
    expect(find).toHaveBeenCalledTimes(3)
    visible = false
    await watcher.refreshCopilot(nativeRef, root)
    profile = join(root, 'other')
    visible = true
    await watcher.scan()
    expect(find).toHaveBeenCalledTimes(3)
  } finally {
    watcher.dispose()
  }
})

it('reads no Orbit session ids for a record-only Copilot source', async () => {
  const watcher = new SessionWatcher(db, { sources: [REAL_SOURCES.copilot],
    housekeeper: () => null, onChange: () => {} })
  const prepare = vi.spyOn(db, 'prepare')
  try {
    await watcher.scan()
    expect(prepare.mock.calls.filter(([sql]) => sql.startsWith('SELECT native_ref FROM runs WHERE native_ref IS NOT NULL'))).toHaveLength(0)
  } finally {
    prepare.mockRestore()
    watcher.dispose()
  }
})

it('commits once per listing batch and keeps the rows on both sides of a bad insert', async () => {
  const sessions = Array.from({ length: STORE_BATCH + 3 }, (_, i) => claude({ nativeRef: `sample-${i}` }))
  db.exec(`CREATE TRIGGER reject_one AFTER INSERT ON external_sessions WHEN NEW.native_ref = 'sample-2'
    BEGIN SELECT RAISE(FAIL, 'bad row'); END`)
  const log = vi.fn()
  const watcher = new SessionWatcher(db, {
    sources: [fakeSource('claude', { list: async () => sessions })],
    housekeeper: () => null, onChange: () => {}, log,
  })
  const exec = vi.spyOn(db, 'exec')
  try {
    await watcher.scan()
    const sql = exec.mock.calls.map(([sql]) => sql)
    const first = sql.indexOf('SAVEPOINT listed_row')
    const last = sql.lastIndexOf('RELEASE listed_row')
    expect(first).toBeGreaterThan(0)
    expect(sql.slice(first, last + 2).filter(s => s === 'COMMIT')).toHaveLength(2)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('bad row'))
    expect(listExternalSessions(db).map(s => s.nativeRef).sort()).toEqual(sessions.filter((_, i) => i !== 2).map(s => s.nativeRef).sort())
    db.exec('DROP TRIGGER reject_one')
    expect(await watcher.scan()).toBe(1)
  } finally {
    exec.mockRestore()
    watcher.dispose()
  }
})

/** A housekeeper that answers `expected` with `answer`, awaited so a test can hold it, and records each input it was given. */
function fakeHousekeeper(answer: (input: string) => unknown, expected: HousekeepingTask) {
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

it('manual refresh waits for a new full scan even when a narrower one is underway', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const listClaude = vi.fn(async () => { await gate; return [] })
  const listCodex = vi.fn(async () => [codex()])
  const { w } = watcher({ listClaude, listCodex })
  const partial = w.scan(new Set(['claude']))
  const refreshed = w.refreshAll()
  release()
  await Promise.all([partial, refreshed])
  expect(listClaude).toHaveBeenCalledTimes(2)
  expect(listCodex).toHaveBeenCalledTimes(1)
  expect(listExternalSessions(db)).toHaveLength(1)
  listCodex.mockRejectedValueOnce(new Error('offline'))
  await expect(w.refreshAll()).rejects.toThrow(/codex/)
})

it('reports missing desktop metadata even if the preceding scan read it', async () => {
  let broken = false
  const { w } = watcher({
    desktopMeta: async () => {
      if (broken) throw new Error('offline')
      return new Map()
    },
  })
  await w.refreshAll()
  broken = true
  await expect(w.refreshAll()).rejects.toThrow(/claude/)
  broken = false
  await w.refreshAll()
})

describe('discoverForHours', () => {
  it('reports later listing failures and recovery without initiating redundant scans', async () => {
    const listing = vi.fn(async () => [codex()])
    const { w } = watcher({ listCodex: listing })
    const providers = new Set(['codex'] as const)
    expect(await w.discoverForHours(providers)).toBe(true)
    listing.mockRejectedValueOnce(new Error('offline'))
    await w.scan(providers)
    expect(await w.discoverForHours(providers)).toBe(false)
    await w.scan(providers)
    expect(await w.discoverForHours(providers)).toBe(true)
    expect(listing).toHaveBeenCalledTimes(3)
  })

  it('waits for both hours sources when a narrower pass is running and retries a failed listing', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const listing = vi.fn(async () => [codex()])
    listing.mockRejectedValueOnce(new Error('temporarily unavailable'))
    const { w } = watcher({ listClaude: async () => { await gate; return [] }, listCodex: listing })
    const partial = w.scan(new Set(['claude']))
    const providers = new Set(['claude', 'codex'] as const)
    const first = w.discoverForHours(providers)
    release()
    await partial
    expect(await first).toBe(false)
    expect(await w.discoverForHours(providers)).toBe(true)
    expect(listing).toHaveBeenCalledTimes(2)
    expect(listExternalSessions(db)).toHaveLength(1)
  })
})

describe('SessionWatcher exclusions', () => {
  it('orbit runs are never listed', async () => {
    const orbitClaude = claude()
    const orbitCodex = codex()
    run('/Users/placeholder/fixture/run', NOW - 5_000, { nativeRef: orbitClaude.nativeRef })
    run('/Users/placeholder/fixture/run', NOW - 4_000, { nativeRef: orbitCodex.nativeRef })
    const keep = [claude({ startedIn: 'terminal' }), claude({ excluded: null }), codex({ startedIn: 'terminal', excluded: null })]
    const { w, changes } = watcher({
      listClaude: async () => [
        orbitClaude,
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
    const s = codex()
    const { id } = upsertExternalSession(db, s)
    run('/Users/placeholder/fixture/run', NOW, { nativeRef: s.nativeRef })
    const { w } = watcher()

    await w.scan()

    expect(getExternalSession(db, id)).toBeNull()
  })

  it('temp folders are excluded; Claude desktop scratch workspaces and other folders are kept', async () => {
    const tmp = tmpdir()
    const keep = claude({ folder: '/Users/placeholder/fixture/work' })
    // The test runner's home can itself be under /tmp.
    const desktopScratch = claude({ folder: '/Users/placeholder/Library/Application Support/Claude/scratch-workspaces/a/b' })
    const { w } = watcher({
      listClaude: async () => [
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

  it('a new listing version lists the window again without bringing back a session Chad dismissed', async () => {
    setSetting(db, cursorKey('claude', 2), String(NOW - 1_000))
    const dismissed = claude({ lastActivityAt: NOW - 5_000 })
    const kept = claude({ lastActivityAt: NOW - 6_000 })
    markDismissed(db, upsertExternalSession(db, dismissed).id)
    upsertExternalSession(db, kept)
    const deps = watcherDeps({
      listClaude: async () => [dismissed, kept, claude({ lastActivityAt: NOW - 7_000 })],
      housekeeper: () => null,
      onChange: () => {},
      now: () => NOW,
      log: () => {},
    })
    deps.sources[0]!.listingVersion = 3
    const w = new SessionWatcher(db, deps)

    // Only the session never listed before is new; the dismissed one stays dismissed.
    expect(await w.scan()).toBe(1)
    expect(listExternalSessions(db, 'dismissed').map((s) => s.nativeRef)).toEqual([dismissed.nativeRef])
    expect(listExternalSessions(db).map((s) => s.nativeRef)).not.toContain(dismissed.nativeRef)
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
      await w.waitingSettled()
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

  it('is idle while nothing shows sessions and scans on its interval otherwise', async () => {
    let calls = 0
    let open = false
    const timers: (() => void)[] = []
    const { w } = watcher({
      listClaude: async () => (calls++, []),
      shown: () => open,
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

    it('a watch that fails once started (EMFILE) is logged, its provider left to the interval, never thrown', async () => {
      const logs: string[] = []
      let fail!: (err: Error) => void
      const { w } = watchedWatcher({
        log: (m) => logs.push(m),
        folders: [{ provider: 'claude', dir: '/records/claude/projects' }],
        watch: (_dir, _onChange, onError) => {
          fail = onError
          return { close: () => {} }
        },
      })
      w.watchFolders()
      fail(new Error('EMFILE: too many open files, watch'))
      expect(logs).toEqual(['[orbit] watching /records/claude/projects failed; claude sessions update each minute: EMFILE: too many open files, watch'])
    })

    it('does nothing with no window open, logs a folder it cannot watch, and stops watching on stop', async () => {
      const logs: string[] = []
      let open = false
      const { w, calls, write, elapse, closed } = watchedWatcher({
        shown: () => open,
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

    it('passes a nested transcript write to the provider scan through its debounce', async () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-watch-records-')))
      const project = join(dir, 'project')
      mkdirSync(project)
      let listings = 0
      let tick: (() => void) | undefined
      const delays: number[] = []
      const failures: string[] = []
      let onScanned!: () => void
      const scanned = new Promise<void>((resolve) => { onScanned = resolve })
      const { w } = watcher({
        listClaude: async () => (listings++, []),
        folders: [{ provider: 'claude', dir }],
        log: (message) => failures.push(message),
        onScanned,
        setTimeout: (fn, delay) => {
          tick = fn
          delays.push(delay)
          return {} as NodeJS.Timeout
        },
        clearTimeout: () => {},
      })
      try {
        w.watchFolders()
        const transcript = join('project', 'session.jsonl')
        observeFixture(dir, transcript, true)
        writeFileSync(join(dir, transcript), '{}\n', { flush: true })
        await waitUntil(() => {
          if (!failures.length) expect(tick).toBeTypeOf('function')
        })
        expect(failures).toEqual([])
        expect(tick).toBeTypeOf('function')
        expect(delays.every((delay) => delay === WATCH_DEBOUNCE_MS)).toBe(true)
        expect(listings).toBe(0)
        tick!()
        await scanned
        expect(listings).toBe(1)
      } finally {
        w.dispose()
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
    for (let i = 0; i < 300; i++) run(`/Users/placeholder/fixture/runs/${i}`, NOW - i, { nativeRef: `orbit-run-${i}` })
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

describe('SessionWatcher upkeep', () => {
  it('removes a new row whose session later becomes a quiet scheduled run or excluded; filed and dismissed rows are kept', async () => {
    const quietRunLater = claude()
    const automatedLater = claude()
    const stillNew = claude()
    const filed = claude()
    const dismissed = claude()
    const ids = Object.fromEntries(
      Object.entries({ quietRunLater, automatedLater, stillNew, filed, dismissed }).map(([k, s]) => [k, upsertExternalSession(db, s).id]),
    )
    db.prepare("UPDATE external_sessions SET state = 'filed' WHERE id = ?").run(ids['filed']!)
    db.prepare("UPDATE external_sessions SET state = 'dismissed' WHERE id = ?").run(ids['dismissed']!)
    const { w, changes } = watcher({
      // The desktop app now has three of them as quiet scheduled runs; one transcript is relisted with an SDK entry point.
      desktopMeta: async () =>
        new Map([quietRunLater, filed, dismissed].map((s) => [s.nativeRef, desktopMetaOf({ scheduledTaskId: 'task-1', scheduled: true })])),
      listClaude: async () => [{ ...automatedLater, excluded: 'sdk entry point' }],
    })

    expect(await w.scan()).toBe(0)

    expect(getExternalSession(db, ids['quietRunLater']!)).toBeNull()
    expect(getExternalSession(db, ids['automatedLater']!)).toBeNull()
    expect(getExternalSession(db, ids['stillNew']!)?.state).toBe('new')
    expect(getExternalSession(db, ids['filed']!)?.state).toBe('filed')
    expect(getExternalSession(db, ids['dismissed']!)?.state).toBe('dismissed')
    expect(changes).toHaveLength(1)
  })

  function archiveRows(count: number) {
    // Bulk seed the catalog without executing the per-session ingestion path 20,000 times.
    db.prepare(`WITH RECURSIVE ids(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM ids WHERE i < ?1)
      INSERT INTO external_sessions (id, provider, native_ref, first_message, last_activity_at, created_at)
      SELECT 'row-' || i, 'codex', printf('thread-%05d', i), 'Example', ?2 - i, ?2 FROM ids`)
      .run(count, NOW - RECENT_MS - 1_000)
    return Array.from({ length: count }, (_, i) => `thread-${String(i + 1).padStart(5, '0')}`)
  }

  function archiveWatcher(answer: (refs: string[]) => string[] | Promise<string[]>) {
    const requests: ThreadListParams[] = []
    const log = vi.fn()
    const caller: CodexCaller = { call: async <T,>(method: string, input: unknown) => {
      expect(method).toBe('thread/list')
      const params = input as ThreadListParams
      if (params.ancestorThreadId || !params.archived) return { data: [], nextCursor: null } as T
      requests.push(params)
      const ids = await answer(params.includedThreadIds ?? [])
      return { data: ids.map((id) => ({ id })), nextCursor: null } as T
    } }
    const sources = [codexSource({ codex: caller, readHistory: async () => null, env: { CODEX_HOME: root } })]
    const start = () => new SessionWatcher(db, { sources, housekeeper: () => null, onChange: () => {}, now: () => NOW, log })
    return { start, requests, log }
  }

  it('rotates the real Codex archive check through 201 rows, retries errors and resumes after restart', async () => {
    const ids = archiveRows(201)
    const get = (ref: string) => db.prepare("SELECT id, state FROM external_sessions WHERE provider = 'codex' AND native_ref = ?").get(ref)
    let triedFirstPage = false
    const { start, requests, log } = archiveWatcher(async (refs) => {
      if (!triedFirstPage) {
        triedFirstPage = true
        throw new Error('archive fixture failure')
      }
      if (refs[0] === ids[0]) {
        await Promise.resolve()
        expect(markFiled(db, String(get(ids[1]!)!['id']), run(FOLDER, NOW))).toBe(true)
        // One positive row, one filed during the request, and a positive ID that was never asked about.
        return [ids[0]!, ids[1]!, ids[200]!]
      }
      return refs.includes(ids[100]!) ? [ids[100]!] : []
    })
    let w = start()
    await w.scan()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('archive fixture failure'))
    expect(get(ids[0]!)).toMatchObject({ state: 'new' })

    await w.scan()
    expect(requests.map(({ includedThreadIds }) => includedThreadIds)).toEqual([ids.slice(0, 100), ids.slice(0, 100)])
    expect(get(ids[0]!)).toBeUndefined()
    expect(get(ids[1]!)).toMatchObject({ state: 'filed' })
    expect(get(ids[200]!)).toMatchObject({ state: 'new' })

    w.dispose()
    db.close()
    db = openDb(dbPath())
    w = start()
    // Move the anchor and the rest of the catalog in activity order. Insert behind the cursor and remove its anchor.
    db.prepare('UPDATE external_sessions SET last_activity_at = last_activity_at - 100000').run()
    db.prepare('DELETE FROM external_sessions WHERE native_ref = ?').run(ids[99]!)
    const inserted = upsertExternalSession(db, codex({ nativeRef: 'thread-00000', folder: null })).id
    await w.scan()
    await w.scan()
    expect(requests.map(({ includedThreadIds }) => includedThreadIds).slice(1)).toEqual([
      ids.slice(0, 100), ids.slice(100, 200), ids.slice(200),
    ])
    expect(get(ids[100]!)).toBeUndefined()
    expect(get(ids[200]!)).toMatchObject({ state: 'new' })
    await w.scan()
    expect(requests.at(-1)?.includedThreadIds?.[0]).toBe('thread-00000')
    expect(getExternalSession(db, inserted)?.state).toBe('new')
    w.dispose()
  })

  it('checks a stable archive page without rewriting the same cursor', async () => {
    archiveRows(4)
    const { start, requests } = archiveWatcher(() => [])
    const w = start()
    db.exec(`CREATE TEMP TABLE cursor_writes(key);
      CREATE TEMP TRIGGER check_cursor AFTER UPDATE ON settings WHEN NEW.key = 'outside.archiveCursor.codex'
      BEGIN INSERT INTO cursor_writes VALUES(NEW.key); END`)
    try {
      await w.scan()
      await w.scan()
      expect(requests).toHaveLength(2)
      expect(db.prepare('SELECT * FROM cursor_writes').all()).toEqual([])
    } finally { w.dispose() }
  })

  it('materializes only the requested archive page of a 20,000-row catalog and seeks without sorting', async () => {
    const ids = archiveRows(20_000)
    const { start, requests } = archiveWatcher(() => [])
    let query = ''
    const rowCounts: number[] = []
    const prepare = db.prepare.bind(db)
    const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql)
      if (sql.startsWith('SELECT native_ref, id FROM external_sessions')) {
        query = sql
        const all = statement.all.bind(statement)
        vi.spyOn(statement, 'all').mockImplementation((...args) => {
          const rows = all(...args)
          rowCounts.push(rows.length)
          return rows
        })
      }
      return statement
    })
    const w = start()
    try {
      for (let i = 0; i < 3; i++) await w.scan()
      expect(rowCounts).toEqual([100, 100, 100])
      expect(requests.map(({ includedThreadIds, limit }) => [includedThreadIds, limit])).toEqual([
        [ids.slice(0, 100), 100], [ids.slice(100, 200), 100], [ids.slice(200, 300), 100],
      ])
      const plan = prepare(`EXPLAIN QUERY PLAN ${query}`).all('codex', ids[99]!, 100).map((row) => row['detail']).join('\n')
      expect(plan).toMatch(/SEARCH external_sessions USING .*INDEX .*provider=\?.*native_ref>\?/)
      expect(plan).not.toContain('TEMP B-TREE')
    } finally {
      spy.mockRestore()
      w.dispose()
    }
  })
})

describe('SessionWatcher Codex rollout batches', () => {
  const name = (id: string) => `rollout-2026-11-26T11-00-00-${id}.jsonl`
  const home = () => join(root, 'codex-home')
  const archive = () => join(home(), 'archived_sessions')
  const live = () => join(home(), 'sessions')
  const line = (type: string, payload: object) =>
    JSON.stringify({ timestamp: new Date(NOW - 2000).toISOString(), type, payload }) + '\n'
  const transcript = (text: string) => line('response_item', {
    type: 'message', role: 'assistant', content: [{ type: 'output_text', text }],
  })
  const metered = (id: string) => line('turn_context', { model: 'gpt-6.2-astra' }) + line('token_usage_record', {
    response_id: `response-${id}`, turn_id: 'fixture-turn', usage: { input_tokens: 1200, output_tokens: 50, total_tokens: 1250 },
  })
  const tables = ['ticket_scans', 'usage_scans'] as const
  const recordsAt = (ref: string) => tables.map((table) => scansOf(db, table, 'codex', ref).map(({ path, scannedTo }) => [path, scannedTo]))
  const recursive = () => vi.mocked(readdir).mock.calls.filter(([, options]) => typeof options === 'object' && options?.recursive)
    .map(([dir]) => String(dir))
  const pass = async (source: SessionSource, ref: string) => {
    const sessions = [{ provider: 'codex', nativeRef: ref }] as const
    const log = vi.fn()
    await scanSessionTickets(db, [source], { sessions, now: () => NOW, log })
    await scanSessionUsage(db, [source], { sessions, now: () => NOW, log })
    return log
  }
  function sourceFor(listed: OutsideSession[], env = { CODEX_HOME: home() }, afterSubrecords?: (ref: string) => void) {
    const caller: CodexCaller = { call: async <T,>(_method: string, input: unknown) => {
      const params = input as ThreadListParams
      if (params.ancestorThreadId) afterSubrecords?.(params.ancestorThreadId)
      return { data: params.useStateDbOnly ? listed.map((s) => ({
        id: s.nativeRef, source: 'cli', originator: 'codex-tui', cwd: s.folder, preview: s.firstMessage,
        updatedAt: s.lastActivityAt / 1000, createdAt: s.lastActivityAt / 1000,
      })) : [], nextCursor: null } as T
    } }
    return codexSource({ codex: caller, readHistory: async () => ({ turns: [], lastActivityAt: null, precision: 's' }), env })
  }

  it('shares two directory reads across observation and both record scans of a 2,000-file archive', async () => {
    mkdirSync(live(), { recursive: true })
    mkdirSync(archive())
    const rows = Array.from({ length: 32 }, (_, i) => codex({ nativeRef: `fixture-${i}`, lastActivityAt: NOW - (i + 1) * 1_000 }))
    const content = transcript('A synthetic archived answer') + metered('sample')
    const compressed = zstdCompressSync(Buffer.from(content))
    for (let i = 0; i < 2000; i++) {
      const archivePath = join(archive(), name(rows[i]?.nativeRef ?? `other-${i}`) + '.zst')
      writeFileSync(archivePath, compressed)
      utimesSync(archivePath, NOW / 1000 - 1, NOW / 1000 - 1)
    }
    const source = sourceFor(rows)
    const w = new SessionWatcher(db, { sources: [source], housekeeper: () => null, onChange: () => {}, now: () => NOW })
    try {
      vi.mocked(readdir).mockClear()
      expect(await w.scan()).toBe(rows.length)
      expect(recursive()).toEqual([live(), archive()])
      const entries = await Promise.all(vi.mocked(readdir).mock.results.map(({ value }) => value))
      expect(entries.map((result) => result.length)).toEqual([0, 2000])
      // Observation covers all 32. Both record scans use their usual 20-session budget under that same listing.
      for (const { nativeRef } of rows.slice(0, 20)) {
        expect(recordsAt(nativeRef)).toEqual(tables.map(() => [[join(archive(), name(nativeRef) + '.zst'), Buffer.byteLength(content)]]))
        expect(costsBySession(db).get(`codex:${nativeRef}`)?.usd).toBeGreaterThan(0)
      }
      const ref = rows[0]!.nativeRef
      const stored = await readThreadRecord(join(archive(), name(ref) + '.zst'), source.parseThread)
      expect(stored?.thread.items.at(-1)).toMatchObject({ kind: 'assistant', text: 'A synthetic archived answer' })
      const path = join(live(), name(ref))
      const issue = {
        id: crypto.randomUUID(),
        identifier: 'SAMPLE-920',
        title: 'Synthetic test issue',
        url: 'https://linear.app/example/issue/SAMPLE-920/synthetic-test-issue',
      }
      const ticket = linearEvent(ref, new Date(NOW - 1000).toISOString(), 'linear.CreateIssue', {
        isError: false, structuredContent: { issue }, content: [{ type: 'text', text: JSON.stringify({ issue }) }],
      }) + '\n'
      const resumed = content + ticket + transcript('A newer plain answer')
      writeFileSync(path, resumed)
      utimesSync(path, NOW / 1000, NOW / 1000)
      await pass(source, ref)
      expect(recordsAt(ref)).toEqual(tables.map(() => [[path, Buffer.byteLength(resumed)]]))
      expect(ticketsForSession(db, 'codex', ref).map((issue) => issue.id)).toEqual(['SAMPLE-920'])
      const previousCost = costsBySession(db).get(`codex:${ref}`)?.usd
      expect((await readThreadRecord(path, source.parseThread))?.thread.items.at(-1)).toMatchObject({
        kind: 'assistant', text: 'A newer plain answer',
      })
      vi.mocked(readdir).mockClear()
      appendFileSync(path, transcript('The resumed file grew'))
      await pass(source, ref)
      expect(recursive()).toEqual([])
      expect(recordsAt(ref)).toEqual(tables.map(() => [[path, Buffer.byteLength(resumed + transcript('The resumed file grew'))]]))
      expect(costsBySession(db).get(`codex:${ref}`)?.usd).toBe(previousCost)

      // An atomic replacement at the same path can have a larger size than the saved offset.
      const replaced = transcript('R'.repeat(resumed.length * 2)) + metered('replacement') + metered('more')
      writeFileSync(path + '.replacement', replaced)
      renameSync(path + '.replacement', path)
      await pass(source, ref)
      expect(recordsAt(ref)).toEqual(tables.map(() => [[path, Buffer.byteLength(replaced)]]))
      expect(costsBySession(db).get(`codex:${ref}`)?.usd).toBeCloseTo(previousCost! * 2, 10)
    } finally {
      w.dispose()
    }
  })

  it('preserves offsets when a chosen file vanishes and finds moves, misses and a new home on later passes', async () => {
    mkdirSync(live(), { recursive: true })
    mkdirSync(archive())
    const s = codex({ nativeRef: 'moving-rollout' })
    upsertExternalSession(db, s)
    const env = { CODEX_HOME: home() }
    const plain = join(live(), name(s.nativeRef))
    const moved = join(archive(), name(s.nativeRef))
    let remove = false
    const source = sourceFor([], env, () => {
      if (remove) {
        remove = false
        unlinkSync(moved)
      }
    })
    const text = transcript('Original fixture') + metered('original')
    writeFileSync(plain, text)
    await pass(source, s.nativeRef)
    renameSync(plain, moved)
    await pass(source, s.nativeRef)
    expect(recordsAt(s.nativeRef)).toEqual(tables.map(() => [[moved, Buffer.byteLength(text)]]))

    remove = true
    appendFileSync(moved, transcript('A record that disappeared'))
    const log = await pass(source, s.nativeRef)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('record is unavailable'))
    expect(recordsAt(s.nativeRef)).toEqual(tables.map(() => [[moved, Buffer.byteLength(text)]]))

    const nextHome = join(root, 'second-codex-home')
    mkdirSync(join(nextHome, 'sessions'), { recursive: true })
    env.CODEX_HOME = nextHome
    writeFileSync(moved, text + transcript('Never read across homes'))
    vi.mocked(readdir).mockClear()
    await pass(source, s.nativeRef)
    expect(recursive()).toEqual(tables.flatMap(() => [join(nextHome, 'sessions'), join(nextHome, 'archived_sessions')]))
    expect(recordsAt(s.nativeRef)).toEqual(tables.map(() => [[moved, Buffer.byteLength(text)]]))

    const next = join(nextHome, 'sessions', name(s.nativeRef))
    const updated = transcript('From the current home') + metered('replacement')
    writeFileSync(next, updated)
    await pass(source, s.nativeRef)
    expect(recordsAt(s.nativeRef)).toEqual(tables.map(() => [[next, Buffer.byteLength(updated)]]))
  })

  it('does not commit tokens from a rollout removed after it was opened', async () => {
    mkdirSync(live(), { recursive: true })
    const s = codex({ nativeRef: 'removed-after-open' })
    upsertExternalSession(db, s)
    const path = join(live(), name(s.nativeRef))
    const source = sourceFor([])
    const original = transcript('Original accounting') + metered('first')
    writeFileSync(path, original)
    await pass(source, s.nativeRef)
    const cost = costsBySession(db).get(`codex:${s.nativeRef}`)?.usd
    appendFileSync(path, metered('disappearing'))
    const stats = vi.mocked(stat)
    const real = stats.getMockImplementation()!
    let reads = 0
    stats.mockImplementation((...args) => {
      // The remembered path and the pre-read snapshot both resolve. The commit-time check finds it gone.
      if (args[0] === path && ++reads === 3) unlinkSync(path)
      return real(...args)
    })
    const log = vi.fn()
    try {
      await scanSessionUsage(db, [source], { sessions: [s], now: () => NOW, log })
      expect(reads).toBe(3)
      expect(log).toHaveBeenCalledWith(expect.stringContaining('a record changed while reading usage'))
      expect(recordsAt(s.nativeRef)).toEqual(tables.map(() => [[path, Buffer.byteLength(original)]]))
      expect(costsBySession(db).get(`codex:${s.nativeRef}`)).toMatchObject({ usd: cost, partial: true })
    } finally {
      stats.mockImplementation(real)
    }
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

  it('stats only the changed transcript and reconciles missed events on a full scan', async () => {
    const watches = new Map<string, (file?: string) => void>()
    let flush!: () => void
    let done!: () => void
    const flushScan = () => new Promise<void>((resolve) => {
      done = resolve
      flush()
    })
    const signalsDir = join(root, 'signals')
    mkdirSync(signalsDir)
    env = { CLAUDE_PROJECTS_DIR: projects + '/', CLAUDE_DESKTOP_SESSIONS_DIR: desktop + '/' }
    const watched = claudeSource({ env, signalsDir, readHistory: async () => null, live: async () => null })
    const w = new SessionWatcher(db, {
      sources: [watched], housekeeper: () => null, onChange: () => {}, now: () => NOW, onScanned: () => { if (done) setImmediate(done) },
      watch: (dir, changed) => {
        watches.set(dir, changed)
        return { close() {} }
      },
      setTimeout: (fn) => {
        flush = fn
        return {} as NodeJS.Timeout
      },
    })
    for (let i = 0; i < 100; i++) {
      const ref = '5c000000-0000-4000-8000-' + String(i).padStart(12, '0')
      transcript(ref, NOW - 10000)
      run(ref, 'local_' + i)
      if (i >= 90) writeFileSync(join(signalsDir, ref + '.json'), JSON.stringify({
        session_id: ref, transcript_path: join(projects, '-tmp-orbit-fixture-outside', ref + '.jsonl'), at: Date.now(),
      }))
    }
    w.watchFolders()
    await w.scan()
    expect(stored()).toHaveLength(10)
    const key = cursorKey('claude', watched.listingVersion)
    const before = getSetting(db, key)
    const file = join('-tmp-orbit-fixture-outside', WAITING + '.jsonl')
    transcript(FINISHED, NOW - 5000)
    transcript(WAITING, NOW - 2000)
    vi.mocked(stat).mockClear()
    watches.get(projects + '/')!(file)
    await flushScan()
    const paths = vi.mocked(stat).mock.calls.map(([path]) => String(path)).filter((p) => p.startsWith(projects) || p.startsWith(desktop))
    expect(paths).toEqual([join(projects, file)])
    expect(getSetting(db, key)).toBe(before)
    run(WAITING, 'local_1', { waiting: true })
    watches.get(desktop + '/')!('acct/org/local_1.json')
    await flushScan()
    expect(stored()).toContain(WAITING)
    expect(stored()).toHaveLength(11)
    await w.scan()
    expect(Number(getSetting(db, key))).toBe(NOW - 2000)
    w.dispose()
  })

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
        message: { content: [{ type: 'tool_use', id: `toolu_${id}`, name: 'mcp__claude_ai_Linear__save_issue', input: { team: 'Example Team', title: `Ticket ${id}` } }] },
      },
      {
        type: 'user',
        timestamp: '2026-11-26T11:00:01.000Z',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: `toolu_${id}`,
              content: [{ type: 'text', text: JSON.stringify({ id, title: `Ticket ${id}`, url: `https://linear.app/example-workspace/issue/${id}/ticket`, status: 'Todo', statusType: 'unstarted' }) }],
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
    writeFileSync(ticketRecord, createdLines('SAMPLE-7548'))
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
    writeFileSync(record, createdLines('SAMPLE-7548') + createdLines('SAMPLE-7549'))
    const { w, ticketChanges } = ticketWatcher([s], { [s.nativeRef]: record })
    await w.scan()
    expect(ticketsForSession(db, 'claude', s.nativeRef).map((t) => t.id)).toEqual(['SAMPLE-7548', 'SAMPLE-7549'])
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
    writeFileSync(record, createdLines('SAMPLE-7550') + usageLine)
    const { w, ticketChanges } = ticketWatcher([s], { [s.nativeRef]: record })
    await w.scan()
    expect(ticketsForSession(db, 'claude', s.nativeRef).map((t) => t.id)).toEqual(['SAMPLE-7550'])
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
    writeFileSync(record, createdLines('SAMPLE-7550'))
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

  /** A watcher whose Claude and Codex listings fail while `fails` says so, and what each scan told onScanned. */
  function failingWatcher(fails: { claude: boolean; codex: boolean }) {
    const readAll: boolean[] = []
    const failing = (provider: 'claude' | 'codex') => async () => {
      if (fails[provider]) throw new Error(`${provider}: EACCES: permission denied`)
      return []
    }
    const deps = watcherDeps({ listClaude: failing('claude'), listCodex: failing('codex'), housekeeper: () => null, onChange: () => {}, onScanned: (_states, all) => readAll.push(all), now: () => NOW, log: () => {} })
    return { w: new SessionWatcher(db, deps), readAll }
  }

  it('tells onScanned every provider was read only once each has listed: not after a scan whose Claude listing failed, then after the next', async () => {
    const fails = { claude: true, codex: false }
    const { w, readAll } = failingWatcher(fails)
    await w.scan()
    fails.claude = false
    await w.scan()
    expect(readAll).toEqual([false, true])
  })

  it('reads nothing of a provider a scan did not cover: a Codex-only scan after a failed Claude listing leaves Claude unread', async () => {
    const fails = { claude: true, codex: false }
    const { w, readAll } = failingWatcher(fails)
    await w.scan()
    fails.claude = false
    await w.scan(new Set(['codex']))
    expect(readAll).toEqual([false, false])
    await w.scan()
    expect(readAll).toEqual([false, false, true])
  })

  it('counts a provider whose listing failed on two scans in a row as read (one not installed or signed out never lists)', async () => {
    const fails = { claude: false, codex: true }
    const { w, readAll } = failingWatcher(fails)
    await w.scan()
    await w.scan()
    await w.scan()
    expect(readAll).toEqual([false, true, true])
  })

  it("keeps a provider's failures in a row across scans of other providers: Claude failing, a Codex-only scan, then Claude failing again is two", async () => {
    const fails = { claude: true, codex: true }
    const { w, readAll } = failingWatcher(fails)
    await w.scan()
    // A scan of Codex alone neither lists Claude nor ends its run of failures (Codex fails a second time in a row).
    await w.scan(new Set(['codex']))
    expect(readAll).toEqual([false, false])
    fails.codex = false
    await w.scan()
    expect(readAll).toEqual([false, false, true])
  })

  it("hands onScanned each scanned source's app state, and its archived check the state that same scan read", async () => {
    const s = claude()
    const state = new Map<string, AppState>([
      [
        s.nativeRef,
        { title: 'Placeholder', desktopSessionId: 'local_x', lastFocusedAt: null, awaitingPerson: true, cwd: null, scheduledTaskId: 'task-1', scheduled: true, startedAt: null, turnOpen: false, summary: null, wrapUp: null, parentRef: null },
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

  it('names only the outside session whose record advanced', async () => {
    const a = claude({ lastActivityAt: NOW - 3000 })
    const b = claude({ lastActivityAt: NOW - 2000 })
    const records = new Map([a, b].map((s) => [s.nativeRef, record('in_progress', s.lastActivityAt)]))
    const onChange = vi.fn()
    const { scan, idOf } = setup([a, b], records, { onChange })
    await scan()
    onChange.mockClear()
    b.lastActivityAt = NOW
    records.set(b.nativeRef, record('completed', NOW))
    await scan()
    expect(onChange).toHaveBeenCalledExactlyOnceWith([idOf(b)])
  })

  /** The shared model-call slots held busy until `free()`: a call through `limit` waits for it. */
  function heldSlot() {
    let free!: () => void
    const slot = new Promise<void>((r) => (free = r))
    const limit = async <T,>(fn: () => Promise<T>): Promise<T> => (await slot, fn())
    return { free, limit }
  }

  it('retries a concurrent rollout append after the listing cursor passes its session', async () => {
    const at = NOW - 30_000
    const s = codex({ lastActivityAt: at })
    const path = join(root, 'concurrent.jsonl')
    writeFileSync(path, '{}\n')
    const completed = (turnId: string) => {
      const history = record('completed', at)
      history.turns[0]!.turnId = turnId
      return history
    }
    const readHistory = vi.fn(async (): Promise<ProviderHistory | null> => completed('latest'))
    const concurrent = async () => {
      appendFileSync(path, JSON.stringify({ timestamp: iso(at), type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'latest' } }) + '\n')
      return record('in_progress', at)
    }
    readHistory.mockImplementationOnce(concurrent).mockImplementationOnce(concurrent)
      .mockResolvedValueOnce(completed('older'))
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('History read timed out after 10000 ms'))
    const find = vi.fn(async (_ref: string, _refresh?: boolean) => path)
    const source = fakeSource('codex', {
      list: async () => readHistory.mock.calls.length ? [] : [s],
      readHistory, recordLookup: () => ({ find, root: () => root }),
    })
    const w = new SessionWatcher(db, { sources: [source], housekeeper: () => null, now: () => NOW, onChange: () => {} })
    try {
      await w.scan()
      const id = listExternalSessions(db)[0]!.id
      expect(getExternalSession(db, id)?.recordActivityAt).toBeNull()
      await w.scan()
      expect(getExternalSession(db, id)?.recordActivityAt).toBeNull()
      // The file is now stable, but the app-server still has the preceding turn.
      await w.scan()
      expect(find).toHaveBeenCalledWith(s.nativeRef, true)
      expect(getExternalSession(db, id)?.recordActivityAt).toBeNull()
      // Older rollouts record completion without a turn ID. A null history
      // cannot settle that completion either.
      appendFileSync(path, JSON.stringify({ timestamp: iso(at), type: 'event_msg', payload: { type: 'task_complete' } }) + '\n')
      await w.scan()
      expect(find.mock.calls.filter(([, refresh]) => refresh)).toHaveLength(2)
      expect(getExternalSession(db, id)?.recordActivityAt).toBeNull()
      // A transient timeout during the retry cannot acknowledge the completion.
      await w.scan()
      expect(getExternalSession(db, id)?.recordActivityAt).toBeNull()
      await w.scan()
      expect(getExternalSession(db, id)?.recordActivityAt).toBe(at)
      await w.scan()
      expect(readHistory).toHaveBeenCalledTimes(6)
    } finally { w.dispose() }
  })

  it('judges a second Codex completion in one second and ignores unrelated rollout appends', async () => {
    const at = NOW - 30_000
    const s = codex({ lastActivityAt: at })
    const path = join(root, 'same-second.jsonl')
    const completed = (turnId: string, final: string): ProviderHistory => ({
      ...record('completed', at, final),
      precision: 's',
      turns: [{ ...record('completed', at, final).turns[0]!, turnId }],
    })
    const boundary = (turnId: string) => JSON.stringify({ timestamp: iso(at), type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId } }) + '\n'
    let history = completed('first', QUESTION)
    writeFileSync(path, boundary('first'))
    const nextAnswer = 'One packaging check is still missing.'
    const nextReply = 'Can you identify which packaging check is missing?'
    let resolveSecond!: (value: unknown) => void
    const second = new Promise((r) => { resolveSecond = r })
    const { hk, inputs } = fakeHousekeeper((input) => input.includes(QUESTION) ? { waiting: true, reply: nextReply } : second, 'waiting')
    const replies = new ContextualReplies(() => hk)
    const readHistory = vi.fn(async () => history)
    const w = new SessionWatcher(db, {
      sources: [fakeSource('codex', { list: async () => [s], readHistory, recordPath: async () => path })],
      housekeeper: () => hk, replies, now: () => NOW, onChange: () => {},
    })
    try {
      await w.scan()
      await w.waitingSettled()
      const id = listExternalSessions(db)[0]!.id
      const ref = { type: 'outside', id } as const
      expect(getExternalSession(db, id)?.waitsOnYou).toBe(true)
      expect(replies.read(ref, { items: [{ kind: 'assistant', id: 'a', text: QUESTION, at: iso(at) }] }, () => true)).toBeUndefined()

      appendFileSync(path, '{"type":"event_msg","payload":{"type":"token_count"}}\n')
      await w.scan()
      await w.waitingSettled()
      expect(readHistory).toHaveBeenCalledTimes(2)
      expect(inputs).toHaveLength(1)
      expect(getExternalSession(db, id)?.waitsOnYou).toBe(true)

      appendFileSync(path, boundary('second'))
      await w.scan()
      await w.waitingSettled()
      expect(inputs).toHaveLength(1)
      // The app-server catches up after the rollout already recorded the second completion.
      history = completed('second', nextAnswer)
      // After observation, Codex flushes usage while the waiting check reads that same completed turn.
      readHistory.mockResolvedValueOnce(history).mockImplementationOnce(async () => {
        appendFileSync(path, '{"type":"event_msg","payload":{"type":"token_count"}}\n')
        return history
      })
      await w.scan()
      await vi.waitFor(() => expect(inputs).toHaveLength(2))
      expect(getExternalSession(db, id)?.recordActivityAt).toBe(at)
      expect(getExternalSession(db, id)?.waitsOnYou).toBe(false)
      expect(setWaitingJudgment(db, id, at, true, 'first')).toBe(false)
      resolveSecond({ waiting: false, reply: nextReply })
      await w.waitingSettled()
      expect(replies.read(ref, { items: [{ kind: 'assistant', id: 'b', text: nextAnswer, at: iso(at) }] },
        (turn) => 'recordRevision' in turn && turn.recordRevision === undefined && turn.turnId === 'second',
      )).toEqual({ id: 'b', text: nextReply })

      s.lastActivityAt = at + 1_000
      history = { ...history, lastActivityAt: iso(s.lastActivityAt) }
      appendFileSync(path, '{"type":"event_msg","payload":{"type":"token_count"}}\n')
      await w.scan()
      await w.waitingSettled()
      expect(getExternalSession(db, id)?.recordActivityAt).toBe(s.lastActivityAt)
      expect(inputs).toHaveLength(2)
    } finally {
      w.dispose()
    }
  })

  function waitingCodex({
    turnId = 'verified-turn', persistedTurnId = turnId,
  }: { turnId?: string; persistedTurnId?: string | null } = {}) {
    const at = NOW - 30_000
    const s = codex({ lastActivityAt: at })
    const dir = join(root, 'sessions')
    mkdirSync(dir)
    const path = join(dir, `rollout-2026-11-26T11-00-00-${s.nativeRef}.jsonl`)
    const boundary = (turn: string, kind = 'task_complete') =>
      JSON.stringify({ timestamp: iso(at), type: 'event_msg', payload: { type: kind, turn_id: turn } }) + '\n'
    writeFileSync(path, boundary(turnId))
    const history: ProviderHistory = {
      ...record('completed', at),
      precision: 's',
      turns: [{ ...record('completed', at).turns[0]!, turnId, steeredText: 'Use the expanded format for the second option' }],
    }
    const id = upsertExternalSession(db, s).id
    setTrackedRecord(db, id, {
      lastTurn: 'completed', recordActivityAt: at, awaitingUser: false, jobsText: null,
      sig: `listed:${at}`, waitingTurnId: persistedTurnId,
    })
    const readLatestTurn = vi.fn(async (_ref: string, _turn: string, _signal: AbortSignal): Promise<ProviderHistory | null> => history)
    const readHistory = vi.fn(async (): Promise<ProviderHistory | null> => null)
    const pages = vi.fn((_method: string, _params: unknown) => ({ data: [], nextCursor: null }))
    const caller: CodexCaller = { call: async <T,>(method: string, params: unknown) => pages(method, params) as T }
    const source = codexSource({ codex: caller, readHistory, readLatestTurn, env: { CODEX_HOME: root } })
    const judged = () => db.prepare('SELECT waiting_judged_at FROM external_sessions WHERE id = ?').get(id)?.['waiting_judged_at']
    const start = (housekeeper: () => Housekeeper | null, replies?: ContextualReplies, now = () => NOW) =>
      new SessionWatcher(db, { sources: [source], housekeeper, replies, now, onChange: () => {} })
    return { id, s, path, boundary, history, at, readLatestTurn, readHistory, pages, judged, start }
  }

  it('backs off directory walks for a compressed waiting turn and retries a restored plain record', async () => {
    const fixture = waitingCodex()
    const { hk } = waitingHousekeeper(() => true)
    let now = NOW
    const w = fixture.start(() => hk, undefined, () => now)
    const text = fixture.boundary('verified-turn')
    writeFileSync(fixture.path + '.zst', zstdCompressSync(Buffer.from(text)))
    rmSync(fixture.path)
    try {
      await w.scan()
      await w.waitingSettled()
      expect(fixture.readLatestTurn).not.toHaveBeenCalled()
      vi.mocked(readdir).mockClear()
      await w.scan()
      await w.waitingSettled()
      expect(vi.mocked(readdir).mock.calls.filter(([, opts]) => typeof opts === 'object' && opts?.recursive)).toHaveLength(0)
      writeFileSync(fixture.path, text)
      now += 5 * 60_000
      await w.scan()
      await w.waitingSettled()
      expect(fixture.readLatestTurn).toHaveBeenCalledOnce()
    } finally { w.dispose() }
  })

  it('defers when the stored Codex turn ID is missing and never replays history to find it', async () => {
    const fixture = waitingCodex({ persistedTurnId: null })
    const { hk, inputs } = waitingHousekeeper(() => true)
    const w = fixture.start(() => hk)
    try {
      await w.scan()
      await w.waitingSettled()
      expect(fixture.readLatestTurn).not.toHaveBeenCalled()
      expect(fixture.readHistory).not.toHaveBeenCalled()
      expect(inputs).toHaveLength(0)
      expect(fixture.judged()).toBeNull()
    } finally {
      w.dispose()
    }
  })

  it('checks older eligible turns when a full batch needs newer Codex evidence', async () => {
    const f = waitingCodex()
    for (let i = 0; i < WAITING_PER_SCAN; i++) {
      const at = NOW - (i + 1) * 1000
      const id = upsertExternalSession(db, codex({ lastActivityAt: at })).id
      setTrackedRecord(db, id, {
        lastTurn: 'completed', recordActivityAt: at, awaitingUser: false, jobsText: null, sig: `listed:${at}`,
      })
    }
    const { hk, inputs } = waitingHousekeeper(() => true)
    const w = f.start(() => hk)
    try {
      await w.scan()
      await w.waitingSettled()
      expect(inputs).toHaveLength(0)
      await w.scan()
      await w.waitingSettled()
      expect(inputs).toHaveLength(1)
      expect(f.judged()).toBe(f.at)
      expect(waitingDue(db, 0, WAITING_PER_SCAN)).toHaveLength(WAITING_PER_SCAN)
    } finally {
      w.dispose()
    }
  })

  it.each(['revision', 'new turn'] as const)('defers a Codex waiting read with a changed %s in the same second', async (change) => {
    const f = waitingCodex()
    const { hk, inputs } = waitingHousekeeper(() => true)
    const w = f.start(() => hk)
    f.readLatestTurn.mockImplementationOnce(async () => {
      appendFileSync(f.path, change === 'revision' ? '{"type":"event_msg","payload":{"type":"token_count"}}\n' : f.boundary('newer-turn', 'task_started'))
      return f.history
    })
    try {
      await w.scan()
      await w.waitingSettled()
      expect(f.readLatestTurn).toHaveBeenCalledExactlyOnceWith(f.s.nativeRef, 'verified-turn', expect.any(AbortSignal))
      expect(f.judged()).toBeNull()
      expect(inputs).toHaveLength(0)

      f.readLatestTurn.mockClear()
      await w.scan()
      await w.waitingSettled()
      if (change === 'new turn') {
        // The rollout knows about this turn before the app-server or the stored activity does.
        expect(f.readLatestTurn).not.toHaveBeenCalled()
        expect(f.judged()).toBeNull()
        expect(inputs).toHaveLength(0)
      } else {
        expect(f.readLatestTurn).toHaveBeenCalledTimes(1)
        expect(f.judged()).toBe(f.at)
        expect(inputs).toHaveLength(1)
      }
      expect(f.readHistory).not.toHaveBeenCalled()
    } finally {
      w.dispose()
    }
  })

  it.each(['off', 'provider', 'stop'] as const)('drops a Codex check when %s changes during the read', async (change) => {
    const f = waitingCodex()
    const { hk, inputs } = waitingHousekeeper(() => true)
    const replacement = waitingHousekeeper(() => true)
    let current: Housekeeper | null = hk
    const replies = new ContextualReplies(() => current)
    const w = f.start(() => current, replies)
    f.readLatestTurn.mockImplementationOnce(async (_ref, _turn, signal) => {
      if (change === 'stop') {
        w.stop()
        expect(signal.aborted).toBe(true)
      } else current = change === 'off' ? null : replacement.hk
      return f.history
    })
    try {
      await w.scan()
      await w.waitingSettled()
      expect(f.judged()).toBeNull()
      expect(inputs).toHaveLength(0)
      expect(replacement.inputs).toHaveLength(0)
    } finally {
      w.dispose()
    }
  })

  it('classifies a steered Codex turn from the authored request and discards a reply when the record changes during assessment', async () => {
    const f = waitingCodex()
    const suggested = 'Please review the expanded version.'
    let finish!: (answer: unknown) => void
    const pending = new Promise((resolve) => { finish = resolve })
    const { hk, inputs } = fakeHousekeeper(() => pending, 'waiting')
    const replies = new ContextualReplies(() => hk)
    const w = f.start(() => hk, replies)
    try {
      await w.scan()
      await vi.waitFor(() => expect(inputs).toHaveLength(1))
      expect(inputs[0]).toContain('<user_request>\nUse the expanded format for the second option\n</user_request>')
      expect(inputs[0]).not.toContain('Placeholder ask')
      expect(f.readHistory).not.toHaveBeenCalled()
      // The separate accounting scans may list children. The waiting read itself adds no such calls.
      expect(f.pages.mock.calls.filter(([, p]) => (p as ThreadListParams).ancestorThreadId)).toHaveLength(4)
      appendFileSync(f.path, f.boundary('next', 'task_started'))
      finish({ waiting: false, reply: suggested })
      await w.waitingSettled()
      expect(f.judged()).toBeNull()
      expect(replies.read({ type: 'outside', id: f.id }, {
        items: [{ kind: 'assistant', id: 'answer', text: QUESTION, at: iso(f.at) }],
      }, () => true)).toBeUndefined()
    } finally {
      w.dispose()
      finish({ waiting: false })
    }
  })

  it('leaves a provider-spawned session to its parent without classifying its answer', async () => {
    const s = claude({ lastActivityAt: NOW - 30_000, parentRef: 'parent' })
    const records = new Map([[s.nativeRef, record('completed', NOW - 30_000)]])
    const { hk, inputs } = waitingHousekeeper(() => true)
    const { scan, needsYou } = setup([s], records, { housekeeper: () => hk })
    await scan()
    expect(inputs).toEqual([])
    expect(needsYou(s)).toBe(false)
  })

  it.each([false, true])('announces a newly listed parent on an unchanged answer (filed %s)', async (filed) => {
    const s = claude({ lastActivityAt: NOW - 30_000 })
    const records = new Map([[s.nativeRef, record('completed', s.lastActivityAt)]])
    const { hk } = waitingHousekeeper(() => true)
    let runs = 0
    const { scan, needsYou, changes, idOf } = setup([s], records, { housekeeper: () => hk, onRunChange: () => runs++ })
    await scan()
    expect(needsYou(s)).toBe(true)
    const id = idOf(s)
    if (filed) {
      const child = createRun(db, {
        instruction: s.firstMessage, provider: s.provider, nativeRef: s.nativeRef, origin: 'external', status: 'idle',
        folder: FOLDER, model: 'placeholder-model', effort: null, permissionProfile: 'auto',
      })
      expect(markFiled(db, id, child.id)).toBe(true)
      expect(getRun(db, child.id)?.waitsOnYou).toBe(true)
    }
    const before = filed ? runs : changes.length
    s.parentRef = 'parent'
    await scan()
    expect(getExternalSession(db, id)).toMatchObject({ parentRef: 'parent', waitsOnYou: false })
    expect(filed ? runs : changes.length).toBeGreaterThan(before)
  })

  it('skips a queued check when the provider identifies a child before dispatch', async () => {
    const s = claude({ lastActivityAt: NOW - 30_000 })
    const records = new Map([[s.nativeRef, record('completed', NOW - 30_000)]])
    const { hk, inputs } = waitingHousekeeper(() => true)
    const { free, limit } = heldSlot()
    const { w, needsYou } = setup([s], records, { housekeeper: () => hk, limit })
    await w.scan()
    upsertExternalSession(db, { ...s, parentRef: 'parent' })
    free()
    await w.waitingSettled()
    expect(inputs).toEqual([])
    expect(needsYou(s)).toBe(false)
  })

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

  it('a session filed while it is judged broadcasts its run, not the outside list', async () => {
    const s = claude({ lastActivityAt: NOW - 30_000 })
    const records = new Map([[s.nativeRef, record('completed', NOW - 30_000)]])
    let release: (waits: boolean) => void = () => {}
    const { hk, inputs } = waitingHousekeeper(() => new Promise<boolean>((resolve) => (release = resolve)))
    let runChanges = 0
    const { w, changes, idOf } = setup([s], records, { housekeeper: () => hk, onRunChange: () => void runChanges++ })
    await w.scan()
    await vi.waitFor(() => expect(inputs).toHaveLength(1))
    const runId = run(FOLDER, NOW)
    markFiled(db, idOf(s), runId)
    const before = changes.length
    const runsBefore = runChanges

    release(true)
    await w.waitingSettled()
    expect(getRun(db, runId)!.waitsOnYou).toBe(true)
    expect(runChanges).toBeGreaterThan(runsBefore)
    expect(changes.length).toBe(before)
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
