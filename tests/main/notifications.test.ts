import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearSessionNotices,
  FIRST_SEEN_VERSION_KEY,
  LAST_READ_UPDATE_KEY,
  LAST_READ_VERSION_KEY,
  MAX_NOTIFICATIONS,
  Notifications,
  readReleaseNotes,
  releaseNotesFile,
  releaseNotesLoader,
} from '../../src/main/notifications'
import { openDb } from '../../src/main/store/db'
import { getSetting } from '../../src/main/store/settings'
import { type OrbitNotification, type Release, type ReleaseNotification, type ReleaseNotes, shownThrough } from '../../src/shared/notifications'

let dir: string
let db: DatabaseSync

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-notifications-'))
  db = openDb(join(dir, 'orbit.db'))
})

afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const release = (version: string, notes: string[] = [`Notes for ${version}`]): Release => ({ version, date: '2026-12-10', notes })
/** Releases 0.1.100 to 0.1.<last>, newest first, as the bundled history lists them. */
const releasesUpTo = (last: number): Release[] => Array.from({ length: last - 99 }, (_, i) => release(`0.1.${last - i}`))
const history = (...releases: Release[]): ReleaseNotes => ({ releases, error: null })
const NONE: ReleaseNotes = { releases: null, error: null }

/**
 * Orbit at `version` launching over this test's database, as each launch opens it (a new store over the same file),
 * carrying `notes`.
 */
function launch(version: string, notes: ReleaseNotes, onChange?: () => void, now?: number): Notifications {
  db.close()
  db = openDb(join(dir, 'orbit.db'))
  const store = new Notifications(db, version, () => notes, { onChange })
  store.noteLaunch(now)
  return store
}

/** Each notification listed: a release by its version, a session's or an update's by its title. */
const named = (n: OrbitNotification) => (n.kind === 'release' ? n.version : n.title)
const versions = (store: Notifications) => store.list().map(named)
const releasesIn = (store: Notifications) => store.list().filter((n): n is ReleaseNotification => n.kind === 'release')
const unread = (store: Notifications) => store.list().filter((n) => !n.read).map(named)

describe('Notifications', () => {
  it('a fresh install shows nothing, whatever the history holds, and records its version as the first seen', () => {
    const store = launch('0.1.110', history(...releasesUpTo(110)))
    expect(store.list()).toEqual([])
    expect(getSetting(db, FIRST_SEEN_VERSION_KEY)).toBe('0.1.110')
  })

  it('after an update, the releases since the first seen show unread, newest first, each titled and with its notes', () => {
    launch('0.1.109', history(...releasesUpTo(109)))
    const store = launch('0.1.110', history(...releasesUpTo(110)))
    expect(store.list()).toEqual([
      { id: 'release:0.1.110', kind: 'release', title: "What's new in Orbit 0.1.110", version: '0.1.110', notes: ['Notes for 0.1.110'], date: '2026-12-10', read: false },
    ])
  })

  it('updating across several releases shows every one skipped, and none past the running version', () => {
    launch('0.1.107', history(...releasesUpTo(107)))
    // A history running past the running version never ships, but the range holds.
    const store = launch('0.1.110', history(...releasesUpTo(111)))
    expect(versions(store)).toEqual(['0.1.110', '0.1.109', '0.1.108'])
    expect(unread(store)).toEqual(['0.1.110', '0.1.109', '0.1.108'])
  })

  it('compares versions by number, not text: 0.1.9 to 0.1.10 is one release', () => {
    launch('0.1.9', history(release('0.1.9'), release('0.1.8')))
    const store = launch('0.1.10', history(release('0.1.10'), release('0.1.9'), release('0.1.8')))
    expect(versions(store)).toEqual(['0.1.10'])
  })

  it('marking read persists across launches, tells once, and a later update shows only the new release unread', () => {
    launch('0.1.108', history(...releasesUpTo(108)))
    const changed = vi.fn()
    const store = launch('0.1.110', history(...releasesUpTo(110)), changed)
    store.markAllRead()
    expect(changed).toHaveBeenCalledTimes(1)
    expect(getSetting(db, LAST_READ_VERSION_KEY)).toBe('0.1.110')
    store.markAllRead()
    expect(changed).toHaveBeenCalledTimes(1)
    const again = launch('0.1.110', history(...releasesUpTo(110)))
    expect(unread(again)).toEqual([])
    expect(versions(again)).toEqual(['0.1.110', '0.1.109'])
    const later = launch('0.1.111', history(...releasesUpTo(111)))
    expect(releasesIn(later).map((n) => [n.version, n.read])).toEqual([
      ['0.1.111', false],
      ['0.1.110', true],
      ['0.1.109', true],
    ])
  })

  it('a failed write of the last read throws, tells nothing, and leaves them unread', () => {
    launch('0.1.108', history(...releasesUpTo(108)))
    const changed = vi.fn()
    const store = launch('0.1.110', history(...releasesUpTo(110)), changed)
    // A real SQLite failure on that one write, as a full or failing disk gives.
    db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON settings WHEN NEW.key = '${LAST_READ_VERSION_KEY}' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`)
    expect(() => store.markAllRead()).toThrow('disk I/O error')
    expect(changed).not.toHaveBeenCalled()
    expect(unread(store)).toEqual(['0.1.110', '0.1.109'])
  })

  it('a note rewritten in a newer bundle shows its new text', () => {
    launch('0.1.108', history(...releasesUpTo(108)))
    expect(releasesIn(launch('0.1.109', history(...releasesUpTo(109))))[0]!.notes).toEqual(['Notes for 0.1.109'])
    const store = launch('0.1.110', history(release('0.1.110'), release('0.1.109', ['Rewritten']), ...releasesUpTo(108)))
    expect(releasesIn(store).find((n) => n.version === '0.1.109')!.notes).toEqual(['Rewritten'])
  })

  it('a dev build (older, carrying no history) neither shows nor moves anything back', () => {
    launch('0.1.108', history(...releasesUpTo(108)))
    const released = launch('0.1.110', history(...releasesUpTo(110)))
    released.markAllRead()
    const dev = launch('0.1.0', NONE)
    expect(dev.list()).toEqual([])
    dev.markAllRead()
    expect(getSetting(db, FIRST_SEEN_VERSION_KEY)).toBe('0.1.108')
    expect(getSetting(db, LAST_READ_VERSION_KEY)).toBe('0.1.110')
    expect(unread(launch('0.1.111', history(...releasesUpTo(111))))).toEqual(['0.1.111'])
  })

  it('a dev build on a fresh data root records no first version, so the first released build is the first seen', () => {
    launch('0.1.0', NONE)
    expect(getSetting(db, FIRST_SEEN_VERSION_KEY)).toBeNull()
    expect(launch('0.1.110', history(...releasesUpTo(110))).list()).toEqual([])
    expect(getSetting(db, FIRST_SEEN_VERSION_KEY)).toBe('0.1.110')
  })

  it("a build whose history lacks its own release (a dev build over a stale out/) records no first version", () => {
    launch('0.1.112', history(...releasesUpTo(110)))
    expect(getSetting(db, FIRST_SEEN_VERSION_KEY)).toBeNull()
    expect(launch('0.1.112', history(...releasesUpTo(112))).list()).toEqual([])
    expect(getSetting(db, FIRST_SEEN_VERSION_KEY)).toBe('0.1.112')
  })

  it('a dry run build (0.0.0-dryrun, carrying a history) records no first version, so a later release is the first seen', () => {
    launch('0.0.0-dryrun', history(release('0.0.0-dryrun'), ...releasesUpTo(110)))
    expect(getSetting(db, FIRST_SEEN_VERSION_KEY)).toBeNull()
    expect(launch('0.1.110', history(...releasesUpTo(110))).list()).toEqual([])
    expect(getSetting(db, FIRST_SEEN_VERSION_KEY)).toBe('0.1.110')
  })

  it.each([
    ['missing', NONE],
    ['unreadable', { releases: null, error: 'The release notes at x do not read: no releases list' }],
  ] as const)('a %s history shows nothing, and a later copy that carries one shows what came since the first seen', (_, notes) => {
    launch('0.1.108', history(...releasesUpTo(108)))
    expect(launch('0.1.110', notes).list()).toEqual([])
    expect(versions(launch('0.1.110', history(...releasesUpTo(110))))).toEqual(['0.1.110', '0.1.109'])
  })

  it(`lists at most ${MAX_NOTIFICATIONS}, the newest`, () => {
    launch('0.1.99', history(release('0.1.99')))
    expect(getSetting(db, FIRST_SEEN_VERSION_KEY)).toBe('0.1.99')
    const store = launch('0.1.160', history(...releasesUpTo(160)))
    const listed = versions(store)
    expect(listed).toHaveLength(MAX_NOTIFICATIONS)
    expect(listed[0]).toBe('0.1.160')
    expect(listed.at(-1)).toBe('0.1.111')
  })
})

describe('Notifications from sessions', () => {
  const notice = (title: string, body = '') => ({ title, body, session: 'Fix the flaky suite', link: 'orbit://session/claude/abc' })
  const at = (iso: string) => Date.parse(iso)

  it('keeps one as sent, unread, says so, and lists it with what the bell shows', () => {
    const onChange = vi.fn()
    const store = launch('0.1.0', NONE, onChange)
    store.addSessionNotice(notice('Build finished', 'All 412 tests pass.'), at('2026-12-10T15:04:05.000Z'))
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(store.list()).toEqual([
      {
        id: 'session:1',
        kind: 'session',
        title: 'Build finished',
        body: 'All 412 tests pass.',
        session: 'Fix the flaky suite',
        link: 'orbit://session/claude/abc',
        at: '2026-12-10T15:04:05.000Z',
        read: false,
        needsYou: false,
      },
    ])
  })

  it("keeps whether it is Orbit's Needs you notice, which a session's own (unmarked) never is", () => {
    const store = launch('0.1.0', NONE)
    store.addSessionNotice({ ...notice('Needs you', 'Approval'), needsYou: true }, at('2026-12-10T15:00:00Z'))
    store.addSessionNotice(notice('Needs you', 'A session said this'), at('2026-12-10T15:01:00Z'))
    expect(store.list().map((n) => (n.kind === 'session' ? [n.body, n.needsYou] : null))).toEqual([
      ['A session said this', false],
      ['Approval', true],
    ])
  })

  it("lists one Needs you notice per session, its newest, unread again, leaving other sessions' and its sent ones", () => {
    const store = launch('0.1.0', NONE)
    const needsYou = (body: string, link = 'orbit://session/claude/abc') => ({ ...notice('Needs you', body), link, needsYou: true })
    store.addSessionNotice(needsYou('Approval'), at('2026-12-10T15:00:00Z'))
    store.addSessionNotice(notice('Halfway', 'Tests written.'), at('2026-12-10T15:01:00Z'))
    store.addSessionNotice(needsYou('Approval', 'orbit://session/codex/other'), at('2026-12-10T15:02:00Z'))
    store.markAllRead()
    store.addSessionNotice(needsYou('Asked in text'), at('2026-12-10T15:03:00Z'))
    expect(store.list().map((n) => (n.kind === 'session' ? [n.body, n.link, n.read] : null))).toEqual([
      ['Asked in text', 'orbit://session/claude/abc', false],
      ['Approval', 'orbit://session/codex/other', true],
      ['Tests written.', 'orbit://session/claude/abc', true],
    ])
    expect(db.prepare('SELECT COUNT(*) AS n FROM session_notices WHERE needs_you = 1').get()).toEqual({ n: 2 })
  })

  it("a session's Needs you copies kept before they replaced each other go at the next launch, its newest and sent ones staying", () => {
    const insert = db.prepare('INSERT INTO session_notices (title, body, session, link, created_at, needs_you) VALUES (?, ?, ?, ?, ?, ?)')
    insert.run('Needs you', 'Approval', 'Fix the flaky suite', 'orbit://session/claude/abc', at('2026-12-10T15:00:00Z'), 1)
    insert.run('Halfway', 'Tests written.', 'Fix the flaky suite', 'orbit://session/claude/abc', at('2026-12-10T15:00:30Z'), 0)
    insert.run('Needs you', 'Asked in text', 'Fix the flaky suite', 'orbit://session/claude/abc', at('2026-12-10T15:01:00Z'), 1)
    insert.run('Needs you', 'Approval', 'Other', 'orbit://session/codex/other', at('2026-12-10T15:02:00Z'), 1)
    const store = launch('0.1.0', NONE)
    expect(store.list().map((n) => (n.kind === 'session' ? [n.id, n.body] : null))).toEqual([
      ['session:4', 'Approval'],
      ['session:3', 'Asked in text'],
      ['session:2', 'Tests written.'],
    ])
    expect(db.prepare('SELECT COUNT(*) AS n FROM session_notices').get()).toEqual({ n: 3 })
  })

  it('mixes same-day releases, Needs you and session messages by time, falling back to the day for an invalid time', () => {
    launch('0.1.107', history(...releasesUpTo(107)))
    const store = launch('0.1.110', history(
      { ...release('0.1.110'), at: '2026-12-10T11:00:00.000Z' },
      { ...release('0.1.109'), at: '2026-12-10T10:00:00Z' },
      { ...release('0.1.108'), at: 'invalid' },
    ), undefined, at('2026-12-10T15:00:00Z'))
    store.addSessionNotice(notice('Morning'), at('2026-12-10T08:00:00Z'))
    store.addSessionNotice({ ...notice('Needs you'), needsYou: true }, at('2026-12-10T12:00:00Z'))
    store.addSessionNotice(notice('Evening'), at('2026-12-10T19:00:00Z'))
    expect(versions(store)).toEqual(['Evening', '0.1.110', 'Needs you', '0.1.109', 'Morning', '0.1.108'])
  })

  it('a restart keeps the installed release at its first launch, even after later messages', () => {
    launch('0.1.109', history(...releasesUpTo(109)))
    const notes = history({ ...release('0.1.110'), at: '2026-12-10T11:00:00Z' })
    const store = launch('0.1.110', notes, undefined, at('2026-12-10T12:00:00Z'))
    store.addSessionNotice(notice('After launch'), at('2026-12-10T13:00:00Z'))
    expect(versions(launch('0.1.110', notes, undefined, at('2026-12-10T14:00:00Z')))).toEqual(['After launch', '0.1.110'])
    launch('0.1.111', history({ ...release('0.1.111'), at: '2026-12-10T14:30:00Z' }), undefined, at('2026-12-10T15:00:00Z'))
    expect(versions(launch('0.1.110', notes, undefined, at('2026-12-10T16:00:00Z')))).toEqual(['After launch', '0.1.110'])
  })

  it('clearing one session repeatedly never ages another notice out of a mostly empty bell', () => {
    const store = launch('0.1.0', NONE)
    store.addSessionNotice({ ...notice('Keep'), link: 'orbit://session/claude/other' })
    for (let i = 0; i < MAX_NOTIFICATIONS; i++) {
      const sent = notice('Temporary')
      store.addSessionNotice(sent)
      clearSessionNotices(db, sent.link)
    }
    expect(versions(store)).toEqual(['Keep'])
  })

  it('keeps earlier notices when a later managed turn is filed automatically', async () => {
    const { boardRun } = await import('./outside/builders')
    const { setNativeRef, setManagedResult } = await import('../../src/main/store/runs')
    const store = launch('0.1.0', NONE)
    const run = boardRun(db)
    setNativeRef(db, run.id, 'abc')
    store.addSessionNotice(notice('Review required'), 100)
    setManagedResult(db, run.id, 'done')
    expect(versions(launch('0.1.0', NONE))).toEqual(['Review required'])
  })

  it('cleans up old notices only through a recorded visit or done mark, including outside sessions', async () => {
    const { upsertExternalSession, markSeen } = await import('../../src/main/store/external')
    const { boardRun } = await import('./outside/builders')
    const { setNativeRef, setRunDone } = await import('../../src/main/store/runs')
    const store = launch('0.1.0', NONE)
    const run = boardRun(db)
    setNativeRef(db, run.id, 'abc')
    const outside = upsertExternalSession(db, { provider: 'codex', nativeRef: 'abc', folder: null, title: null, firstMessage: 'Test', lastActivityAt: 1 })
    const other = { ...notice('Visited'), link: 'orbit://session/codex/abc' }
    store.addSessionNotice(notice('Completed'), 100)
    store.addSessionNotice(other, 100)
    setRunDone(db, run.id, true, 200)
    markSeen(db, outside.id, 200)
    store.addSessionNotice(notice('After done'), 200) // same millisecond, order unknown on disk
    // Finishing a run with a hidden window can mark its output seen.
    db.prepare('UPDATE runs SET output_seen_at = 350 WHERE id = ?').run(run.id)
    store.addSessionNotice({ ...other, title: 'After visit' }, 200)
    store.markAllRead()
    expect(versions(launch('0.1.0', NONE))).toEqual(['After visit', 'After done'])
  })

  it('lists them with releases, newest first: a release by the start of its day', () => {
    launch('0.1.108', history(...releasesUpTo(108)))
    const store = launch('0.1.110', history({ ...release('0.1.110'), date: '2026-12-10' }, { ...release('0.1.109'), date: '2026-12-08' }, ...releasesUpTo(108)))
    store.addSessionNotice(notice('Tuesday'), at('2026-12-09T12:00:00Z'))
    store.addSessionNotice(notice('This morning'), at('2026-12-10T09:00:00Z'))
    store.addSessionNotice(notice('Last week'), at('2026-12-01T09:00:00Z'))
    expect(versions(store)).toEqual(['This morning', '0.1.110', 'Tuesday', '0.1.109', 'Last week'])
  })

  it('a dev build, with no history, lists them all the same', () => {
    const store = launch('0.1.0', NONE)
    store.addSessionNotice(notice('Done'))
    expect(versions(store)).toEqual(['Done'])
  })

  it('marking read reads both kinds, tells once, keeps across launches, and a later one is unread', () => {
    launch('0.1.108', history(...releasesUpTo(108)))
    const onChange = vi.fn()
    const store = launch('0.1.109', history(...releasesUpTo(109)), onChange)
    store.addSessionNotice(notice('First'), at('2026-12-11T09:00:00Z'))
    expect(unread(store)).toEqual(['First', '0.1.109'])
    onChange.mockClear()
    store.markAllRead()
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(unread(store)).toEqual([])
    store.markAllRead()
    expect(onChange).toHaveBeenCalledTimes(1)
    const next = launch('0.1.109', history(...releasesUpTo(109)))
    expect(unread(next)).toEqual([])
    next.addSessionNotice(notice('Second'), at('2026-12-11T10:00:00Z'))
    expect(unread(next)).toEqual(['Second'])
  })

  it('marking read with only a session unread reads it, and tells', () => {
    const onChange = vi.fn()
    const store = launch('0.1.0', NONE, onChange)
    store.markAllRead()
    onChange.mockClear()
    store.addSessionNotice(notice('Only one'))
    onChange.mockClear()
    store.markAllRead()
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(unread(store)).toEqual([])
  })

  it('marking read up to the newest the bell listed leaves one sent since unread; with none listed, reads no session', () => {
    const store = launch('0.1.0', NONE)
    store.addSessionNotice(notice('Listed'), at('2026-12-10T09:00:00Z'))
    store.addSessionNotice(notice('Sent since'), at('2026-12-10T09:00:01Z'))
    store.markAllRead({ sessions: null, update: null })
    expect(unread(store)).toEqual(['Sent since', 'Listed'])
    store.markAllRead({ sessions: 1, update: null })
    expect(unread(store)).toEqual(['Sent since'])
  })

  it(`keeps the newest ${MAX_NOTIFICATIONS}, letting the oldest go`, () => {
    const store = launch('0.1.0', NONE)
    for (let i = 1; i <= MAX_NOTIFICATIONS + 3; i++) store.addSessionNotice(notice(`n${i}`), at('2026-12-10T00:00:00Z') + i * 1000)
    const listed = versions(store)
    expect(listed).toHaveLength(MAX_NOTIFICATIONS)
    expect(listed[0]).toBe(`n${MAX_NOTIFICATIONS + 3}`)
    expect(listed.at(-1)).toBe('n4')
    expect(db.prepare('SELECT COUNT(*) AS n FROM session_notices').get()).toEqual({ n: MAX_NOTIFICATIONS })
  })
})

describe('plugin update notices', () => {
  const key = '321:54:sample'
  const name = 'Sample'

  it('keeps a plugin update, preserves its read state across launches, and emits nothing for the same version', () => {
    const onChange = vi.fn()
    const store = launch('0.1.0', NONE, onChange)
    expect(store.pluginUpdate(key, name, '1.2.0')).toBe(true)
    expect(store.list()).toEqual([{
      id: 'plugin-update:1',
      kind: 'plugin-update',
      title: 'Sample 1.2.0 is available',
      version: '1.2.0',
      section: 'plugins',
      at: expect.any(String),
      read: false,
    }])
    expect(store.pluginUpdate(key, name, '1.2.0')).toBe(false)
    expect(onChange).toHaveBeenCalledTimes(1)

    const shown = shownThrough(store.list())
    expect(shown).toEqual({ sessions: 1, update: null })
    store.markAllRead(shown)
    expect(onChange).toHaveBeenCalledTimes(2)

    const next = launch('0.1.0', NONE, onChange)
    expect(next.pluginUpdate(key, name, '1.2.0')).toBe(false)
    expect(next.list().map(({ id, read }) => [id, read])).toEqual([['plugin-update:1', true]])
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('replaces an update with a newer version and leaves it unread when an older list is marked read', () => {
    const onChange = vi.fn()
    const store = launch('0.1.0', NONE, onChange)
    expect(store.pluginUpdate(key, name, '1.2.0')).toBe(true)
    const shown = shownThrough(store.list())
    expect(store.pluginUpdate(key, name, '1.10.0')).toBe(true)
    expect(store.pluginUpdate(key, name, '1.9.0')).toBe(false)
    expect(onChange).toHaveBeenCalledTimes(2)

    store.markAllRead(shown)
    expect(store.list()).toEqual([
      expect.objectContaining({ id: 'plugin-update:2', version: '1.10.0', read: false }),
    ])
  })

  it('clears only the named plugin and emits one change if it existed', () => {
    const onChange = vi.fn()
    const store = launch('0.1.0', NONE, onChange)
    store.pluginUpdate(key, name, '1.2.0')
    store.pluginUpdate('987:54:sample', name, '1.2.0')
    onChange.mockClear()

    expect(store.pluginUpdate(key, name, null)).toBe(false)
    expect(store.pluginUpdate(key, name, null)).toBe(false)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(store.list().map(({ id, read }) => [id, read])).toEqual([['plugin-update:2', false]])
  })
})

describe('readReleaseNotes', () => {
  it('finds the history beside the main bundle folder (out/release-notes.json for out/main)', () => {
    expect(releaseNotesFile('/app/out/main')).toBe('/app/out/release-notes.json')
  })

  it('reads the bundled history, newest first as written', () => {
    const file = join(dir, 'release-notes.json')
    writeFileSync(file, JSON.stringify({ releases: [release('0.1.110', ['One', 'Two']), release('0.1.109', ['Behind-the-scenes fixes and improvements.'])] }))
    expect(readReleaseNotes(file)).toEqual({
      releases: [
        { version: '0.1.110', date: '2026-12-10', notes: ['One', 'Two'] },
        { version: '0.1.109', date: '2026-12-10', notes: ['Behind-the-scenes fixes and improvements.'] },
      ],
      error: null,
    })
  })

  it("reads a dry run's history, whose release is a prerelease version (0.0.0-dryrun)", () => {
    const file = join(dir, 'release-notes.json')
    writeFileSync(file, JSON.stringify({ releases: [release('0.0.0-dryrun', ['Dry run']), release('0.1.110')] }))
    expect(readReleaseNotes(file)).toEqual({ releases: [release('0.0.0-dryrun', ['Dry run']), release('0.1.110')], error: null })
  })

  it('a missing file is no history, not an error', () => {
    expect(readReleaseNotes(join(dir, 'nope.json'))).toEqual({ releases: null, error: null })
  })

  it.each([
    ['not JSON', '{"releases": [', /do not read: .*JSON/],
    ['no releases list', '{"versions": []}', /do not read: no releases list/],
    ['a release without notes', '{"releases": [{"version": "0.1.1", "date": "2026-12-01"}]}', /do not read: release 1 is not an X.Y.Z version, a YYYY-MM-DD date and a list of notes/],
    ['a release with an empty notes list', '{"releases": [{"version": "0.1.1", "date": "2026-12-01", "notes": []}]}', /release 1 is not/],
    ['a release with a date that is not a day', '{"releases": [{"version": "0.1.1", "date": "Dec 1", "notes": ["x"]}]}', /release 1 is not/],
    ['a release whose version is not dotted (abc)', '{"releases": [{"version": "0.1.2", "date": "2026-12-01", "notes": ["x"]}, {"version": "abc", "date": "2026-12-01", "notes": ["x"]}]}', /release 2 is not/],
    ['a release whose version has two parts (0.1)', '{"releases": [{"version": "0.1", "date": "2026-12-01", "notes": ["x"]}]}', /release 1 is not/],
  ])('a file that is %s is an error naming the file and why', (_, text, why) => {
    const file = join(dir, 'release-notes.json')
    writeFileSync(file, text)
    const notes = readReleaseNotes(file)
    expect(notes.releases).toBeNull()
    expect(notes.error).toContain(file)
    expect(notes.error).toMatch(why)
  })

  it('a path that cannot be read as a file is an error too', () => {
    const file = join(dir, 'release-notes.json')
    mkdirSync(file)
    expect(readReleaseNotes(file)).toMatchObject({ releases: null, error: expect.stringContaining('do not read') })
  })

  it('the loader reads once, when first asked, and logs an error once', () => {
    const file = join(dir, 'release-notes.json')
    const load = releaseNotesLoader(file)
    writeFileSync(file, '{')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const first = load()
    expect(first.error).toContain('do not read')
    writeFileSync(file, JSON.stringify({ releases: [] }))
    expect(load()).toBe(first)
    expect(error).toHaveBeenCalledTimes(1)
    error.mockRestore()
  })
})

describe('A downloaded update', () => {
  const notice = (title: string) => ({ title, body: '', session: 'Fix the flaky suite', link: 'orbit://session/claude/abc' })

  it('stays at the time the download finished while newer notices move above it', () => {
    const store = launch('0.1.108', history(...releasesUpTo(108)))
    store.addSessionNotice(notice('Earlier'), 100)
    store.setReady('0.1.109', 200)
    store.addSessionNotice(notice('Later'), 300)
    store.setReady('0.1.109', 400)
    expect(unread(store)).toEqual(['Later', 'Orbit 0.1.109 is ready to install', 'Earlier'])
    store.setReady(null)
    expect(versions(store)).toEqual(['Later', 'Earlier'])
  })

  it('marking read reads it, tells once, keeps it read across launches, and a newer download is unread again', () => {
    const onChange = vi.fn()
    const store = launch('0.1.108', NONE, onChange)
    store.setReady('0.1.109')
    // A list that did not show it (it arrived since) leaves it unread.
    store.markAllRead({ sessions: null, update: null })
    store.markAllRead({ sessions: null, update: '0.1.108' })
    expect(unread(store)).toEqual(['Orbit 0.1.109 is ready to install'])
    onChange.mockClear()
    store.markAllRead({ sessions: null, update: '0.1.109' })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(getSetting(db, LAST_READ_UPDATE_KEY)).toBe('0.1.109')
    expect(unread(store)).toEqual([])
    store.markAllRead({ sessions: null, update: '0.1.109' })
    expect(onChange).toHaveBeenCalledTimes(1)
    const relaunched = launch('0.1.108', NONE)
    relaunched.setReady('0.1.109')
    expect(unread(relaunched)).toEqual([])
    relaunched.setReady('0.1.110')
    expect(unread(relaunched)).toEqual(['Orbit 0.1.110 is ready to install'])
  })

  it('counts within the most listed', () => {
    const store = launch('0.1.0', NONE)
    for (let i = 0; i < MAX_NOTIFICATIONS; i++) store.addSessionNotice(notice(`Notice ${i}`))
    store.setReady('0.1.1')
    const listed = store.list()
    expect(listed).toHaveLength(MAX_NOTIFICATIONS)
    expect(listed[0]!.kind).toBe('update')
  })
})
