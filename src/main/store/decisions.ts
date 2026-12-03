import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Decision, DecisionEvidence } from '../../shared/types'
import { isEvidenceUrl } from '../../shared/urls'
import { iso, stmt, transaction } from './db'

interface DecisionRow {
  id: string
  goal_id: string
  text: string
  state: string
  made_by: string
  source_run_id: string | null
  evidence: string
  source: string | null
  created_at: number
  updated_at: number
}

const toDecision = (r: DecisionRow): Decision => ({
  id: r.id,
  goalId: r.goal_id,
  text: r.text,
  state: r.state as Decision['state'],
  madeBy: r.made_by as Decision['madeBy'],
  sourceRunId: r.source_run_id,
  evidence: JSON.parse(r.evidence) as DecisionEvidence[],
  source: r.source === 'lookup' ? 'lookup' : null,
  createdAt: iso(r.created_at) as string,
  updatedAt: iso(r.updated_at) as string,
})

/** Same decision text, ignoring case and surrounding or repeated whitespace. */
const normalized = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase()

function get(db: DatabaseSync, id: string): Decision {
  const row = stmt(db, 'SELECT * FROM decisions WHERE id = ?').get(id) as unknown as DecisionRow | undefined
  if (!row) throw new Error(`Unknown decision ${id}`)
  return toDecision(row)
}

function insert(
  db: DatabaseSync,
  d: {
    goalId: string
    text: string
    state: Decision['state']
    madeBy: Decision['madeBy']
    runId: string | null
    evidence: DecisionEvidence[]
    source?: Decision['source']
  },
): Decision {
  const id = randomUUID()
  const now = Date.now()
  stmt(
    db,
    `INSERT INTO decisions (id, goal_id, text, state, made_by, source_run_id, evidence, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, d.goalId, d.text.trim(), d.state, d.madeBy, d.runId, JSON.stringify(d.evidence), d.source ?? null, now, now)
  return get(db, id)
}

/**
 * A generated decision candidate from a run. Returns null, adding nothing, when the goal already has a decision
 * with the same text in any state: a dismissed candidate is never proposed again, and a repeat is not a new one.
 * Only evidence links on the connectors' own hosts are stored, whatever the caller passed (isEvidenceUrl).
 */
export function addCandidate(
  db: DatabaseSync,
  c: { goalId: string; runId: string; text: string; evidence: DecisionEvidence[]; source?: Decision['source'] },
): Decision | null {
  return transaction(db, () => {
    const texts = stmt(db, 'SELECT text FROM decisions WHERE goal_id = ?').all(c.goalId) as { text: string }[]
    const key = normalized(c.text)
    if (texts.some((t) => normalized(t.text) === key)) return null
    const evidence = c.evidence.filter((e) => isEvidenceUrl(e.url))
    return insert(db, { goalId: c.goalId, text: c.text, state: 'candidate', madeBy: 'generated', runId: c.runId, evidence, source: c.source })
  })
}

/** A decision Chad recorded himself: confirmed and his. */
export function addOwn(db: DatabaseSync, goalId: string, text: string): Decision {
  return insert(db, { goalId, text, state: 'confirmed', madeBy: 'chad', runId: null, evidence: [] })
}

/** Confirms a decision, optionally with edited text. A confirmed decision is Chad's, edited or not. */
export function confirm(db: DatabaseSync, id: string, text?: string): Decision {
  return transaction(db, () => {
    const current = get(db, id)
    const edited = text !== undefined && text.trim() !== current.text
    stmt(db, "UPDATE decisions SET state = 'confirmed', text = ?, made_by = 'chad', updated_at = ? WHERE id = ?").run(
      edited ? text.trim() : current.text,
      Date.now(),
      id,
    )
    return get(db, id)
  })
}

/**
 * Soft delete: a dismissed decision stays stored, is hidden from the goal, and blocks the same candidate later.
 * Returns the decision's goal id.
 */
export function dismiss(db: DatabaseSync, id: string): string {
  const res = stmt(db, "UPDATE decisions SET state = 'dismissed', updated_at = ? WHERE id = ?").run(Date.now(), id)
  if (Number(res.changes) !== 1) throw new Error(`Unknown decision ${id}`)
  return get(db, id).goalId
}

/** The goal's confirmed decisions, then its open candidates, each oldest first. Dismissed ones are left out. */
export function listForGoal(db: DatabaseSync, goalId: string): Decision[] {
  const rows = stmt(
    db,
    `SELECT * FROM decisions WHERE goal_id = ? AND state != 'dismissed'
     ORDER BY CASE state WHEN 'confirmed' THEN 0 ELSE 1 END, created_at, rowid`,
  ).all(goalId) as unknown as DecisionRow[]
  return rows.map(toDecision)
}
