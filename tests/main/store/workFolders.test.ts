// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { markDismissed, upsertExternalSession } from '../../../src/main/store/external'
import { gitProbeFolders } from '../../../src/main/store/gitProgress'
import { dropWorkFoldersIn, followedSessions, pruneWorkFolders, setWorkFolder, workFolderIn, workFolderOf, workFoldersByRef } from '../../../src/main/store/workFolders'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-work-folders-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const outside = (nativeRef: string, folder: string | null, lastActivityAt: number, provider: 'claude' | 'codex' = 'claude') =>
  upsertExternalSession(db, { provider, nativeRef, folder, title: null, firstMessage: nativeRef, lastActivityAt })

/** Runs by their columns, instruction second; these reads use provider, ref, folder and times. */
function runs(values: string): void {
  db.exec(`INSERT INTO runs (id, instruction, provider, native_ref, status, folder, started_at, last_event_at) VALUES ${values}`)
}

describe('session work folders store', () => {
  it('stores a folder other than the start folder, reports a change only when it changed, and drops it on a move back', () => {
    expect(setWorkFolder(db, 's1', '/repo', '/repo/.claude/worktrees/feat')).toBe(true)
    expect(setWorkFolder(db, 's1', '/repo', '/repo/.claude/worktrees/feat')).toBe(false)
    expect(workFolderOf(db, 'claude', 's1', '/repo')).toBe('/repo/.claude/worktrees/feat')
    expect(setWorkFolder(db, 's1', '/repo', '/repo/.claude/worktrees/other')).toBe(true)
    expect(workFoldersByRef(db)).toEqual(new Map([['claude:s1', '/repo/.claude/worktrees/other']]))
    // Back in the folder it started in: no row, and the session reads where it started.
    expect(setWorkFolder(db, 's1', '/repo', '/repo')).toBe(true)
    expect(setWorkFolder(db, 's1', '/repo', '/repo')).toBe(false)
    expect(workFoldersByRef(db).size).toBe(0)
    expect(workFolderOf(db, 'claude', 's1', '/repo')).toBe('/repo')
  })

  it('reads the start folder for a session with no row, another provider, no ref or no folder, one read or from the map', () => {
    setWorkFolder(db, 's1', '/repo', '/wt')
    const work = workFoldersByRef(db)
    for (const [provider, ref, folder, expected] of [
      ['claude', 's1', '/repo', '/wt'],
      ['claude', 's2', '/repo', '/repo'],
      ['codex', 's1', '/repo', '/repo'],
      ['claude', null, '/repo', '/repo'],
      ['claude', 's1', null, null],
    ] as const) {
      expect(workFolderOf(db, provider, ref, folder)).toBe(expected)
      expect(workFolderIn(work, provider, ref, folder)).toBe(expected)
    }
  })

  it('follows the Claude sessions and runs with a ref and a folder, active since the cutoff, once per ref', () => {
    outside('shared', '/repo', 5_000)
    outside('old', '/old', 1_000)
    outside('nofolder', null, 9_000)
    outside('codex-one', '/repo', 9_000, 'codex')
    markDismissed(db, outside('dismissed', '/dismissed', 9_000).id)
    runs(`('r1', 's', 'claude', 'shared', 'idle', '/repo', 1_000, 7_000),
      ('r2', 's', 'claude', 'run-only', 'idle', '/run', 6_000, NULL),
      ('r3', 's', 'claude', NULL, 'idle', '/noref', 8_000, 8_000),
      ('r4', 's', 'claude', 'stale', 'idle', '/stale', 1_000, 1_500)`)
    setWorkFolder(db, 'shared', '/repo', '/repo/.claude/worktrees/feat')
    const byRef = (since: number) => followedSessions(db, since).sort((a, b) => a.nativeRef.localeCompare(b.nativeRef))
    expect(byRef(2_000)).toEqual([
      { nativeRef: 'run-only', folder: '/run', workFolder: null, activity: 6_000 },
      { nativeRef: 'shared', folder: '/repo', workFolder: '/repo/.claude/worktrees/feat', activity: 7_000 },
    ])
    expect(byRef(0).map((s) => s.nativeRef)).toEqual(['old', 'run-only', 'shared', 'stale'])
  })

  it('probes the folder a session works in now in place of the one it started in, for sessions and runs alike', () => {
    outside('moved', '/repo', 5_000)
    outside('stayed', '/repo', 4_000)
    runs(`('r1', 's', 'claude', 'run-moved', 'idle', '/repo', 1_000, 6_000)`)
    setWorkFolder(db, 'moved', '/repo', '/repo/.claude/worktrees/a')
    setWorkFolder(db, 'run-moved', '/repo', '/repo/.claude/worktrees/b')
    expect(gitProbeFolders(db, 0)).toEqual([
      { folder: '/repo/.claude/worktrees/b', activity: 6_000 },
      { folder: '/repo/.claude/worktrees/a', activity: 5_000 },
      { folder: '/repo', activity: 4_000 },
    ])
    // A working folder stored under another provider's ref is not this session's.
    outside('moved', '/codex-repo', 9_000, 'codex')
    expect(gitProbeFolders(db, 8_000)).toEqual([{ folder: '/codex-repo', activity: 9_000 }])
  })

  it('drops the working folders in a removed worktree and below it, never a sibling that shares its name as a prefix', () => {
    setWorkFolder(db, 'in', '/repo', '/repo/wt')
    setWorkFolder(db, 'below', '/repo', '/repo/wt/pkg')
    setWorkFolder(db, 'sibling', '/repo', '/repo/wt2')
    expect(dropWorkFoldersIn(db, '/repo/wt')).toBe(true)
    expect(['in', 'below', 'sibling'].map((ref) => workFolderOf(db, 'claude', ref, '/repo'))).toEqual(['/repo', '/repo', '/repo/wt2'])
    expect(dropWorkFoldersIn(db, '/repo/wt')).toBe(false)
  })

  it('prunes the working folders of sessions not listed, and keeps those listed', () => {
    setWorkFolder(db, 'recent', '/repo', '/wt-recent')
    setWorkFolder(db, 'old', '/repo', '/wt-old')
    expect(pruneWorkFolders(db, ['recent', 'other'])).toBe(true)
    expect(workFoldersByRef(db)).toEqual(new Map([['claude:recent', '/wt-recent']]))
    expect(pruneWorkFolders(db, ['recent'])).toBe(false)
    expect(pruneWorkFolders(db, [])).toBe(true)
    expect(workFoldersByRef(db).size).toBe(0)
  })
})
