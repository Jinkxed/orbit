import type { DatabaseSync } from 'node:sqlite'
import type { ManagedAttempt, ManagedProject } from '../../shared/managedRuns'
import { runLink } from '../../shared/orbitLinks'
import type { Provider } from '../../shared/types'
import { stmt } from './db'

const HISTORY_LIMIT = 10

export function claimManagedAttempt(
  db: DatabaseSync, agentId: string, folder: string, folderId: string | undefined,
  attempt: Pick<ManagedAttempt, 'id' | 'at' | 'trigger'>,
) {
  stmt(db, `INSERT INTO managed_attempts (id, agent_id, folder, folder_id, at, trigger, outcome)
    VALUES (?, ?, ?, ?, ?, ?, 'starting')`).run(attempt.id, agentId, folder, folderId ?? null, attempt.at, attempt.trigger)
  stmt(db, `DELETE FROM managed_attempts WHERE rowid IN
    (SELECT rowid FROM managed_attempts WHERE agent_id = ? ORDER BY rowid DESC LIMIT -1 OFFSET ?)`)
    .run(agentId, HISTORY_LIMIT)
}

export function attachManagedAttempt(db: DatabaseSync, id: string, runId: string) {
  stmt(db, 'UPDATE managed_attempts SET run_id = ? WHERE id = ?').run(runId, id)
}

export function dispatchManagedAttempt(db: DatabaseSync, id: string, runId: string, seq: number, afterSeq: number) {
  stmt(db, 'UPDATE managed_attempts SET run_id = ?, message_seq = ?, after_seq = ? WHERE id = ?')
    .run(runId, seq, afterSeq, id)
}

export function settleManagedHandoff(db: DatabaseSync, id: string, outcome: 'handed_off' | 'failed' | 'quiet' | 'filtered') {
  // A fast provider can end the turn before its send call returns.
  stmt(db, `UPDATE managed_attempts SET outcome = ?, message_seq = CASE WHEN ? = 'failed' THEN NULL ELSE message_seq END
    WHERE id = ? AND outcome = 'starting'`).run(outcome, outcome, id)
}

type EndEvidence = {
  turnId?: string
  requestId?: string
  replayed?: true
  completedAt?: string
}

/** Settle only the prompt that still owns the turn. Unmatched replay evidence leaves it eligible for a later end. */
export function finishManagedTurn(
  db: DatabaseSync, runId: string, outcome: 'completed' | 'failed' | 'interrupted',
  evidence: EndEvidence = {}, retryRecovery = false,
) {
  const replayedAt = evidence.replayed ? Date.parse(evidence.completedAt ?? '') : undefined
  const untimed = replayedAt !== undefined && !Number.isFinite(replayedAt)
  // A follow-up steered into this turn can be the last prompt recovered. Only a new turn supersedes the attempt.
  const attempts = stmt(db, `SELECT a.id, a.after_seq AS afterSeq,
    msg.at, json_extract(msg.payload, '$.requestId') AS requestId
    FROM managed_attempts a JOIN events msg ON msg.run_id = a.run_id AND msg.seq = a.message_seq
    WHERE a.run_id = ?1 AND a.message_seq IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM events WHERE run_id = a.run_id AND seq > a.message_seq AND type = 'message'
        AND json_extract(payload, '$.role') = 'user' AND json_extract(payload, '$.steer') IS NULL
        AND json_extract(payload, '$.historical') IS NULL
    )`).all(runId) as { id: string; afterSeq: number; at: number; requestId: string | null }[]
  for (const attempt of attempts) {
    const starts = stmt(db, `SELECT json_extract(payload, '$.turnId') AS turnId, json_extract(payload, '$.replayed') AS replayed
      FROM events WHERE run_id = ? AND seq > ? AND type = 'turn.started' ORDER BY seq LIMIT 2`)
      .all(runId, attempt.afterSeq) as { turnId: string | null; replayed: 1 | null }[]
    // A prompt ID survives reattach even if the provider has no end timestamp.
    const samePrompt = evidence.requestId !== undefined && evidence.requestId === attempt.requestId
    if (untimed && !samePrompt) continue
    if (evidence.turnId) {
      // Codex records whole seconds. Only use that precision with the same turn or the exact client prompt ID.
      const sameTurn = starts[0]?.turnId === evidence.turnId && !starts[0].replayed && !stmt(db, `
        SELECT 1 FROM events WHERE run_id = ? AND seq <= ? AND type = 'turn.started'
          AND json_extract(payload, '$.turnId') = ? LIMIT 1`).get(runId, attempt.afterSeq, evidence.turnId)
      if (!samePrompt && !sameTurn) continue
      if (replayedAt !== undefined && replayedAt < Math.floor(attempt.at / 1000) * 1000) continue
    } else {
      if (starts.length > 1 || (replayedAt !== undefined && replayedAt < attempt.at)) continue
    }
    stmt(db, `UPDATE managed_attempts SET outcome = ?,
      message_seq = CASE WHEN ? THEN message_seq ELSE NULL END WHERE id = ?`).run(outcome, retryRecovery ? 1 : 0, attempt.id)
  }
}

export function managedHistory(db: DatabaseSync, agentId: string, preparing: string | undefined, project?: ManagedProject | null): ManagedAttempt[] {
  if (project === null) return []
  const rows = stmt(db, `SELECT a.id, a.at, a.trigger, a.outcome, r.id AS runId, r.provider, r.native_ref AS nativeRef
    FROM managed_attempts a LEFT JOIN runs r ON r.id = a.run_id AND (?2 IS NULL OR r.folder = ?2)
    WHERE a.agent_id = ?1 AND (?2 IS NULL OR (a.folder = ?2 AND a.folder_id = ?3)) ORDER BY a.rowid DESC`)
    .all(agentId, project?.folder ?? null, project?.folderId ?? null) as
    (Omit<ManagedAttempt, 'sessionLink'> & { provider: Provider | null; nativeRef: string | null })[]
  return rows.map(({ provider, nativeRef, outcome, ...row }) => ({
    ...row,
    outcome: outcome === 'starting' && row.id !== preparing ? 'interrupted' : outcome,
    sessionLink: provider ? runLink({ provider, nativeRef }) : null,
  }))
}
