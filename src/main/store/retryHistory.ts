import type { DatabaseSync } from 'node:sqlite'
import type { NormalizedEvent } from '../../shared/types'
import { stmt } from './db'
import { USER_EVENTS, USER_MESSAGE } from './runs'

type UserEvent = Extract<NormalizedEvent, { type: 'message' }>

/** The covering (run_id, type, seq) index answers this without touching event payloads. */
export function hasCompletedTurn(db: DatabaseSync, runId: string): boolean {
  return stmt(db, "SELECT 1 FROM events WHERE run_id = ? AND type = 'turn.completed' LIMIT 1").get(runId) !== undefined
}

/** A failed fresh start already carried earlier prompts. Recover from the user message just before that start. */
export function retryUserMessages(db: DatabaseSync, runId: string): UserEvent[] {
  const rows = stmt(db, `
    SELECT payload FROM ${USER_EVENTS}
    WHERE run_id = ?1 AND ${USER_MESSAGE}
      AND seq >= coalesce((
        SELECT seq FROM ${USER_EVENTS}
        WHERE run_id = ?1 AND ${USER_MESSAGE}
          AND seq < (SELECT max(seq) FROM events WHERE run_id = ?1 AND type = 'run.started')
          AND json_extract(payload, '$.automaticCorrection') IS NOT 1
        ORDER BY seq DESC LIMIT 1
      ), 0)
      AND json_extract(payload, '$.automaticCorrection') IS NOT 1
      AND json_extract(payload, '$.requiresFreshInputs') IS NOT 1
    ORDER BY seq`).all(runId) as { payload: string }[]
  return rows.map(({ payload }) => JSON.parse(payload) as UserEvent)
}
