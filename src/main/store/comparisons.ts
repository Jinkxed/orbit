import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Comparison, ComparisonKind, CompareTarget } from '../../shared/types'
import { iso, stmt, transaction } from './db'

/** What a comparison is saved with; packet and removed are stored as given (JSON text). */
export interface NewComparison {
  stepId: string
  goalId: string
  kind: ComparisonKind
  sourceRunId: string | null
  target: CompareTarget
  targetSha256: string | null
  snapshotPath: string | null
  answerText: string | null
  packet: string
  removed: string
  requestId: string
}

interface ComparisonRow {
  id: string
  goal_id: string
  step_id: string
  run_id: string
  kind: ComparisonKind
  source_run_id: string | null
  target_kind: 'answer' | 'file'
  target_run_id: string | null
  target_version_id: string | null
  target_sha256: string | null
  snapshot_path: string | null
  answer_text: string | null
  target_path: string | null
  created_at: number
}

// The run is the step's first: a comparison step starts with exactly one.
const SELECT = `SELECT c.id, c.goal_id, c.step_id, r.id AS run_id, c.kind, c.source_run_id, c.target_kind, c.target_run_id,
  c.target_version_id, c.target_sha256, c.snapshot_path, c.answer_text, a.path AS target_path, c.created_at
  FROM comparisons c JOIN runs r ON r.step_id = c.step_id
  AND r.rowid = (SELECT MIN(r2.rowid) FROM runs r2 WHERE r2.step_id = c.step_id)
  LEFT JOIN artifact_versions v ON v.id = c.target_version_id
  LEFT JOIN artifacts a ON a.id = v.artifact_id AND a.goal_id = c.goal_id`

const toComparison = (r: ComparisonRow): Comparison => ({
  id: r.id,
  goalId: r.goal_id,
  stepId: r.step_id,
  runId: r.run_id,
  kind: r.kind,
  sourceRunId: r.source_run_id,
  target: r.target_kind === 'answer' ? { kind: 'answer', runId: r.target_run_id as string } : { kind: 'file', versionId: r.target_version_id as string },
  targetSha256: r.target_sha256,
  snapshotPath: r.snapshot_path,
  answerText: r.answer_text,
  targetPath: r.target_path,
  createdAt: iso(r.created_at) as string,
})

/**
 * Records a comparison for a step that already has its run. Throws on a repeated request id or step, or a step with
 * no run; a throw leaves no row (inside a caller's transaction, it rolls that back too).
 */
export function saveComparison(db: DatabaseSync, c: NewComparison): Comparison {
  return transaction(db, () => {
    const id = randomUUID()
    stmt(
      db,
      `INSERT INTO comparisons (id, step_id, goal_id, kind, source_run_id, target_kind, target_run_id, target_version_id,
         target_sha256, snapshot_path, answer_text, packet, removed, request_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, c.stepId, c.goalId, c.kind, c.sourceRunId, c.target.kind,
      c.target.kind === 'answer' ? c.target.runId : null,
      c.target.kind === 'file' ? c.target.versionId : null,
      c.targetSha256, c.snapshotPath, c.answerText, c.packet, c.removed, c.requestId, Date.now(),
    )
    const row = stmt(db, `${SELECT} WHERE c.id = ?`).get(id) as unknown as ComparisonRow | undefined
    if (!row) throw new Error(`Comparison step ${c.stepId} has no run`)
    return toComparison(row)
  })
}

/** The comparison started with this client request id, or null: a repeat returns it instead of starting again. */
export function comparisonByRequest(db: DatabaseSync, requestId: string): Comparison | null {
  const row = stmt(db, `${SELECT} WHERE c.request_id = ?`).get(requestId) as unknown as ComparisonRow | undefined
  return row ? toComparison(row) : null
}

/** The comparison a run performs (the first run of its step), or null when the run is not a comparison's. */
export function comparisonByRunId(db: DatabaseSync, runId: string): Comparison | null {
  const row = stmt(db, `${SELECT} WHERE r.id = ?`).get(runId) as unknown as ComparisonRow | undefined
  return row ? toComparison(row) : null
}

/** The goal's comparisons, oldest first. */
export function listComparisons(db: DatabaseSync, goalId: string): Comparison[] {
  const rows = stmt(db, `${SELECT} WHERE c.goal_id = ? ORDER BY c.created_at, c.rowid`).all(goalId) as unknown as ComparisonRow[]
  return rows.map(toComparison)
}

/** One comparison by its id, or null. */
export function getComparison(db: DatabaseSync, id: string): Comparison | null {
  const row = stmt(db, `${SELECT} WHERE c.id = ?`).get(id) as unknown as ComparisonRow | undefined
  return row ? toComparison(row) : null
}
