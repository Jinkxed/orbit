import type { DatabaseSync } from 'node:sqlite'
import { sessionKey } from '../../shared/thread'
import type { ChangeEvent, Provider } from '../../shared/types'
import { refsOfSession } from '../store/runs'

/** The thread-view keys a provider session shows under: its outside row awaiting filing, and each of its runs. */
function keysOf(db: DatabaseSync, provider: Provider, sessionId: string): string[] {
  const refs = refsOfSession(db, provider, sessionId)
  return [...refs.outside.map((id) => sessionKey({ type: 'outside', id })), ...refs.runs.map((r) => sessionKey({ type: 'run', id: r.id }))]
}

/** Whether a provider session is open in the thread view now (`watching` says whether a thread key is watched). */
export function shownInThread(db: DatabaseSync, watching: (key: string) => boolean, provider: Provider, sessionId: string): boolean {
  return keysOf(db, provider, sessionId).some(watching)
}

/**
 * What to broadcast when one session's open approvals change: a targeted thread event per view it shows under, and
 * one board event for the list its card is on: its outside row, or the board's runs. A run kept in a goal from before
 * goals were removed (a second opinion or review) is on no list, so it tells only its goal. `unlisted`: Orbit has no row
 * or run for it yet, so the caller scans for it.
 */
export function approvalEvents(db: DatabaseSync, provider: Provider, sessionId: string): { events: ChangeEvent[]; unlisted: boolean } {
  const refs = refsOfSession(db, provider, sessionId)
  const events: ChangeEvent[] = keysOf(db, provider, sessionId).map((key) => ({ kind: 'thread', key }))
  const goalRun = refs.runs.find((r) => r.goalId !== null)
  if (refs.outside.length > 0) events.push({ kind: 'outside' })
  else if (refs.runs.some((r) => r.goalId === null)) events.push({ kind: 'sessions' })
  else if (goalRun) events.push({ kind: 'goals', goalId: goalRun.goalId! })
  return { events, unlisted: refs.outside.length === 0 && refs.runs.length === 0 }
}
