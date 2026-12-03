import type { DatabaseSync } from 'node:sqlite'
import { describePending } from '../../shared/pendingPrompt'
import type { ArtifactVersion, Decision, HandoffPacket, HandoffRequest, Run } from '../../shared/types'
import { currentVersions, versionsById } from '../store/artifacts'
import { stmt } from '../store/db'
import { listForGoal } from '../store/decisions'
import { getGoalMeta } from '../store/goals'
import { getRun, listPendingForGoal } from '../store/runs'

function goalHeader(db: DatabaseSync, goalId: string): { title: string; firstInstruction: string | null } {
  const goal = getGoalMeta(db, goalId)
  if (!goal) throw new Error(`Unknown goal ${goalId}`)
  const step = stmt(db, 'SELECT instruction FROM steps WHERE goal_id = ? ORDER BY created_at, rowid LIMIT 1').get(goalId) as
    | { instruction: string }
    | undefined
  return { title: goal.title, firstInstruction: step?.instruction ?? null }
}

/** The run a handoff of this goal starts from; throws when it is not one of the goal's runs. */
export function sourceRun(db: DatabaseSync, goalId: string, runId: string): Run {
  const source = getRun(db, runId)
  if (!source || source.goalId !== goalId) throw new Error('The run to hand off from is not a run of this goal')
  return source
}

/** A file version as a packet carries it. */
export const packetFile = (v: ArtifactVersion): HandoffPacket['files'][number] => ({
  versionId: v.id, path: v.path, sha256: v.sha256, changedSince: v.changedSince,
})

/** The objective and decisions every packet carries (confirmed decisions and open candidates, never dismissed). */
export function packetRecord(db: DatabaseSync, goalId: string): {
  objective: string
  decisions: HandoffPacket['decisions']
  /** The decision rows behind `decisions`, in the same order, for what the packet leaves out (such as their source run). */
  rows: Decision[]
} {
  const { title, firstInstruction } = goalHeader(db, goalId)
  const rows = listForGoal(db, goalId)
  return {
    objective: firstInstruction ? `${title}: ${firstInstruction}` : title,
    decisions: rows.map((d) => ({ id: d.id, text: d.text, madeBy: d.madeBy, source: d.source })),
    rows,
  }
}

/**
 * Everything a handoff carries, read from one goal's own rows only: its confirmed decisions and open candidates
 * (never dismissed), its open questions, and the latest version of each of its files.
 */
export async function buildPacket(db: DatabaseSync, goalId: string, fromRunId: string): Promise<HandoffPacket> {
  const { objective, decisions } = packetRecord(db, goalId)
  const questions = listPendingForGoal(db, goalId)
    .filter((p) => p.kind === 'question' && p.state === 'open')
    .flatMap((p) => {
      const view = describePending(p)
      return view.kind === 'question' ? view.questions.map((q, i) => ({ id: `${p.id}:${i}`, text: q.text })) : []
    })
  return {
    goalId,
    objective,
    decisions,
    openQuestions: questions,
    files: (await currentVersions(db, goalId, 'user')).map(packetFile),
    fromRunId,
  }
}

/**
 * The packet for the preview of a handoff from `fromRunId`. Waits for the goal's artifact scans in flight first, so
 * files the last turn wrote are in it. The instruction is not in it: the composer holds it.
 */
export async function previewHandoff(
  db: DatabaseSync,
  goalId: string,
  fromRunId: string,
  jobs: { artifactsSettled(goalId: string): Promise<void> },
): Promise<HandoffPacket> {
  sourceRun(db, goalId, fromRunId)
  await jobs.artifactsSettled(goalId)
  return buildPacket(db, goalId, fromRunId)
}

export const FILE_GONE = 'A file in the preview no longer exists. Review again.'
export const FILE_CHANGED = 'A file changed since the preview. Review again.'
export const DECISION_CHANGED = 'A decision changed since the preview. Review again.'

/** A decision as a preview showed it. */
export type ShownDecision = Pick<Decision, 'id' | 'text' | 'madeBy'>

/**
 * The shown decisions as they are now, in shown order, removed ones included when they still exist. A kept one (not
 * in removedIds) that is gone, or whose text or maker differs from what was shown, rejects with DECISION_CHANGED.
 */
export function shownDecisionsNow<D extends ShownDecision>(current: D[], shown: ShownDecision[], removedIds: string[]): D[] {
  const now = new Map(current.map((d) => [d.id, d]))
  return shown.flatMap((d) => {
    const c = now.get(d.id)
    if (!removedIds.includes(d.id) && (!c || c.text !== d.text || c.madeBy !== d.madeBy)) throw new Error(DECISION_CHANGED)
    return c ? [c] : []
  })
}

/**
 * The packet Chad previewed, rebuilt for sending with exactly what he saw: only the decisions, questions and file
 * versions the preview showed, never anything that appeared since. A kept decision that was dismissed, edited or
 * confirmed since, a kept file version that is gone (or not this goal's), and a file shown clean that has changed on
 * disk all reject the send. Items Chad removed are not checked: they are not sent.
 */
export async function packetForSend(db: DatabaseSync, goalId: string, shown: HandoffRequest): Promise<HandoffPacket> {
  const packet = await buildPacket(db, goalId, shown.fromRunId)
  const kept = (ids: string[], id: string) => !ids.includes(id)

  const decisions = shownDecisionsNow(packet.decisions, shown.decisions, shown.removed.decisionIds)

  const questions = new Set(shown.questionIds)
  const openQuestions = packet.openQuestions.filter((q) => questions.has(q.id))

  const found = await versionsById(db, goalId, shown.files.map((f) => f.versionId), 'user')
  const files = shown.files.flatMap((f) => {
    const v = found.get(f.versionId)
    if (kept(shown.removed.versionIds, f.versionId)) {
      if (!v || v.sha256 !== f.sha256) throw new Error(FILE_GONE)
      if (v.changedSince && !f.changedSince) throw new Error(FILE_CHANGED)
    }
    return v ? [packetFile(v)] : []
  })
  return { ...packet, decisions, openQuestions, files }
}
