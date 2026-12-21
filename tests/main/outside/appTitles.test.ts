// @vitest-environment node
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, watch, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { outsideRows } from '../../../src/main/outside/file'
import { codexIndexPath } from '../../../src/main/outside/codexIndex'
import { claudeSource } from '../../../src/main/outside/sources/claude'
import { codexSource } from '../../../src/main/outside/sources/codex'
import type { OutsideSession, SessionSource } from '../../../src/main/outside/sources/types'
import { appTitlesKey, cursorKey, SessionWatcher, type WatcherDeps } from '../../../src/main/outside/watcher'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { getExternalSession, upsertExternalSession } from '../../../src/main/store/external'
import { createRun, setNativeRef } from '../../../src/main/store/runs'
import { renameInOrbit, setSync, tellTitleChanges, titleOf } from '../../../src/main/store/sessionTitles'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import type { ChangeEvent, Provider } from '../../../src/shared/types'

vi.mock('node:fs', async (actual) => {
  const fs = await actual<typeof import('node:fs')>()
  return { ...fs, watch: vi.fn(fs.watch) }
})

const NOW = Date.parse('2026-12-01T12:00:00Z')
const FOLDER = '/Users/placeholder/fixture/rename'
const CLAUDE_REF = '7a1c0000-0000-4000-8000-000000000001'
const CODEX_REF = '019a0000-0000-7000-8000-0000000000c1'

let root: string
let db: DatabaseSync
let env: NodeJS.ProcessEnv
let projects: string
let desktop: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-app-titles-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  projects = join(root, 'claude-projects')
  desktop = join(root, 'claude-desktop')
  env = { CLAUDE_PROJECTS_DIR: projects, CLAUDE_DESKTOP_SESSIONS_DIR: desktop, CODEX_HOME: join(root, 'codex-home') }
  mkdirSync(join(projects, '-tmp-orbit-fixture-rename'), { recursive: true })
  mkdirSync(join(desktop, 'acct', 'org'), { recursive: true })
  mkdirSync(join(root, 'codex-home'), { recursive: true })
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** A Claude transcript the listing finds (a first prompt with its folder), last written at `at`. */
function transcript(ref: string, at: number): string {
  const path = join(projects, '-tmp-orbit-fixture-rename', `${ref}.jsonl`)
  const first = { type: 'user', cwd: FOLDER, isSidechain: false, timestamp: '2026-12-01T11:00:00.000Z', message: { role: 'user', content: 'Placeholder ask' } }
  writeFileSync(path, `${JSON.stringify(first)}\n`)
  utimesSync(path, new Date(at), new Date(at))
  return path
}

/** Claude desktop's metadata file for a session, as the app saves it, stamped `at`. */
function desktopFile(desktopId: string, cliSessionId: string, title: string, at: number): void {
  const path = join(desktop, 'acct', 'org', `${desktopId}.json`)
  writeFileSync(path, JSON.stringify({ sessionId: desktopId, cliSessionId, title, titleSource: 'user', cwd: FOLDER }))
  utimesSync(path, new Date(at), new Date(at))
}

/** One line Codex appends to session_index.jsonl when a thread is named. */
const naming = (id: string, name: string): string => `${JSON.stringify({ id, thread_name: name, updated_at: '2026-12-01T12:00:00.000000Z' })}\n`

/** The real sources over the temp folders; Codex's app-server lists no thread. `listed` records each Claude listing. */
function sources(listed: string[][] = []): SessionSource[] {
  const claude = claudeSource({ env, readHistory: async () => null, live: async () => null, log: () => {} })
  const codex = codexSource({ codex: { call: async <T,>() => ({ data: [], nextCursor: null }) as T }, readHistory: async () => null, env })
  return [{ ...claude, list: async (since, ctx) => {
    const sessions = await claude.list(since, ctx)
    listed.push(sessions.map((s) => s.nativeRef))
    return sessions
  } }, codex]
}

function watcher(over: Partial<WatcherDeps> = {}) {
  const changes: number[] = []
  const titled: [Provider, string, string][] = []
  const logs: string[] = []
  const listed: string[][] = []
  const w = new SessionWatcher(db, {
    sources: sources(listed),
    housekeeper: () => null,
    onChange: () => changes.push(1),
    onTitleChange: (changes) => {
      for (const c of changes) titled.push([c.provider, c.nativeRef, c.result])
    },
    now: () => NOW,
    log: (m) => logs.push(m),
    ...over,
  })
  return { w, changes, titled, logs, listed }
}

const codexSession = (nativeRef: string): OutsideSession => ({
  provider: 'codex',
  nativeRef,
  folder: FOLDER,
  title: null,
  firstMessage: 'Placeholder codex ask',
  lastActivityAt: NOW - 60_000,
  startedIn: 'codex_app',
  excluded: null,
})

function run(provider: Provider, nativeRef: string): string {
  const r = createRun(db, {
    instruction: 'Placeholder instruction',
    provider,
    model: 'placeholder-model',
    effort: null,
    permissionProfile: 'auto',
    folder: FOLDER,
  })
  setNativeRef(db, r.id, nativeRef)
  return r.id
}

const shownTitle = (nativeRef: string) => outsideRows(db, root, sources()).find((r) => r.cardKey.endsWith(nativeRef))?.title

describe('app titles reach Orbit (Claude desktop)', () => {
  it('a desktop rename with no transcript write reaches the title Orbit shows within one scan', async () => {
    const transcriptPath = transcript(CLAUDE_REF, NOW - 60_000)
    desktopFile('local_rename', CLAUDE_REF, 'First title', NOW - 60_000)
    const { w, changes, titled, listed } = watcher()

    await w.scan()
    expect(listed).toEqual([[CLAUDE_REF]])
    expect(titleOf(db, 'claude', CLAUDE_REF)).toMatchObject({ title: 'First title', appTitle: 'First title', sync: null })
    expect(shownTitle(CLAUDE_REF)).toBe('First title')
    expect(titled).toEqual([['claude', CLAUDE_REF, 'changed']])

    // The listing has moved past the transcript, which is never written again: only the desktop file changes.
    setSetting(db, cursorKey('claude', sources()[0]!.listingVersion), String(NOW - 59_000))
    const transcriptMtime = statSync(transcriptPath).mtimeMs
    desktopFile('local_rename', CLAUDE_REF, 'Renamed in Claude', NOW - 30_000)
    changes.length = 0
    titled.length = 0

    await w.scan()
    expect(listed[1]).toEqual([]) // the transcript was not listed again
    expect(statSync(transcriptPath).mtimeMs).toBe(transcriptMtime)
    expect(titleOf(db, 'claude', CLAUDE_REF)).toMatchObject({ title: 'Renamed in Claude', appTitle: 'Renamed in Claude' })
    expect(shownTitle(CLAUDE_REF)).toBe('Renamed in Claude')
    // The listing's own title is untouched: the name came from the desktop file alone.
    expect(getExternalSession(db, outsideRows(db, root, [])[0]!.id)?.title).toBe('First title')
    expect(titled).toEqual([['claude', CLAUDE_REF, 'changed']])
    expect(changes).toEqual([1])
  })

  it('a scan whose app titles did not change broadcasts nothing', async () => {
    transcript(CLAUDE_REF, NOW - 60_000)
    desktopFile('local_rename', CLAUDE_REF, 'First title', NOW - 60_000)
    const { w, changes, titled } = watcher()
    await w.scan()
    setSetting(db, cursorKey('claude', sources()[0]!.listingVersion), String(NOW - 59_000))
    // App states are stored before the listing, so the second scan gives the new row its desktop id (its own
    // broadcast); the third has nothing new.
    await w.scan()
    expect(titled).toEqual([['claude', CLAUDE_REF, 'changed']])
    changes.length = 0
    await w.scan()
    expect(titled).toHaveLength(1)
    expect(changes).toEqual([])
  })

  it('a filed session (a run has the ref) is named from its desktop file too', async () => {
    run('claude', CLAUDE_REF)
    desktopFile('local_filed', CLAUDE_REF, 'Filed session title', NOW - 60_000)
    const { w, titled } = watcher()
    await w.scan()
    expect(titleOf(db, 'claude', CLAUDE_REF)?.title).toBe('Filed session title')
    expect(titled).toEqual([['claude', CLAUDE_REF, 'changed']])
  })

  it('a desktop session Orbit does not list gets no name', async () => {
    desktopFile('local_unlisted', CLAUDE_REF, 'Never listed', NOW - 60_000)
    const { w, changes, titled } = watcher()
    await w.scan()
    expect(titleOf(db, 'claude', CLAUDE_REF)).toBeNull()
    expect(titled).toEqual([])
    expect(changes).toEqual([])
  })

  it('the desktop showing the name Orbit pushed lands it: sync clears, and the views re-read', async () => {
    run('claude', CLAUDE_REF)
    desktopFile('local_push', CLAUDE_REF, 'Old title', NOW - 60_000)
    const { w, changes, titled } = watcher()
    await w.scan()
    renameInOrbit(db, 'claude', CLAUDE_REF, 'From Orbit')
    setSync(db, 'claude', CLAUDE_REF, 'sending')
    changes.length = 0
    titled.length = 0

    desktopFile('local_push', CLAUDE_REF, 'From Orbit', NOW - 30_000)
    await w.scan()
    expect(titleOf(db, 'claude', CLAUDE_REF)).toMatchObject({ title: 'From Orbit', appTitle: 'From Orbit', sync: null })
    expect(titled).toEqual([['claude', CLAUDE_REF, 'landed']])
    expect(changes).toEqual([1])
  })
})

describe('app titles reach Orbit (Codex session index)', () => {
  const index = () => codexIndexPath(env)

  it('reads the whole index first, the last name per thread winning, then resumes from the stored offset', async () => {
    upsertExternalSession(db, codexSession(CODEX_REF))
    writeFileSync(index(), naming(CODEX_REF, 'Codex first') + naming(CODEX_REF, 'Codex second'))
    const { w, changes, titled } = watcher()

    await w.scan(new Set(['codex']))
    expect(titleOf(db, 'codex', CODEX_REF)).toMatchObject({ title: 'Codex second', appTitle: 'Codex second' })
    expect(shownTitle(CODEX_REF)).toBe('Codex second')
    expect(getSetting(db, appTitlesKey('codex'))).toBe(String(statSync(index()).size))
    expect(titled).toEqual([['codex', CODEX_REF, 'changed']])
    expect(changes).toEqual([1])

    appendFileSync(index(), naming(CODEX_REF, 'Renamed in Codex'))
    changes.length = 0
    titled.length = 0
    await w.scan(new Set(['codex']))
    expect(titleOf(db, 'codex', CODEX_REF)?.title).toBe('Renamed in Codex')
    expect(getSetting(db, appTitlesKey('codex'))).toBe(String(statSync(index()).size))
    expect(titled).toEqual([['codex', CODEX_REF, 'changed']])
    expect(changes).toEqual([1])
  })

  it('resumes from the stored offset: lines before it are not read again', async () => {
    upsertExternalSession(db, codexSession(CODEX_REF))
    const before = naming(CODEX_REF, 'Read in an earlier launch')
    writeFileSync(index(), before + naming(CODEX_REF, 'Appended since'))
    setSetting(db, appTitlesKey('codex'), String(Buffer.byteLength(before)))
    const { w } = watcher()
    await w.scan(new Set(['codex']))
    expect(titleOf(db, 'codex', CODEX_REF)?.title).toBe('Appended since')
  })

  it('an index shorter than the stored offset is read again from 0', async () => {
    upsertExternalSession(db, codexSession(CODEX_REF))
    writeFileSync(index(), naming(CODEX_REF, 'After a rewrite'))
    setSetting(db, appTitlesKey('codex'), '1000000')
    const { w } = watcher()
    await w.scan(new Set(['codex']))
    expect(titleOf(db, 'codex', CODEX_REF)?.title).toBe('After a rewrite')
    expect(getSetting(db, appTitlesKey('codex'))).toBe(String(statSync(index()).size))
  })

  it('names only threads Orbit lists (a new row or a run), and still moves past the rest', async () => {
    const runRef = '019a0000-0000-7000-8000-0000000000c2'
    const unlisted = '019a0000-0000-7000-8000-0000000000c3'
    upsertExternalSession(db, codexSession(CODEX_REF))
    run('codex', runRef)
    writeFileSync(index(), naming(CODEX_REF, 'Listed row') + naming(runRef, 'Orbit run') + naming(unlisted, 'Not in Orbit'))
    const { w, titled } = watcher()
    await w.scan(new Set(['codex']))
    expect(titleOf(db, 'codex', CODEX_REF)?.title).toBe('Listed row')
    expect(titleOf(db, 'codex', runRef)?.title).toBe('Orbit run')
    expect(titleOf(db, 'codex', unlisted)).toBeNull()
    expect(titled.map(([, ref]) => ref).sort()).toEqual([CODEX_REF, runRef].sort())
    expect(getSetting(db, appTitlesKey('codex'))).toBe(String(statSync(index()).size))
  })

  it('many sessions named in one scan are told once, together, and each view hears of them once', async () => {
    const second = '019a0000-0000-7000-8000-0000000000c4'
    upsertExternalSession(db, codexSession(CODEX_REF))
    upsertExternalSession(db, codexSession(second))
    writeFileSync(index(), naming(CODEX_REF, 'First named') + naming(second, 'Second named'))
    const calls: string[][] = []
    const events: ChangeEvent[] = []
    const { w } = watcher({
      onTitleChange: (changes) => {
        calls.push(changes.map((c) => c.nativeRef).sort())
        tellTitleChanges(db, changes, (e) => events.push(e))
      },
    })
    await w.scan(new Set(['codex']))
    expect(calls).toEqual([[CODEX_REF, second].sort()])
    const ids = outsideRows(db, root, []).map((r) => r.id)
    expect(ids).toHaveLength(2)
    // Each session's own thread, then their list once for both.
    expect(events).toHaveLength(3)
    expect(events).toEqual(expect.arrayContaining([...ids.map((id) => ({ kind: 'thread', key: `outside:${id}` })), { kind: 'outside', listOnly: true, outsideIds: expect.arrayContaining(ids) }]))
  })

  it('a missing index names nothing and logs nothing', async () => {
    upsertExternalSession(db, codexSession(CODEX_REF))
    const { w, logs, titled } = watcher()
    await w.scan(new Set(['codex']))
    expect(titleOf(db, 'codex', CODEX_REF)).toBeNull()
    expect(titled).toEqual([])
    expect(logs).toEqual([])
  })

  it('a failed read is logged once and read again from the same offset', async () => {
    upsertExternalSession(db, codexSession(CODEX_REF))
    setSetting(db, appTitlesKey('codex'), '42')
    let fail = true
    const froms: number[] = []
    const [claude, codex] = sources()
    const flaky: SessionSource = {
      ...codex!,
      appTitles: {
        file: index,
        read: async (from) => {
          froms.push(from)
          if (fail) throw new Error('EACCES: permission denied')
          return { titles: new Map([[CODEX_REF, 'Read once readable']]), next: 99, malformed: 0 }
        },
      },
    }
    const { w, logs } = watcher({ sources: [claude!, flaky] })
    await w.scan(new Set(['codex']))
    await w.scan(new Set(['codex']))
    expect(logs.filter((m) => m.includes('app titles failed'))).toHaveLength(1)
    expect(getSetting(db, appTitlesKey('codex'))).toBe('42')
    fail = false
    await w.scan(new Set(['codex']))
    expect(froms).toEqual([42, 42, 42])
    expect(titleOf(db, 'codex', CODEX_REF)?.title).toBe('Read once readable')
    expect(getSetting(db, appTitlesKey('codex'))).toBe('99')
  })

  it('a write to the index scans Codex: it is watched as a file, not as a folder', async () => {
    const folders: string[] = []
    const files: string[] = []
    const fileListeners = new Map<string, () => void>()
    const timers: (() => void)[] = []
    let codexLists = 0
    const [claude, codex] = sources()
    const counted: SessionSource = { ...codex!, list: async (since, ctx) => (codexLists++, codex!.list(since, ctx)) }
    const { w } = watcher({
      sources: [claude!, counted],
      watch: (dir) => (folders.push(dir), { close: () => {} }),
      watchFile: (file, onChange) => (files.push(file), fileListeners.set(file, onChange), { close: () => {} }),
      setTimeout: (fn) => (timers.push(fn), 0 as unknown as NodeJS.Timeout),
      clearTimeout: () => {},
    })
    w.watchFolders()
    expect(files).toEqual([index()])
    expect(folders).not.toContain(join(root, 'codex-home'))
    expect(codexLists).toBe(0)
    fileListeners.get(index())!()
    timers.shift()!() // the debounce ends
    await vi.waitFor(() => expect(codexLists).toBe(1))
  })

  it('by default the index is watched through its folder, for its own name only', async () => {
    const [claude, codex] = sources()
    const list = vi.fn(codex!.list)
    const counted: SessionSource = {
      ...codex!,
      list,
      // The watch only needs the index path. Other tests exercise the reader against the disk.
      appTitles: { ...codex!.appTitles!, read: async () => ({ titles: new Map(), next: 0, malformed: 0 }) },
    }
    const timers: (() => void)[] = []
    const { w } = watcher({
      sources: [claude!, counted],
      watch: () => ({ close: () => {} }),
      setTimeout: (fn) => (timers.push(fn), 0 as unknown as NodeJS.Timeout),
      clearTimeout: () => {},
    })
    const scan = vi.spyOn(w, 'scan')
    vi.mocked(watch).mockClear()
    w.watchFolders()
    try {
      // Drive the real folder watcher's events directly. A quiet interval cannot tell us whether
      // macOS filtered a sibling write or simply hasn't delivered either notification yet.
      expect(watch).toHaveBeenCalledWith(dirname(index()), { persistent: false }, expect.any(Function))
      const folder = vi.mocked(watch).mock.results[0]!.value
      folder.emit('change', 'change', 'logs_2.sqlite')
      expect(timers).toHaveLength(0)
      expect(scan).not.toHaveBeenCalled()
      folder.emit('change', 'rename', basename(index()))
      expect(timers).toHaveLength(1)
      timers.shift()!()
      expect(scan.mock.calls).toEqual([[new Set(['codex'])]])
      await scan.mock.results[0]!.value
      expect(list).toHaveBeenCalledTimes(1)
    } finally {
      w.stop()
    }
  })
})
