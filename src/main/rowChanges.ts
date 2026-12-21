import type { DatabaseSync } from 'node:sqlite'
import { compareBoardRows, sessionRefKey } from '../shared/board'
import type { ChangeEvent, OutsideRow } from '../shared/types'
import { stmt } from './store/db'
import { refsOfSessions } from './store/runs'
import type { SessionRef } from './store/scans'
import { throttle } from './throttle'

/** Resolve provider refs at delivery time: a session may have been filed during the cost window. */
export function rowChanges(db: DatabaseSync, broadcast: (event: ChangeEvent) => void, runChanged: (id: string) => void, ms: number) {
  const costs = new Map<string, SessionRef>()
  function send(sessions: Iterable<SessionRef>, folders?: Set<string>) {
    const { outside, runs } = refsOfSessions(db, sessions)
    if (folders?.size) {
      // Include runs still starting without a native ref, and sessions following a different worktree.
      const changed = JSON.stringify([...folders])
      for (const [table, ids] of [['runs', runs], ['external_sessions', outside]] as const) {
        const rows = stmt(db, `SELECT s.id FROM ${table} s LEFT JOIN session_work_folders w
          ON w.provider = s.provider AND w.native_ref = s.native_ref
          WHERE ${table === 'runs' ? '' : "s.state = 'new' AND "}s.folder IS NOT NULL
          AND coalesce(w.folder, s.folder) IN (SELECT value FROM json_each(?))`).all(changed)
        for (const { id } of rows) ids.add(String(id))
      }
    }
    if (outside.size) broadcast({ kind: 'outside', outsideIds: [...outside] })
    for (const id of runs) runChanged(id)
    return runs
  }
  const flush = throttle(() => {
    send(costs.values())
    costs.clear()
  }, ms)
  return {
    send,
    scanned({ tickets }: { tickets: boolean }, sessions: SessionRef[]) {
      if (tickets) return void send(sessions)
      for (const s of sessions) costs.set(sessionRefKey(s.provider, s.nativeRef), s)
      if (costs.size) flush()
    },
  }
}

/** Collect ids until the first display consumer reads, even when their timers fire in different orders. */
export function boardReader(list: (only?: 'outside' | 'runs', ids?: string[]) => OutsideRow[]) {
  let rows: OutsideRow[] | undefined
  const runs = new Set<string>()
  const outside = new Set<string>()
  function changed(event: ChangeEvent) {
    if (!rows) return
    if (event.kind === 'sessions' && event.runIds) {
      for (const id of event.runIds) runs.add(id)
      for (const id of event.heartbeatIds ?? []) runs.add(id)
    } else if (event.kind === 'outside' && event.outsideIds) {
      for (const id of event.outsideIds) outside.add(id)
    } else if (event.kind === 'sessions' || event.kind === 'outside' || event.kind === 'dot') {
      rows = undefined
    }
  }
  function read(fresh = false) {
    if (fresh || !rows) rows = list()
    else if (runs.size || outside.size) {
      const patch = [
        ...(outside.size ? list('outside', [...outside]) : []),
        ...(runs.size ? list('runs', [...runs]) : []),
      ]
      rows = rows.filter(r => !(r.kind === 'run' ? runs : outside).has(r.id)).concat(patch).sort(compareBoardRows)
    }
    runs.clear()
    outside.clear()
    return rows
  }
  return { changed, read }
}
