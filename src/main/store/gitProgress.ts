import type { DatabaseSync } from 'node:sqlite'
import type { GitProgress, GitState } from '../../shared/git'
import type { GitReading } from '../git/probe'
import { stmt } from './sqlite'

interface GitRow {
  folder: string
  branch: string | null
  head_sha: string | null
  state: string
  changed: number
  ahead: number
  base: string | null
  common_dir: string
  toplevel: string
  gone: number
}

/** A folder's stored row: the last reading, and whether the folder is gone. */
export type StoredGit = GitReading & { gone: boolean }

const COLUMNS = 'folder, branch, head_sha, state, changed, ahead, base, common_dir, toplevel, gone'

const storedOf = (r: GitRow): StoredGit => ({
  branch: r.branch,
  headSha: r.head_sha,
  state: r.state as GitState,
  changed: r.changed,
  ahead: r.ahead,
  base: r.base,
  commonDir: r.common_dir,
  toplevel: r.toplevel,
  gone: r.gone === 1,
})

/** What a row or thread shows: HEAD as its short sha. */
const progressOf = (s: StoredGit): GitProgress => ({
  branch: s.branch,
  head: s.headSha?.slice(0, 7) ?? '',
  state: s.state,
  changed: s.changed,
  ahead: s.ahead,
  base: s.base,
  gone: s.gone,
})

/** A folder's stored row; null when it was never read in a repository. */
export function storedGit(db: DatabaseSync, folder: string): StoredGit | null {
  const row = stmt(db, `SELECT ${COLUMNS} FROM git_progress WHERE folder = ?`).get(folder) as GitRow | undefined
  return row ? storedOf(row) : null
}

/**
 * Stores a reading of an existing folder (a folder back after it was gone is no longer). True when the row changed; a
 * reading identical to the stored one writes nothing.
 */
export function writeGitProgress(db: DatabaseSync, folder: string, reading: GitReading): boolean {
  const { changes } = stmt(
    db,
    `INSERT INTO git_progress (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT (folder) DO UPDATE SET branch = excluded.branch, head_sha = excluded.head_sha, state = excluded.state,
       changed = excluded.changed, ahead = excluded.ahead, base = excluded.base, common_dir = excluded.common_dir,
       toplevel = excluded.toplevel, gone = 0
     WHERE git_progress.branch IS NOT excluded.branch OR git_progress.head_sha IS NOT excluded.head_sha
       OR git_progress.state != excluded.state OR git_progress.changed != excluded.changed OR git_progress.ahead != excluded.ahead
       OR git_progress.base IS NOT excluded.base OR git_progress.common_dir != excluded.common_dir
       OR git_progress.toplevel != excluded.toplevel OR git_progress.gone != 0`,
  ).run(folder, reading.branch, reading.headSha, reading.state, reading.changed, reading.ahead, reading.base, reading.commonDir, reading.toplevel)
  return Number(changes) > 0
}

/** Marks a stored folder gone, and merged when its last commit was found on the base. True when it was not gone before. */
export function markGitGone(db: DatabaseSync, folder: string, merged: boolean): boolean {
  const { changes } = stmt(db, "UPDATE git_progress SET gone = 1, state = CASE WHEN ? THEN 'merged' ELSE state END WHERE folder = ? AND gone = 0").run(
    merged ? 1 : 0,
    folder,
  )
  return Number(changes) > 0
}

/** Forgets a folder read in a repository before and in none now. True when there was a row. */
export function forgetGitProgress(db: DatabaseSync, folder: string): boolean {
  return Number(stmt(db, 'DELETE FROM git_progress WHERE folder = ?').run(folder).changes) > 0
}

/**
 * Drops the rows of folders no longer read (their sessions fell out of the active window or were dismissed), so no
 * card keeps showing a state nothing refreshes. A gone folder's row stays: its state is final. True when any went.
 */
export function pruneGitProgress(db: DatabaseSync, listed: string[], removed?: Set<string>): boolean {
  const sql = 'DELETE FROM git_progress WHERE gone = 0 AND folder NOT IN (SELECT value FROM json_each(?))'
  const rows = stmt(db, `${sql} RETURNING folder`).all(JSON.stringify(listed))
  for (const row of rows) removed?.add(String(row.folder))
  return rows.length > 0
}

/** Every stored folder's progress, keyed by absolute folder, for the board lists (one read per list). */
export function gitProgressByFolder(db: DatabaseSync): Map<string, GitProgress> {
  const rows = stmt(db, `SELECT ${COLUMNS} FROM git_progress`).all() as unknown as GitRow[]
  return new Map(rows.map((r) => [r.folder, progressOf(storedOf(r))]))
}

/** One folder's progress, for a thread; null when it has none stored. */
export function gitProgressOf(db: DatabaseSync, folder: string): GitProgress | null {
  const stored = storedGit(db, folder)
  return stored ? progressOf(stored) : null
}

/** A folder to read and its sessions' latest activity (epoch ms). */
export interface GitProbeFolder {
  folder: string
  activity: number
}

/** A run active since ?1: an event since, or, with none yet, started since. */
export const RUN_ACTIVE_SINCE = '(last_event_at >= ?1 OR (last_event_at IS NULL AND coalesce(started_at, 0) >= ?1))'

/**
 * The sessions whose folders Orbit reads: each outside session (not dismissed) and run with a folder, active since ?1
 * (epoch ms), as rows of provider, native_ref (null for a run with none yet), folder and activity (its latest, epoch
 * ms). Each side filters on its plain time columns before the union, so rows long idle are dropped before any grouping.
 */
export const ACTIVE_SESSIONS_SQL = `
  SELECT provider, native_ref, folder, max(last_activity_at, coalesce(record_activity_at, 0)) AS activity FROM external_sessions
  WHERE state != 'dismissed' AND folder IS NOT NULL AND (last_activity_at >= ?1 OR coalesce(record_activity_at, 0) >= ?1)
  UNION ALL
  SELECT provider, native_ref, folder, coalesce(last_event_at, started_at, 0) FROM runs
  WHERE folder IS NOT NULL AND ${RUN_ACTIVE_SINCE}`

/**
 * The folders to read: each distinct folder a session active since `since` (epoch ms, ACTIVE_SESSIONS_SQL) works in
 * (its working folder when one is stored, else its own), with its latest activity, newest first.
 */
export function gitProbeFolders(db: DatabaseSync, since: number): GitProbeFolder[] {
  return stmt(
    db,
    `SELECT coalesce(w.folder, a.folder) AS folder, max(a.activity) AS activity
     FROM (${ACTIVE_SESSIONS_SQL}) a LEFT JOIN session_work_folders w ON w.provider = a.provider AND w.native_ref = a.native_ref
     GROUP BY 1 ORDER BY activity DESC`,
  ).all(since) as unknown as GitProbeFolder[]
}
