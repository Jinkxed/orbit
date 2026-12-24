import type { DatabaseSync } from 'node:sqlite'
import { sessionRefKey } from '../../shared/board'
import { readFolderList } from '../../shared/extraFolders'
import type { Provider } from '../../shared/types'
import { stmt } from './sqlite'
import { ACTIVE_SESSIONS_SQL, RUN_ACTIVE_SINCE } from './gitProgress'

/**
 * A Claude session whose working folder is followed: its ref, the folder it started in, the working folder stored for
 * it (null: none, it works where it started) and its latest activity (epoch ms).
 */
export interface FollowedSession {
  nativeRef: string
  folder: string
  workFolder: string | null
  activity: number
}

/** The Claude sessions active since `since` (epoch ms, ACTIVE_SESSIONS_SQL) with a ref, once per ref. */
export function followedSessions(db: DatabaseSync, since: number): FollowedSession[] {
  return stmt(
    db,
    `SELECT a.native_ref AS nativeRef, min(a.folder) AS folder, w.folder AS workFolder, max(a.activity) AS activity
     FROM (${ACTIVE_SESSIONS_SQL}) a
     LEFT JOIN session_work_folders w ON w.provider = 'claude' AND w.native_ref = a.native_ref
     WHERE a.provider = 'claude' AND a.native_ref IS NOT NULL GROUP BY a.native_ref`,
  ).all(since) as unknown as FollowedSession[]
}

/**
 * Every folder a session active since `since` (epoch ms, ACTIVE_SESSIONS_SQL) started in or works in now (its stored
 * working folder), and the extra folders an Orbit session was given: a session resumes in the folder it started in,
 * wherever it went since, and its next turn needs each extra folder there.
 */
export function activeSessionFolders(db: DatabaseSync, since: number): string[] {
  const rows = stmt(
    db,
    `SELECT a.folder AS folder, w.folder AS work FROM (${ACTIVE_SESSIONS_SQL}) a
     LEFT JOIN session_work_folders w ON w.provider = a.provider AND w.native_ref = a.native_ref`,
  ).all(since) as unknown as { folder: string; work: string | null }[]
  const extra = stmt(
    db,
    `SELECT extra_folders FROM runs WHERE extra_folders IS NOT NULL AND ${RUN_ACTIVE_SINCE}`,
  ).all(since) as { extra_folders: string }[]
  return [...new Set([...rows.flatMap((r) => (r.work ? [r.folder, r.work] : [r.folder])), ...extra.flatMap((r) => readFolderList(r.extra_folders) ?? [])])]
}

/**
 * Records where a Claude session works now: `folder`, or no row when that is the folder it started in (`started`).
 * True when the stored row changed.
 */
export function setWorkFolder(db: DatabaseSync, nativeRef: string, started: string, folder: string): boolean {
  if (folder === started) {
    return Number(stmt(db, "DELETE FROM session_work_folders WHERE provider = 'claude' AND native_ref = ?").run(nativeRef).changes) > 0
  }
  const { changes } = stmt(
    db,
    `INSERT INTO session_work_folders (provider, native_ref, folder) VALUES ('claude', ?, ?)
     ON CONFLICT (provider, native_ref) DO UPDATE SET folder = excluded.folder WHERE folder != excluded.folder`,
  ).run(nativeRef, folder)
  return Number(changes) > 0
}

/** Drops the working folders of Claude sessions not in `listed` (native refs: those still followed); true when any went. */
export function pruneWorkFolders(db: DatabaseSync, listed: readonly string[], removed?: Set<string>): boolean {
  const sql = "DELETE FROM session_work_folders WHERE provider = 'claude' AND native_ref NOT IN (SELECT value FROM json_each(?))"
  const rows = stmt(db, `${sql} RETURNING native_ref`).all(JSON.stringify(listed))
  for (const row of rows) removed?.add(String(row.native_ref))
  return rows.length > 0
}

/**
 * Drops the working folders inside `tree` (a worktree just removed, or a folder in it): those sessions work where they
 * started again, so their badge and their shell commands both read that folder. True when any went.
 */
export function dropWorkFoldersIn(db: DatabaseSync, tree: string): boolean {
  const sql = "DELETE FROM session_work_folders WHERE folder = ? OR substr(folder, 1, length(?) + 1) = ? || '/'"
  return Number(stmt(db, sql).run(tree, tree, tree).changes) > 0
}

/** Every stored working folder by sessionRefKey, for the board lists (one read; workFolderIn picks a session's). */
export function workFoldersByRef(db: DatabaseSync): Map<string, string> {
  const rows = stmt(db, 'SELECT provider, native_ref, folder FROM session_work_folders').all() as unknown as {
    provider: Provider
    native_ref: string
    folder: string
  }[]
  return new Map(rows.map((r) => [sessionRefKey(r.provider, r.native_ref), r.folder]))
}

/** Where a session works now: its working folder in `work` (workFoldersByRef) when one is stored, else `folder` (where it started). */
export const workFolderIn = (work: ReadonlyMap<string, string>, provider: Provider, nativeRef: string | null, folder: string | null): string | null =>
  (folder && nativeRef && work.get(sessionRefKey(provider, nativeRef))) || folder

/** workFolderIn for one session, read on its own (a thread view, a done cleanup). */
export function workFolderOf(db: DatabaseSync, provider: Provider, nativeRef: string | null, folder: string | null): string | null {
  if (!folder || !nativeRef) return folder
  const row = stmt(db, 'SELECT folder FROM session_work_folders WHERE provider = ? AND native_ref = ?').get(provider, nativeRef) as
    | { folder: string }
    | undefined
  return row?.folder ?? folder
}
