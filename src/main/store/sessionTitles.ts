import type { DatabaseSync } from 'node:sqlite'
import { checkSessionTitle, sessionKey } from '../../shared/thread'
import type { ChangeEvent, Provider, SessionSync } from '../../shared/types'
import { stmt, transaction } from './db'
import { refsOfSession } from './runs'

/** Where a rename Orbit pushes to the session's app stands, as session_titles.sync stores it. */
export type SyncState = NonNullable<SessionSync>['state']

/** A session's own name (a session_titles row). */
export interface SessionTitle {
  provider: Provider
  nativeRef: string
  /** The name Orbit shows, ahead of every other title rule. */
  title: string
  /** The last title read from the provider app; null when none was read yet. */
  appTitle: string | null
  sync: SessionSync
  /** When the row last changed (epoch ms). */
  updatedAt: number
}

interface Row {
  provider: Provider
  native_ref: string
  title: string
  app_title: string | null
  sync: SyncState | null
  sync_error: string | null
  updated_at: number
}

const fromRow = (r: Row): SessionTitle => ({
  provider: r.provider,
  nativeRef: r.native_ref,
  title: r.title,
  appTitle: r.app_title,
  sync: r.sync === null ? null : { state: r.sync, error: r.sync_error },
  updatedAt: r.updated_at,
})

const readRow = (db: DatabaseSync, provider: Provider, ref: string): Row | undefined =>
  stmt(db, 'SELECT * FROM session_titles WHERE provider = ? AND native_ref = ?').get(provider, ref) as Row | undefined

/** The session's own name, or null when it has none (never renamed, and no app title read for it). */
export function titleOf(db: DatabaseSync, provider: Provider, ref: string): SessionTitle | null {
  const row = readRow(db, provider, ref)
  return row ? fromRow(row) : null
}

/**
 * Chad renamed the session in Orbit: the name, as the renderer sent it, is checked (a string) and trimmed (1 to
 * SESSION_TITLE_MAX characters), then stored as the name Orbit shows. A rename supersedes whatever an earlier one left
 * in sync; pushing it to the app (and recording that in sync) is the caller's next step. Returns false when the name
 * is already the session's, and nothing changes.
 */
export function renameInOrbit(db: DatabaseSync, provider: Provider, ref: string, title: unknown): boolean {
  const name = checkSessionTitle(title)
  return transaction(db, () => {
    const row = readRow(db, provider, ref)
    if (row?.title === name) return false
    stmt(
      db,
      `INSERT INTO session_titles (provider, native_ref, title, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (provider, native_ref) DO UPDATE SET title = excluded.title, sync = NULL, sync_error = NULL, updated_at = excluded.updated_at`,
    ).run(provider, ref, name, Date.now())
    return true
  })
}

/**
 * What observing an app title did: 'changed' when the name Orbit shows changed (a new row, or the app renamed it),
 * 'landed' when it confirmed Orbit's pending rename, 'none' when nothing Orbit shows changed.
 */
export type AppTitleResult = 'changed' | 'landed' | 'none'

/** What observeAppTitle decides from: the session's row before the app title, absent when it has none. */
type PriorRow = Pick<Row, 'title' | 'app_title' | 'sync'>

/**
 * The provider app showed `appTitle` for the session. A session with no row gets one only while Orbit lists it
 * (`listed`: an outside row or a run has its ref), named by the app. With a row, a title the app already showed
 * changes nothing, and the first title read for a row an Orbit rename made is only recorded as the app's (no app
 * title was known to change). Otherwise a new one is recorded as the app's, and:
 * - nothing pending (sync null): the app renamed it, so Orbit shows the app's name;
 * - a rename pending or failed and the app now shows that very name: Orbit's push landed, so sync clears;
 * - a rename pending or failed and the app shows another name: the app's newer rename wins, and the pending push
 *   is dropped.
 * A blank app title is no name, and is ignored.
 */
export function observeAppTitle(db: DatabaseSync, provider: Provider, ref: string, appTitle: string, listed: boolean): AppTitleResult {
  return transaction(db, () => applyAppTitle(db, provider, ref, appTitle, readRow(db, provider, ref), listed))
}

/** observeAppTitle's rules for one session, given its row as it stood (`prior`); the one place they are decided. */
function applyAppTitle(db: DatabaseSync, provider: Provider, ref: string, appTitle: string, prior: PriorRow | undefined, listed: boolean): AppTitleResult {
  const seen = appTitle.trim()
  if (!seen) return 'none'
  const now = Date.now()
  if (!prior) {
    if (!listed) return 'none'
    stmt(db, 'INSERT INTO session_titles (provider, native_ref, title, app_title, updated_at) VALUES (?, ?, ?, ?, ?)').run(provider, ref, seen, seen, now)
    return 'changed'
  }
  if (seen === prior.app_title) return 'none'
  // No app title read yet (the row came from an Orbit rename): the app's name is only now known, so it is the baseline
  // a later app rename is measured against, not a rename itself, and the name Orbit shows and any pending push stand.
  if (prior.app_title === null && seen !== prior.title) {
    stmt(db, 'UPDATE session_titles SET app_title = ?, updated_at = ? WHERE provider = ? AND native_ref = ?').run(seen, now, provider, ref)
    return 'none'
  }
  // Every new app title is the app's and the name shown: a landing (it equals the pending name) or the app's own
  // rename (it does not) alike leave nothing pending.
  stmt(db, 'UPDATE session_titles SET title = ?1, app_title = ?1, sync = NULL, sync_error = NULL, updated_at = ?2 WHERE provider = ?3 AND native_ref = ?4').run(
    seen,
    now,
    provider,
    ref,
  )
  if (seen !== prior.title) return 'changed'
  return prior.sync === null ? 'none' : 'landed'
}

/** A session whose name observeAppTitles changed or landed. */
export interface TitleChange {
  provider: Provider
  nativeRef: string
  result: Exclude<AppTitleResult, 'none'>
}

/**
 * observeAppTitle for every name in `titles` (by native ref) the provider app shows at once, each session's row and
 * whether Orbit lists it (a 'new' outside row or a run has its ref) read in one query. Returns the sessions whose name
 * changed or landed.
 */
export function observeAppTitles(db: DatabaseSync, provider: Provider, titles: ReadonlyMap<string, string>): TitleChange[] {
  if (titles.size === 0) return []
  return transaction(db, () => {
    const rows = stmt(
      db,
      `SELECT j.key AS ref, st.title, st.app_title, st.sync, st.native_ref IS NOT NULL AS named,
         (j.key IN (SELECT native_ref FROM external_sessions WHERE provider = ?1 AND state = 'new')
           OR j.key IN (SELECT native_ref FROM runs WHERE provider = ?1 AND native_ref IS NOT NULL)) AS listed
       FROM json_each(?2) j
       LEFT JOIN session_titles st ON st.provider = ?1 AND st.native_ref = j.key`,
    ).all(provider, JSON.stringify(Object.fromEntries(titles))) as unknown as (PriorRow & { ref: string; named: number; listed: number })[]
    return rows.flatMap((r): TitleChange[] => {
      const result = applyAppTitle(db, provider, r.ref, titles.get(r.ref)!, r.named ? r : undefined, r.listed === 1)
      return result === 'none' ? [] : [{ provider, nativeRef: r.ref, result }]
    })
  })
}

/**
 * Records where the push of the session's name stands: null once the app shows it (or the name stays in Orbit), else
 * queued, sending, or failed with `error` saying why. A session with no name to push is left alone.
 */
export function setSync(db: DatabaseSync, provider: Provider, ref: string, sync: SyncState | null, error?: string): void {
  stmt(db, 'UPDATE session_titles SET sync = ?, sync_error = ?, updated_at = ? WHERE provider = ? AND native_ref = ?').run(
    sync,
    sync === null ? null : (error ?? null),
    Date.now(),
    provider,
    ref,
  )
}

/**
 * The app took the name `title` (still the session's): it is the app's title too, and nothing is pending. False when
 * the session's name is no longer `title` (renamed again since), and nothing changes.
 */
export function markPushed(db: DatabaseSync, provider: Provider, ref: string, title: string): boolean {
  const res = stmt(
    db,
    'UPDATE session_titles SET app_title = title, sync = NULL, sync_error = NULL, updated_at = ? WHERE provider = ? AND native_ref = ? AND title = ?',
  ).run(Date.now(), provider, ref, title)
  return Number(res.changes) === 1
}

/** The provider's sessions whose rename waits for the session to be next open in its app, oldest rename first. */
export function queued(db: DatabaseSync, provider: Provider): SessionTitle[] {
  const rows = stmt(db, "SELECT * FROM session_titles WHERE provider = ? AND sync = 'queued' ORDER BY updated_at, native_ref").all(provider) as unknown as Row[]
  return rows.map(fromRow)
}

/**
 * What to broadcast when a session's name changes: a thread event per view it shows under, the board's two lists and
 * every goal one of its runs is in (each shows the name), and the follow-ups when one names it as its source.
 */
export function titleChangeEvents(db: DatabaseSync, provider: Provider, ref: string): ChangeEvent[] {
  const refs = refsOfSession(db, provider, ref)
  const goals = new Set(refs.runs.flatMap((r) => (r.goalId === null ? [] : [r.goalId])))
  const sourced = stmt(db, 'SELECT 1 FROM todos WHERE source_provider = ? AND source_ref = ? AND deleted_at IS NULL LIMIT 1').get(provider, ref) !== undefined
  return [
    ...refs.outside.map((id): ChangeEvent => ({ kind: 'thread', key: sessionKey({ type: 'outside', id }) })),
    ...refs.runs.map((r): ChangeEvent => ({ kind: 'thread', key: sessionKey({ type: 'run', id: r.id }) })),
    { kind: 'outside' },
    { kind: 'sessions' },
    ...[...goals].map((goalId): ChangeEvent => ({ kind: 'goals', goalId })),
    ...(sourced ? [{ kind: 'todos' } as const] : []),
  ]
}

/**
 * Tells the renderer, through `broadcast`, that these sessions' names changed: titleChangeEvents for each, every event
 * sent once however many of the sessions share it (a scan naming many sessions moves the board's lists once).
 */
export function tellTitleChanges(
  db: DatabaseSync,
  sessions: readonly { provider: Provider; nativeRef: string }[],
  broadcast: (event: ChangeEvent) => void,
): void {
  const sent = new Set<string>()
  for (const { provider, nativeRef } of sessions) {
    for (const event of titleChangeEvents(db, provider, nativeRef)) {
      const key = JSON.stringify(event)
      if (sent.has(key)) continue
      sent.add(key)
      broadcast(event)
    }
  }
}
