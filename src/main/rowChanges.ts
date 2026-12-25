import type { DatabaseSync } from 'node:sqlite'
import { compareBoardRows, sessionRefKey } from '../shared/board'
import { DOT_PARENT_REF } from '../shared/dot'
import type { DotBoard } from './outside/file'
import type { ChangeEvent, OutsideRow, Provider } from '../shared/types'
import { patchOrder } from '../shared/ordered'
import { stmt } from './store/db'
import { refsOfSessions } from './store/runs'
import type { SessionRef } from './store/scans'
import { throttle } from './throttle'

// Binding or replacing a native id changes the preferred parent for both keys. Include
// siblings sharing the same provider ref, including a dot's cross-provider Codex tasks.
export function relinkedRows(db: DatabaseSync, id: string, prior: string | null, dot: () => DotBoard | null) {
  const run = stmt(db, 'SELECT provider, native_ref FROM runs WHERE id = ?').get(id)
  const provider = run?.provider as Provider
  const keys = new Set<string>()
  if (prior) keys.add(prior)
  if (run?.native_ref) keys.add(String(run.native_ref))
  const refs: SessionRef[] = [...keys].map(nativeRef => ({ provider, nativeRef }))
  const parents = refs.map(ref => ({ ...ref, key: sessionRefKey(provider, ref.nativeRef) }))
  const room = provider === 'dot' ? dot() : null
  if (room && keys.has(room.roomId)) {
    parents.push({ provider: 'codex', nativeRef: DOT_PARENT_REF, key: DOT_PARENT_REF })
    for (const nativeRef of room.taskIds) refs.push({ provider: 'codex', nativeRef })
  }
  const { runs, outside } = refsOfSessions(db, refs)
  runs.add(id)
  for (const parent of parents) {
    for (const row of stmt(db, 'SELECT id FROM runs WHERE parent_ref = ?').all(parent.key)) runs.add(String(row.id))
    for (const row of stmt(db, `SELECT id FROM external_sessions
      WHERE provider = ? AND parent_ref = ? AND state = 'new'`).all(parent.provider, parent.nativeRef)) outside.add(String(row.id))
  }
  return { runs, outside }
}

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
  const index = { run: new Map<string, OutsideRow>(), outside: new Map<string, OutsideRow>() }
  // One incremental consumer can settle after another consumer read the same changes.
  let pending: { base: OutsideRow[]; removed: Set<OutsideRow>; added: Set<OutsideRow> } | undefined
  // A keyed view may consume a row before anyone asks for its sorted position.
  // Undefined is dirty, null is a verified deletion. Fold both into the index at read().
  type Dirty = Map<string, OutsideRow | null | undefined>
  const runs: Dirty = new Map()
  const outside: Dirty = new Map()
  function changed(event: ChangeEvent) {
    if (!rows) return
    if (event.kind === 'sessions' && event.runIds) {
      for (const id of event.runIds) runs.set(id, undefined)
      for (const id of event.heartbeatIds ?? []) runs.set(id, undefined)
    } else if (event.kind === 'outside' && event.outsideIds) {
      for (const id of event.outsideIds) outside.set(id, undefined)
    } else if (event.kind === 'sessions' || event.kind === 'outside' || event.kind === 'dot') {
      rows = undefined
    }
  }
  function named(kind: 'runs' | 'outside', ids: Iterable<string>) {
    const dirty = kind === 'runs' ? runs : outside
    const current = kind === 'runs' ? index.run : index.outside
    const keys = [...ids]
    if (!keys.length) return []
    if (!rows || index.run.size + index.outside.size !== rows.length) read(true)
    const missing = keys.filter(id => dirty.has(id) && dirty.get(id) === undefined)
    if (missing.length) {
      const fresh = list(kind, missing)
      for (const id of missing) dirty.set(id, null)
      for (const row of fresh) dirty.set(row.id, row)
    }
    const result: OutsideRow[] = []
    for (const id of keys) {
      const row = dirty.has(id) ? dirty.get(id) : current.get(id)
      if (row) result.push(row)
    }
    return result
  }
  function read(fresh = false): OutsideRow[] {
    if (fresh || !rows) {
      rows = list()
      pending = undefined
      index.run.clear()
      index.outside.clear()
      for (const row of rows) index[row.kind].set(row.id, row)
    } else if (runs.size || outside.size) {
      if (index.run.size + index.outside.size !== rows.length) return read(true)
      const patch = [
        ...named('outside', outside.keys()),
        ...named('runs', runs.keys()),
      ]
      const removed = new Set<OutsideRow>()
      for (const [ids, byId] of [[runs, index.run], [outside, index.outside]] as const) {
        for (const id of ids.keys()) {
          const row = byId.get(id)
          if (row) removed.add(row)
        }
      }
      for (const row of removed) {
        index[row.kind].delete(row.id)
        if (pending && !pending.added.delete(row)) pending.removed.add(row)
      }
      for (const row of patch) {
        index[row.kind].set(row.id, row)
        pending?.added.add(row)
      }
      rows = patchOrder(rows, removed, patch, compareBoardRows)
    }
    runs.clear()
    outside.clear()
    return rows
  }
  function readChanges(previous?: OutsideRow[]) {
    const snapshot = read()
    const delta = pending && previous === pending.base ? pending : undefined
    pending = { base: snapshot, removed: new Set(), added: new Set() }
    return { snapshot, delta }
  }
  return { changed, read, readChanges, named, invalidate() { rows = undefined } }
}
