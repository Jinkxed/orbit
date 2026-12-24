import type { DatabaseSync } from 'node:sqlite'
import type { ManagedAttempt, ManagedProject } from '../../shared/managedRuns'
import { runLink } from '../../shared/orbitLinks'
import type { Provider } from '../../shared/types'
import { sessionRefKey } from '../../shared/board'
import { managedTurn } from './agentTurns'
import { costOfSession } from './costs'
import { afterCommit, stmt } from './sqlite'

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

/** Called inside the transaction that creates the run, before its first board change. */
export function recordManagedStart(db: DatabaseSync, id: string, runId: string) {
  stmt(db, 'UPDATE runs SET started_by_managed_agent = 1 WHERE id = ?').run(runId)
  attachManagedAttempt(db, id, runId)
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
  onSettled: ((agentId: string, runId: string) => void) | undefined, evidence: EndEvidence = {}, retryRecovery = false,
) {
  const replayedAt = evidence.replayed ? Date.parse(evidence.completedAt ?? '') : undefined
  const untimed = replayedAt !== undefined && !Number.isFinite(replayedAt)
  // A follow-up steered into this turn can be the last prompt recovered. Only a new turn supersedes the attempt.
  const attempts = stmt(db, `SELECT a.id, a.agent_id AS agentId, a.after_seq AS afterSeq,
    msg.at, json_extract(msg.payload, '$.requestId') AS requestId
    FROM managed_attempts a JOIN events msg ON msg.run_id = a.run_id AND msg.seq = a.message_seq
    WHERE a.run_id = ?1 AND a.message_seq IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM events WHERE run_id = a.run_id AND seq > a.message_seq AND type = 'message'
        AND json_extract(payload, '$.role') = 'user' AND json_extract(payload, '$.steer') IS NULL
        AND json_extract(payload, '$.historical') IS NULL
    )`).all(runId) as { id: string; agentId: string; afterSeq: number; at: number; requestId: string | null }[]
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
    if (onSettled) afterCommit(db, () => onSettled(attempt.agentId, runId))
  }
}

type HistoryRow = Omit<ManagedAttempt, 'sessionLink'> & {
  provider: Provider | null
  nativeRef: string | null
  afterSeq?: number | null
  notDispatched?: number
}

function historyRows(db: DatabaseSync, agentId: string, project?: ManagedProject | null, portfolio = false): HistoryRow[] {
  if (project === null) return []
  return stmt(db, `SELECT a.id, a.at, a.trigger, a.outcome, r.id AS runId, r.provider, r.native_ref AS nativeRef
    ${portfolio ? ', a.after_seq IS NULL AS notDispatched, CASE WHEN a.folder = r.folder THEN a.after_seq END AS afterSeq' : ''}
    FROM managed_attempts a LEFT JOIN runs r ON r.id = a.run_id AND (?2 IS NULL OR r.folder = ?2)
    WHERE a.agent_id = ?1 AND (?2 IS NULL OR (a.folder = ?2 AND a.folder_id = ?3)) ORDER BY a.rowid DESC LIMIT ?4`)
    .all(agentId, project?.folder ?? null, project?.folderId ?? null, HISTORY_LIMIT) as HistoryRow[]
}

function attempt({ id, at, trigger, runId, provider, nativeRef, outcome }: HistoryRow, preparing: string | undefined): ManagedAttempt {
  return {
    id, at, trigger, runId,
    outcome: outcome === 'starting' && id !== preparing ? 'interrupted' : outcome,
    sessionLink: provider ? runLink({ provider, nativeRef }) : null,
  }
}

export function managedHistory(db: DatabaseSync, agentId: string, preparing: string | undefined, project?: ManagedProject | null): ManagedAttempt[] {
  return historyRows(db, agentId, project).map(row => attempt(row, preparing))
}

export function managedPortfolioHistory(db: DatabaseSync, agentId: string, preparing: string | undefined, metrics = true) {
  return historyRows(db, agentId, undefined, true).map(row => {
    const { afterSeq, runId, provider, nativeRef } = row
    const turn = metrics && row.outcome === 'completed' && afterSeq != null && runId && provider && nativeRef
      ? managedTurn(db, runId, afterSeq, provider, nativeRef) : null
    return {
      ...attempt(row, preparing),
      // A busy conversation can be linked before it refuses a new check.
      ...(row.notDispatched ? { notDispatched: true as const } : {}),
      activeMs: turn?.activeMs ?? null,
      costUsd: turn && afterSeq === 1 && runId && provider && nativeRef
        ? singleAttemptCost(db, runId, provider, nativeRef, turn) : null,
    }
  })
}

/** Usage is session-wide. Only a fresh session with complete evidence of exactly this one turn can supply its cost. */
function singleAttemptCost(
  db: DatabaseSync, runId: string, provider: Provider, nativeRef: string,
  turn: NonNullable<ReturnType<typeof managedTurn>>,
): number | null {
  const coverage = stmt(db, `SELECT marks.activity, prompt.at AS promptAt
    FROM runs r JOIN agent_turn_reads marks ON marks.provider = r.provider AND marks.native_ref = r.native_ref
    JOIN events prompt ON prompt.run_id = r.id AND prompt.seq = 1 AND prompt.type = 'message'
    LEFT JOIN external_sessions es ON es.provider = r.provider AND es.native_ref = r.native_ref
    WHERE r.id = ?1 AND r.origin = 'orbit' AND marks.partial = 0 AND marks.read_since <= r.started_at
      AND marks.activity >= max(r.last_event_at, coalesce(es.last_activity_at, 0), coalesce(es.record_activity_at, 0))
      AND json_extract(prompt.payload,'$.role') = 'user' AND json_extract(prompt.payload,'$.requiresFreshInputs') = 1
      AND json_extract(prompt.payload,'$.forkedFrom') IS NULL
      AND NOT EXISTS (SELECT 1 FROM runs other WHERE other.provider = r.provider AND other.native_ref = r.native_ref AND other.id != r.id)
      AND NOT EXISTS (SELECT 1 FROM events WHERE run_id = r.id AND type = 'message' AND seq > 1 AND seq < ?2
        AND json_extract(payload,'$.role') = 'user' AND json_extract(payload,'$.historical') IS NULL)
      AND NOT EXISTS (SELECT 1 FROM events WHERE run_id = r.id AND type = 'message' AND seq > ?2)
      AND NOT EXISTS (SELECT 1 FROM events WHERE run_id = r.id AND type = 'turn.started' AND seq > ?2)`)
    .get(runId, turn.endSeq) as { activity: number; promptAt: number } | undefined
  if (!coverage) return null
  const turns = stmt(db, `SELECT started_at AS start, ended_at AS end, turn_key AS turnId,
    json_extract(timing, '$.partial') AS partial FROM agent_turns
    WHERE provider = ? AND native_ref = ? ORDER BY started_at, turn_key LIMIT 2`)
    .all(provider, nativeRef) as { start: number; end: number | null; turnId: string; partial: number | null }[]
  const record = turns[0]
  if (turns.length !== 1 || !record || record.partial || record.end === null ||
    (turn.turnId ? record.turnId !== turn.turnId : record.start < coverage.promptAt || record.start > turn.end)) return null
  if (stmt(db, `SELECT 1 FROM usage_scans WHERE provider = ? AND native_ref = ?
    AND (scanned_at < ? OR scanned_to = 0 OR path = '') LIMIT 1`).get(provider, nativeRef, Math.max(coverage.activity, record.end))) return null
  const cost = costOfSession(db, provider, nativeRef).get(sessionRefKey(provider, nativeRef))
  return cost && !cost.partial && !cost.unpriced.length && !cost.billedBy?.length && cost.usd > 0 ? cost.usd : null
}
