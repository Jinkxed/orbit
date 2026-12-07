import type { DatabaseSync } from 'node:sqlite'
import type { ArtifactVersion, CompareTarget, OpinionPacket, ReviewPacket } from '../../shared/types'
import { currentVersions, runRecordedVersions, versionsById } from '../store/artifacts'
import { finalAnswer, getRun, lastUserMessage, listEventsForRun, runInstruction, WRITE_EVENTS } from '../store/runs'
import { FILE_GONE, packetFile, packetRecord, sourceRun } from './packet'

/**
 * What a run was asked, as of a bound: the last user message at or before it (for a handoff run, only the
 * instruction part, never the packet). Falls back to the step instruction.
 */
const askedOf = (db: DatabaseSync, runId: string, bound: { uptoSeq?: number; uptoAt?: number }): string =>
  lastUserMessage(db, runId, bound) ?? runInstruction(db, runId) ?? ''

/** The question a run answered: what it was asked before its final answer. */
const questionFor = (db: DatabaseSync, runId: string, answerSeq: number): string => askedOf(db, runId, { uptoSeq: answerSeq - 1 })

/**
 * Tools that only read. Any other tool (a shell or command, apply_patch, a file change, an MCP or dynamic tool, a
 * subagent, anything unknown) may have written files the artifact scan never recorded.
 */
const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead', 'WebFetch', 'WebSearch', 'web search', 'TodoWrite'])

/**
 * Whether nothing the run wrote can be on disk: it recorded no file versions, used no tool that can write (any tool
 * event with paths, any tool not known to only read), and its file walk was not truncated. When unsure, false.
 */
function wroteNothing(db: DatabaseSync, runId: string): boolean {
  if (runRecordedVersions(db, runId) || getRun(db, runId)?.filesTruncated !== false) return false
  // A subagent's files.written is a write, whatever the run's own calls did.
  return listEventsForRun(db, runId, { type: WRITE_EVENTS }).every(
    (e) => e.type === 'tool.started' && !e.paths?.length && READ_ONLY_TOOLS.has(e.name),
  )
}

/**
 * What a second opinion on `runId`'s answer carries: the goal's decisions and files minus everything that run
 * produced (decisions it sourced, file versions it recorded), and never its answer. Throws when the run is not the
 * goal's or has no final answer.
 */
export async function buildOpinionPacket(db: DatabaseSync, goalId: string, runId: string): Promise<OpinionPacket> {
  sourceRun(db, goalId, runId)
  const answer = finalAnswer(db, runId)
  if (!answer) throw new Error('That run has no final answer to get a second opinion on')
  const record = packetRecord(db, goalId)
  const fromRun = new Set(record.rows.filter((d) => d.sourceRunId === runId).map((d) => d.id))
  const decisions = record.decisions.filter((d) => !fromRun.has(d.id))
  const versions = await currentVersions(db, goalId, 'user')
  const files = versions.filter((v) => v.runId !== runId)
  return {
    goalId,
    answeredRunId: runId,
    objective: record.objective,
    question: questionFor(db, runId, answer.seq),
    decisions,
    files: files.map(packetFile),
    withheld: { answer: true, decisions: record.decisions.length - decisions.length, files: versions.length - files.length },
    folder: wroteNothing(db, runId) ? 'answered' : 'fresh',
  }
}

/**
 * A review packet plus, for a file target, the version under review (as resolved for the packet, so a start need not
 * look it up again).
 */
export async function reviewPacketAndVersion(
  db: DatabaseSync,
  goalId: string,
  target: CompareTarget,
): Promise<{ packet: ReviewPacket; version: ArtifactVersion | null }> {
  if (target.kind === 'answer') {
    sourceRun(db, goalId, target.runId)
    const answer = finalAnswer(db, target.runId)
    if (!answer) throw new Error('That run has no final answer to review')
    const { objective, decisions } = packetRecord(db, goalId)
    const packet: ReviewPacket = {
      goalId, target, objective, requirement: questionFor(db, target.runId, answer.seq),
      decisions, answerText: answer.text, file: null,
    }
    return { packet, version: null }
  }
  const v = (await versionsById(db, goalId, [target.versionId], 'user')).get(target.versionId)
  if (!v) throw new Error(FILE_GONE)
  const { objective, decisions } = packetRecord(db, goalId)
  const packet: ReviewPacket = {
    // What the run was asked in the turn that recorded this version, not only its first instruction.
    goalId, target, objective, requirement: askedOf(db, v.runId, { uptoAt: Date.parse(v.recordedAt) }),
    decisions, answerText: null, file: { versionId: v.id, path: v.path, sha256: v.sha256 },
  }
  return { packet, version: v }
}

/**
 * What a review of `target` carries: the answer text as stored, or the file version's path and hash, with what it
 * was asked to do. Throws when the run or version is not the goal's, or the run has no final answer.
 */
export async function buildReviewPacket(db: DatabaseSync, goalId: string, target: CompareTarget): Promise<ReviewPacket> {
  return (await reviewPacketAndVersion(db, goalId, target)).packet
}
