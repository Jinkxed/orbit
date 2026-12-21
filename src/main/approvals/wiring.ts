import type { DatabaseSync } from 'node:sqlite'
import { sessionKey } from '../../shared/thread'
import type { ChangeEvent, Provider } from '../../shared/types'
import { refsOfSession } from '../store/runs'

/** The thread-view keys a provider session shows under: its outside row awaiting filing, and each of its runs. */
function keysOf(refs: ReturnType<typeof refsOfSession>): string[] {
  return [...refs.outside.map((id) => sessionKey({ type: 'outside', id })), ...refs.runs.map((id) => sessionKey({ type: 'run', id }))]
}

/** Whether a provider session is open in the thread view now (`watching` says whether a thread key is watched). */
export function shownInThread(db: DatabaseSync, watching: (key: string) => boolean, provider: Provider, sessionId: string): boolean {
  return keysOf(refsOfSession(db, provider, sessionId)).some(watching)
}

/**
 * What to broadcast when one session's open approvals change: a targeted thread event per view it shows under, and
 * one board event per affected list. `unlisted`: Orbit has no row or run
 * for it yet, so the caller scans for it.
 */
export function approvalEvents(db: DatabaseSync, provider: Provider, sessionId: string): { events: ChangeEvent[]; unlisted: boolean } {
  const refs = refsOfSession(db, provider, sessionId)
  const events: ChangeEvent[] = keysOf(refs).map((key) => ({ kind: 'thread', key }))
  if (refs.outside.length > 0) events.push({ kind: 'outside', listOnly: true, outsideIds: refs.outside })
  if (refs.runs.length > 0) events.push({ kind: 'sessions', runIds: refs.runs })
  return { events, unlisted: refs.outside.length === 0 && refs.runs.length === 0 }
}
