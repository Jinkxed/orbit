import type { HandoffRequest } from '../shared/types'
import type { ShownDecision } from './context/packet'

export const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')

/** Decisions as a preview sends them back: each an id, its text and who made it. */
export const isShownDecisions = (v: unknown): v is ShownDecision[] =>
  Array.isArray(v) &&
  v.every((d) => typeof d?.id === 'string' && typeof d?.text === 'string' && (d?.madeBy === 'chad' || d?.madeBy === 'generated'))

/** A handoff request from the renderer, checked field by field; anything malformed is rejected. */
export function parseHandoffRequest(v: unknown): HandoffRequest {
  const h = v as Partial<HandoffRequest> | null
  const ok =
    typeof h?.fromRunId === 'string' &&
    isStrings(h.removed?.decisionIds) &&
    isStrings(h.removed?.versionIds) &&
    isShownDecisions(h.decisions) &&
    isStrings(h.questionIds) &&
    Array.isArray(h.files) &&
    h.files.every((f) => typeof f?.versionId === 'string' && typeof f?.sha256 === 'string' && typeof f?.changedSince === 'boolean')
  if (!ok) throw new Error('Invalid handoff')
  return {
    fromRunId: h.fromRunId!,
    removed: { decisionIds: h.removed!.decisionIds, versionIds: h.removed!.versionIds },
    decisions: h.decisions!.map((d) => ({ id: d.id, text: d.text, madeBy: d.madeBy })),
    questionIds: [...h.questionIds!],
    files: h.files!.map((f) => ({ versionId: f.versionId, sha256: f.sha256, changedSince: f.changedSince })),
  }
}
