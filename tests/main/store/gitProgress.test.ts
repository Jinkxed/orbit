// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { GitReading } from '../../../src/main/git/probe'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { markDismissed, upsertExternalSession } from '../../../src/main/store/external'
import {
  forgetGitProgress,
  gitProbeFolders,
  gitProgressByFolder,
  gitProgressOf,
  markGitGone,
  pruneGitProgress,
  storedGit,
  writeGitProgress,
} from '../../../src/main/store/gitProgress'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-git-store-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const SHA = '0123456789abcdef0123456789abcdef01234567'
const reading = (over: Partial<GitReading> = {}): GitReading => ({
  branch: 'feat',
  headSha: SHA,
  state: 'committed',
  changed: 0,
  ahead: 2,
  base: 'main',
  commonDir: '/repo/.git',
  toplevel: '/repo/wt',
  ...over,
})

describe('git progress store', () => {
  it('a write reports a change only when a stored field changed; an identical reading writes nothing', () => {
    expect(writeGitProgress(db, '/wt', reading())).toBe(true)
    expect(writeGitProgress(db, '/wt', reading())).toBe(false)
    expect(storedGit(db, '/wt')).toEqual({ ...reading(), gone: false })
    expect(writeGitProgress(db, '/wt', reading({ ahead: 3 }))).toBe(true)
    expect(writeGitProgress(db, '/wt', reading({ ahead: 3, state: 'uncommitted', changed: 1 }))).toBe(true)
    expect(writeGitProgress(db, '/wt', reading({ ahead: 3, state: 'uncommitted', changed: 1 }))).toBe(false)
    expect(storedGit(db, '/wt')).toEqual({ ...reading({ ahead: 3, state: 'uncommitted', changed: 1 }), gone: false })
  })

  it.each<[string, Partial<GitReading>]>([
    ['branch', { branch: 'other' }],
    ['branch to detached', { branch: null }],
    ['head', { headSha: 'fedcba9876543210fedcba9876543210fedcba98' }],
    ['head to none', { headSha: null }],
    ['state', { state: 'merged' }],
    ['changed', { changed: 4 }],
    ['ahead', { ahead: 0 }],
    ['base', { base: 'trunk' }],
    ['base to none', { base: null }],
    ['common dir', { commonDir: '/elsewhere/.git' }],
    ['worktree root', { toplevel: '/repo' }],
  ])('a write that changes only the %s is a change, and stored', (_field, over) => {
    writeGitProgress(db, '/wt', reading())
    expect(writeGitProgress(db, '/wt', reading(over))).toBe(true)
    expect(storedGit(db, '/wt')).toEqual({ ...reading(over), gone: false })
    expect(writeGitProgress(db, '/wt', reading(over))).toBe(false)
  })

  it('reads every row as GitProgress keyed by absolute folder, HEAD as its short sha', () => {
    writeGitProgress(db, '/wt', reading())
    writeGitProgress(db, '/repo', reading({ branch: 'main', state: 'clean', ahead: 0 }))
    expect(gitProgressByFolder(db)).toEqual(
      new Map([
        ['/wt', { branch: 'feat', head: '0123456', state: 'committed', changed: 0, ahead: 2, base: 'main', gone: false }],
        ['/repo', { branch: 'main', head: '0123456', state: 'clean', changed: 0, ahead: 0, base: 'main', gone: false }],
      ]),
    )
    expect(gitProgressOf(db, '/wt')).toEqual(gitProgressByFolder(db).get('/wt'))
    expect(gitProgressOf(db, '/elsewhere')).toBeNull()
  })

  it('reads a repository with no commit yet with an empty head', () => {
    writeGitProgress(db, '/new', reading({ branch: 'main', headSha: null, state: 'uncommitted', changed: 1, ahead: 0 }))
    expect(gitProgressOf(db, '/new')).toMatchObject({ head: '', state: 'uncommitted', changed: 1 })
  })

  it('marks a folder gone keeping its state, or merged once found merged; a second mark changes nothing', () => {
    writeGitProgress(db, '/a', reading())
    writeGitProgress(db, '/b', reading())
    expect(markGitGone(db, '/a', false)).toBe(true)
    expect(storedGit(db, '/a')).toEqual({ ...reading(), gone: true })
    expect(markGitGone(db, '/a', false)).toBe(false)
    // A gone row is never changed again by a mark, merged or not.
    expect(markGitGone(db, '/a', true)).toBe(false)
    expect(storedGit(db, '/a')).toEqual({ ...reading(), gone: true })
    expect(markGitGone(db, '/b', true)).toBe(true)
    expect(storedGit(db, '/b')).toEqual({ ...reading({ state: 'merged' }), gone: true })
    expect(markGitGone(db, '/none', true)).toBe(false)
    expect(storedGit(db, '/none')).toBeNull()
  })

  it('a folder read again after it was gone is no longer gone', () => {
    writeGitProgress(db, '/a', reading())
    markGitGone(db, '/a', false)
    expect(writeGitProgress(db, '/a', reading())).toBe(true)
    expect(storedGit(db, '/a')?.gone).toBe(false)
  })

  it('prunes the rows of folders no longer listed, keeping listed ones and gone ones', () => {
    writeGitProgress(db, '/listed', reading())
    writeGitProgress(db, '/stale', reading({ state: 'uncommitted', changed: 3 }))
    writeGitProgress(db, '/removed', reading())
    markGitGone(db, '/removed', true)
    expect(pruneGitProgress(db, ['/listed'])).toBe(true)
    expect([...gitProgressByFolder(db).keys()].sort()).toEqual(['/listed', '/removed'])
    expect(pruneGitProgress(db, ['/listed'])).toBe(false)
  })

  it('forgets a folder, saying whether it had a row', () => {
    writeGitProgress(db, '/a', reading())
    expect(forgetGitProgress(db, '/a')).toBe(true)
    expect(forgetGitProgress(db, '/a')).toBe(false)
    expect(storedGit(db, '/a')).toBeNull()
  })

  it('probes the distinct folders of sessions not dismissed and runs active since the cutoff, newest first', () => {
    const outside = (nativeRef: string, folder: string | null, lastActivityAt: number) =>
      upsertExternalSession(db, { provider: 'claude', nativeRef, folder, title: null, firstMessage: nativeRef, lastActivityAt })
    outside('old', '/old', 1_000)
    outside('recent', '/shared', 5_000)
    outside('nofolder', null, 9_000)
    markDismissed(db, outside('dismissed', '/dismissed', 9_000).id)
    // Runs need a step only for the foreign key; the candidates read folder and times.
    db.exec('PRAGMA foreign_keys = OFF')
    db.exec(`INSERT INTO runs (id, step_id, provider, status, folder, started_at, last_event_at) VALUES
      ('r1', 's', 'codex', 'idle', '/shared', 1_000, 7_000),
      ('r2', 's', 'codex', 'idle', '/run', 6_000, NULL),
      ('r3', 's', 'codex', 'idle', '/stale', 1_000, 1_500),
      ('r4', 's', 'codex', 'idle', NULL, 8_000, 8_000)`)
    db.exec('PRAGMA foreign_keys = ON')
    expect(gitProbeFolders(db, 2_000)).toEqual([
      { folder: '/shared', activity: 7_000 },
      { folder: '/run', activity: 6_000 },
    ])
    expect(gitProbeFolders(db, 0)).toEqual([
      { folder: '/shared', activity: 7_000 },
      { folder: '/run', activity: 6_000 },
      { folder: '/stale', activity: 1_500 },
      { folder: '/old', activity: 1_000 },
    ])
    // The session's record time counts as activity when it is the later one, and so passes the cutoff.
    db.exec(`UPDATE external_sessions SET record_activity_at = 8_000 WHERE folder = '/old'`)
    expect(gitProbeFolders(db, 7_500)).toEqual([{ folder: '/old', activity: 8_000 }])
  })
})
