import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { mentioned } from '../shared/attachments'
import { parseFindings, renderOpinion, renderReview, safeFileName, type AnswerFile } from '../shared/compareText'
import { allowedEffort, assertEffort, availableDefault, choiceForModel, findModel, supportsFast } from '../shared/models'
import { runDisplayTitle } from '../shared/runs'
import { COMPARISON_ACTIONS, isProvider } from '../shared/types'
import type { AgentChoice, ArtifactVersion, CompareRequest, CompareTarget, ComparisonKind, OpinionPacket, ReviewPacket, Run } from '../shared/types'
import { safeBlock, safeLine } from '../shared/untrusted'
import { buildOpinionPacket, buildReviewPacket, reviewPacketAndVersion } from './context/compare'
import { FILE_CHANGED, FILE_GONE, shownDecisionsNow } from './context/packet'
import { isShownDecisions } from './handoffRequest'
import { isStrings } from '../shared/guards'
import { comparisonsRoot } from './paths'
import { hasher, runLatestVersions, sha256OrNull, sha256Text, versionsById } from './store/artifacts'
import { comparisonByRequest, comparisonByRunId, saveComparison, type NewComparison } from './store/comparisons'
import { finalAnswer, getRun } from './store/runs'
import { snapshotVersion } from './store/snapshots'
import type { RunSupervisor } from './supervisor'

export interface CompareDeps {
  db: DatabaseSync
  supervisor: Pick<RunSupervisor, 'startRun'>
  jobs: { artifactsSettled(goalId: string): Promise<void> }
}

export const ANSWER_CHANGED = 'The answer changed since the preview. Review again.'
export const QUESTION_CHANGED = 'The question changed since the preview. Review again.'
export const REQUEST_REUSED = 'Request id already used for a different comparison'
const INVALID = 'Invalid comparison'

const comparisonFolder = (runId: string): string => join(comparisonsRoot(), runId)

const isString = (v: unknown): v is string => typeof v === 'string'

/** Whether no id repeats: a request naming one item twice is malformed. */
const distinctIds = (ids: string[]): boolean => new Set(ids).size === ids.length

/** A comparison target from the renderer, checked field by field. */
export function parseTarget(v: unknown): CompareTarget {
  const t = v as Partial<{ kind: string; runId: unknown; versionId: unknown }> | null
  if (t?.kind === 'answer' && isString(t.runId) && t.runId) return { kind: 'answer', runId: t.runId }
  if (t?.kind === 'file' && isString(t.versionId) && t.versionId) return { kind: 'file', versionId: t.versionId }
  throw new Error(INVALID)
}

/** The arguments of an adopt from the renderer: ids non-empty strings, findings non-empty and deduplicated. */
export function parseAdoptArgs(reviewRunId: unknown, findingIds: unknown, requestId: unknown): [string, string[], string] {
  const ok =
    isString(reviewRunId) && reviewRunId.length > 0 &&
    isString(requestId) && requestId.length > 0 &&
    Array.isArray(findingIds) && findingIds.length > 0 && findingIds.every((f) => isString(f) && f.length > 0)
  if (!ok) throw new Error('Invalid adopt')
  return [reviewRunId, [...new Set(findingIds as string[])], requestId]
}

/** A comparison request from the renderer, checked field by field; anything malformed is rejected. */
export function parseCompareRequest(v: unknown): CompareRequest {
  const r = v as Partial<CompareRequest> | null
  const model = findModel(r?.model)
  const shown = r?.shown
  const ok =
    isString(r?.requestId) && r.requestId.length > 0 &&
    (COMPARISON_ACTIONS as readonly unknown[]).includes(r.kind) &&
    isProvider(r.provider) &&
    model !== undefined && model.provider === r.provider &&
    (r.effort === null || isString(r.effort)) &&
    typeof r.fast === 'boolean' &&
    isString(r.note) &&
    isStrings(r.removed?.decisionIds) && isStrings(r.removed?.versionIds) &&
    isShownDecisions(shown?.decisions) &&
    Array.isArray(shown.files) &&
    shown.files.every((f) => isString(f?.versionId) && isString(f?.sha256) && typeof f?.changedSince === 'boolean') &&
    (shown.answerSha256 === null || isString(shown.answerSha256)) &&
    (shown.questionSha256 === null || isString(shown.questionSha256)) &&
    distinctIds(shown.decisions.map((d) => d.id)) &&
    distinctIds(shown.files.map((f) => f.versionId))
  if (!ok) throw new Error(INVALID)
  assertEffort(model.id, r.effort ?? null)
  return {
    requestId: r.requestId!,
    kind: r.kind!,
    target: parseTarget(r.target),
    provider: r.provider!,
    model: model.id,
    effort: r.effort ?? null,
    fast: r.fast!,
    note: r.note!,
    removed: { decisionIds: [...r.removed!.decisionIds], versionIds: [...r.removed!.versionIds] },
    shown: {
      decisions: shown!.decisions.map((d) => ({ id: d.id, text: d.text, madeBy: d.madeBy })),
      files: shown!.files.map((f) => ({ versionId: f.versionId, sha256: f.sha256, changedSince: f.changedSince })),
      answerSha256: shown!.answerSha256 ?? null,
      questionSha256: shown!.questionSha256 ?? null,
    },
  }
}

/** The second-opinion preview: waits for the goal's artifact scans so files the last turn wrote are counted. */
export async function previewOpinion(deps: CompareDeps, goalId: string, runId: string): Promise<OpinionPacket> {
  await deps.jobs.artifactsSettled(goalId)
  return buildOpinionPacket(deps.db, goalId, runId)
}

export async function previewReview(deps: CompareDeps, goalId: string, target: CompareTarget): Promise<ReviewPacket> {
  await deps.jobs.artifactsSettled(goalId)
  return buildReviewPacket(deps.db, goalId, target)
}

/** What a request id was used for: a repeat must ask for the same comparison to get its run. */
interface RequestKey {
  kind: ComparisonKind
  goalId?: string
  target?: CompareTarget
  /** For adopt, the review run. */
  sourceRunId?: string | null
}

/** A comparison's identity: goal, kind and target; for adopt, the review it adopts from. */
function keyOf({ kind, goalId, target, sourceRunId }: RequestKey): string {
  if (kind === 'adopt') return `adopt:${sourceRunId}`
  return `${kind}:${goalId}:${target?.kind === 'answer' ? `answer:${target.runId}` : `file:${target?.versionId}`}`
}

/** Starts not yet committed, by request id: a repeat while the first is pending gets the same run. */
const inFlight = new Map<string, { key: string; run: Promise<Run> }>()

/**
 * Runs `start` once per request id: a repeat of the same comparison (goal, kind and target; for adopt, the review)
 * returns the run the first one started and starts nothing. A request id reused for anything else rejects.
 */
function oncePerRequest(db: DatabaseSync, requestId: string, request: RequestKey, start: () => Promise<Run>): Promise<Run> {
  const key = keyOf(request)
  const done = comparisonByRequest(db, requestId)
  if (done) return keyOf(done) === key ? Promise.resolve(getRun(db, done.runId)!) : Promise.reject(new Error(REQUEST_REUSED))
  const pending = inFlight.get(requestId)
  if (pending) return pending.key === key ? pending.run : Promise.reject(new Error(REQUEST_REUSED))
  const run = start().finally(() => inFlight.delete(requestId))
  inFlight.set(requestId, { key, run })
  return run
}

/** The shown decisions as they are now; a kept one that is gone or differs from what was shown rejects. */
const shownDecisions = (current: OpinionPacket['decisions'], req: CompareRequest): OpinionPacket['decisions'] =>
  shownDecisionsNow(current, req.shown.decisions, req.removed.decisionIds)

/** Copies src to dest and checks the copy is exactly the version: FILE_GONE when src is missing, FILE_CHANGED when it differs. */
async function copyVerified(src: string, dest: string, sha: string): Promise<void> {
  try {
    await copyFile(src, dest)
  } catch {
    throw new Error(FILE_GONE)
  }
  if ((await hasher.file(dest)).sha256 !== sha) throw new Error(FILE_CHANGED)
}

/**
 * Copies each recorded version into dir under its distinct name and returns what was copied. A version whose file
 * no longer holds its bytes is not copied (no partial copy is left) and comes back with name null.
 */
async function copyRecorded(versions: { path: string; sha256: string; changedSince: boolean }[], dir: string): Promise<AnswerFile[]> {
  if (versions.length === 0) return []
  await mkdir(dir)
  const names = distinctNames(versions.map((v) => v.path))
  return Promise.all(
    versions.map(async (v, i): Promise<AnswerFile> => {
      if (v.changedSince) return { path: v.path, name: null, sha256: v.sha256 }
      const dest = join(dir, names[i]!)
      try {
        await copyVerified(v.path, dest, v.sha256)
        return { path: v.path, name: names[i]!, sha256: v.sha256 }
      } catch {
        await rm(dest, { force: true })
        return { path: v.path, name: null, sha256: v.sha256 }
      }
    }),
  )
}

/**
 * Runs independent copies together and waits for all of them, so nothing still writes into a folder a failure is
 * about to remove; the first failure in order is the one thrown.
 */
async function allCopied(copies: Promise<void>[]): Promise<void> {
  const failed = (await Promise.allSettled(copies)).find((r) => r.status === 'rejected')
  if (failed) throw failed.reason
}

/** Distinct sanitized file names for copies into one folder, in order: a taken name gets the lowest free n- prefix. */
function distinctNames(paths: string[]): string[] {
  const used = new Set<string>()
  return paths.map((p) => {
    const base = safeFileName(p)
    let name = base
    for (let n = 2; used.has(name); n++) name = `${n}-${base}`
    used.add(name)
    return name
  })
}

interface Launch extends AgentChoice {
  kind: NewComparison['kind']
  requestId: string
  instruction: string
  /**
   * Chad's own words for it (a review's or second opinion's note): the only text whose `/name` words go with the run
   * (mentioned), never the packet's. Absent: none (an adoption).
   */
  note?: string
  firstMessage: string
  folder: string
  runId?: string
  parentStepId: string
  /** The comparison row, saved in the same transaction as the step. */
  row: Omit<NewComparison, 'stepId' | 'goalId' | 'kind' | 'requestId'>
}

function launch(deps: CompareDeps, goalId: string, l: Launch): Promise<Run> {
  const mentions = mentioned({ text: l.note ?? '', images: [] }).mentions
  return deps.supervisor.startRun(goalId, l.provider, { text: l.instruction, images: [], ...(mentions ? { mentions } : {}) }, {
    action: l.kind,
    model: l.model,
    effort: l.effort,
    fast: l.fast,
    folder: l.folder,
    firstMessage: l.firstMessage,
    parentStepId: l.parentStepId,
    ...(l.runId ? { runId: l.runId } : {}),
    onCreated: (run) => saveComparison(deps.db, { ...l.row, stepId: run.stepId, goalId, kind: l.kind, requestId: l.requestId }),
  })
}

/**
 * Creates a comparison folder, runs `fill` and `start`, and removes the folder when either throws before the run
 * row committed (a committed run keeps its folder, whatever failed after).
 */
async function inFolder(db: DatabaseSync, runId: string, folder: string | null, fill: () => Promise<void>, start: () => Promise<Run>): Promise<Run> {
  try {
    if (folder) await mkdir(folder, { recursive: true })
    await fill()
    return await start()
  } catch (err) {
    if (folder && !getRun(db, runId)) await rm(folder, { recursive: true, force: true })
    throw err
  }
}

async function startOpinion(deps: CompareDeps, goalId: string, req: CompareRequest): Promise<Run> {
  const { db } = deps
  if (req.target.kind !== 'answer' || req.shown.questionSha256 === null) throw new Error(INVALID)
  const base = await buildOpinionPacket(db, goalId, req.target.runId)
  if (sha256Text(base.question) !== req.shown.questionSha256) throw new Error(QUESTION_CHANGED)
  const answered = getRun(db, base.answeredRunId)!
  const answer = finalAnswer(db, answered.id)!
  if (req.shown.answerSha256 !== null && sha256Text(answer.text) !== req.shown.answerSha256) throw new Error(ANSWER_CHANGED)
  const decisions = shownDecisions(base.decisions, req)
  const current = new Map(base.files.map((f) => [f.versionId, f]))
  const files = req.shown.files.flatMap((f) => {
    const c = current.get(f.versionId)
    if (!req.removed.versionIds.includes(f.versionId)) {
      if (!c || c.sha256 !== f.sha256) throw new Error(FILE_GONE)
      // Checked here, not only by the copy: in the answered folder nothing is copied, and the file is read in place.
      if (c.changedSince && !f.changedSince) throw new Error(FILE_CHANGED)
    }
    return c ? [c] : []
  })
  const packet: OpinionPacket = { ...base, decisions, files }

  // Fresh folder: the answered run wrote files, so it runs apart with copies of only the kept files. Otherwise
  // nothing it wrote is on disk, and the opinion keeps the answered run's folder (and its repo).
  const runId = randomUUID()
  const fresh = base.folder === 'fresh'
  const folder = fresh ? comparisonFolder(runId) : answered.folder
  const kept = files.filter((f) => !req.removed.versionIds.includes(f.versionId))
  const names = distinctNames(kept.map((f) => f.path))
  // Each kept file's name in ./sources/, by version.
  const sourceName = new Map(kept.map((f, i) => [f.versionId, names[i]!]))
  const sent: OpinionPacket = fresh
    ? { ...packet, files: packet.files.map((f) => (sourceName.has(f.versionId) ? { ...f, path: `./sources/${sourceName.get(f.versionId)}` } : f)) }
    : packet
  return inFolder(
    db,
    runId,
    fresh ? folder : null,
    async () => {
      if (!fresh) return
      await mkdir(join(folder, 'sources'))
      await allCopied(kept.map((f, i) => copyVerified(f.path, join(folder, 'sources', names[i]!), f.sha256)))
    },
    () =>
      launch(deps, goalId, {
        ...req,
        instruction: req.note.trim() || `Second opinion on ${runDisplayTitle(answered)}`,
        firstMessage: renderOpinion(sent, req.removed, req.note),
        folder,
        runId,
        parentStepId: answered.stepId,
        row: {
          sourceRunId: answered.id,
          target: req.target,
          targetSha256: null,
          snapshotPath: null,
          answerText: answer.text,
          packet: JSON.stringify(packet),
          removed: JSON.stringify(req.removed),
        },
      }),
  )
}

async function startReview(deps: CompareDeps, goalId: string, req: CompareRequest): Promise<Run> {
  const { db } = deps
  const { packet, version } = await reviewPacketAndVersion(db, goalId, req.target)
  const decisions = shownDecisions(packet.decisions, req)
  const runId = randomUUID()
  const folder = comparisonFolder(runId)
  let source: Run
  let label: string
  let snapshot: { path: string; sha256: string } | null = null
  // An answer review gets copies of the files the answered run wrote, so it can read what the answer refers to.
  let recorded: ArtifactVersion[] = []
  let answerFiles: AnswerFile[] = []
  if (packet.file) {
    const file = packet.file
    const shown = req.shown.files.find((f) => f.versionId === file.versionId)
    if (!shown || shown.sha256 !== file.sha256 || !version) throw new Error(FILE_GONE)
    source = getRun(db, version.runId)!
    label = basename(file.path)
    // The reviewer reads the snapshot: later edits to the file never change what was reviewed.
    snapshot = await snapshotVersion(db, goalId, version)
  } else {
    if (req.shown.answerSha256 === null || packet.target.kind !== 'answer') throw new Error(INVALID)
    if (sha256Text(packet.answerText!) !== req.shown.answerSha256) throw new Error(ANSWER_CHANGED)
    source = getRun(db, packet.target.runId)!
    label = runDisplayTitle(source)
    // Each file's last version by the answered run; one a later run edited is listed as changed, never copied.
    recorded = await runLatestVersions(db, goalId, source.id, 'user')
  }
  const sent: ReviewPacket = { ...packet, decisions }
  return inFolder(
    db,
    runId,
    folder,
    async () => {
      answerFiles = await copyRecorded(recorded, join(folder, 'files'))
      if (!snapshot) return
      await mkdir(join(folder, 'reviewed'))
      await copyVerified(snapshot.path, join(folder, 'reviewed', safeFileName(packet.file!.path)), snapshot.sha256)
    },
    () =>
      launch(deps, goalId, {
        ...req,
        instruction: req.note.trim() || `Review of ${label}`,
        firstMessage: renderReview(sent, req.removed, req.note, answerFiles),
        folder,
        runId,
        parentStepId: source.stepId,
        row: {
          sourceRunId: source.id,
          target: req.target,
          targetSha256: snapshot?.sha256 ?? null,
          snapshotPath: snapshot?.path ?? null,
          answerText: packet.answerText,
          packet: JSON.stringify(answerFiles.length ? { ...sent, answerFiles } : sent),
          removed: JSON.stringify(req.removed),
        },
      }),
  )
}

/**
 * The opening of a file adopt: the agent edits the file as it is now and keeps later changes; the snapshot is only
 * the reference for what was reviewed, and the message says whether the current file still matches it.
 */
async function fileAdoptHead(path: string, reviewedSha: string, snapshotPath: string): Promise<string[]> {
  const shown = safeLine(path, 500)
  const now = await sha256OrNull(path)
  const state =
    now === null
      ? `No file can be read at ${shown} now. Do not recreate it from the reviewed version; say that the file is missing.`
      : now === reviewedSha
        ? `The current file has SHA-256 ${now}, the same as the reviewed version.`
        : `The current file has SHA-256 ${now}, which differs from the reviewed version: it changed since the review, so apply each finding to the current text where it still applies.`
  return [
    `Apply these review findings to the current file at ${shown}.`,
    'Edit the file as it is now: keep every change made to it since the review, and never restore or copy the reviewed version over it.',
    `The review looked at the version with SHA-256 ${reviewedSha}. A read-only copy of that version is at ${safeLine(snapshotPath, 500)}. Use it only as the reference for what was reviewed, never as content to write.`,
    state,
  ]
}

/**
 * Starts a second opinion or review as a new step whose parent is the compared run's step. The packet is rebuilt and
 * must still match what the preview showed. A repeated requestId returns the run it started and starts nothing.
 */
export function startComparison(deps: CompareDeps, goalId: string, req: CompareRequest): Promise<Run> {
  return oncePerRequest(deps.db, req.requestId, { goalId, kind: req.kind, target: req.target }, async () => {
    await deps.jobs.artifactsSettled(goalId)
    return req.kind === 'second_opinion' ? startOpinion(deps, goalId, req) : startReview(deps, goalId, req)
  })
}

const FINDING_CAP = 4000
const ANSWER_CAP = 20000

/**
 * Starts one step (action adopt) on the reviewed run's provider, model and folder with only the selected findings of
 * the review's final answer. The review's step is its parent. Same requestId rule as a start.
 */
export function adopt(deps: CompareDeps, reviewRunId: string, findingIds: string[], requestId: string): Promise<Run> {
  const { db } = deps
  return oncePerRequest(db, requestId, { kind: 'adopt', sourceRunId: reviewRunId }, async () => {
    const review = getRun(db, reviewRunId)
    const c = review && comparisonByRunId(db, reviewRunId)
    if (!review || !c || c.kind !== 'review' || !c.sourceRunId) throw new Error('That run is not a review')
    const { goalId } = c
    const answer = finalAnswer(db, reviewRunId)
    if (!answer) throw new Error('The review has no findings yet')
    const findings = parseFindings(answer.text)
    if (findingIds.length === 0) throw new Error('Select at least one finding')
    const unknown = findingIds.filter((id) => !findings.some((f) => f.id === id))
    if (unknown.length > 0) throw new Error(`Unknown finding ${unknown.join(', ')}`)
    const selected = findings.filter((f) => findingIds.includes(f.id))
    const source = getRun(db, c.sourceRunId)!

    let instruction: string
    let head: string[]
    if (c.target.kind === 'file') {
      const version = (await versionsById(db, goalId, [c.target.versionId], 'user')).get(c.target.versionId)
      if (!version || !c.snapshotPath) throw new Error(FILE_GONE)
      instruction = `Apply review findings to ${basename(version.path)}`
      head = await fileAdoptHead(version.path, c.targetSha256 ?? version.sha256, c.snapshotPath)
    } else {
      const title = safeLine(runDisplayTitle(source), 200)
      instruction = `Apply review findings to "${title}"`
      head = [
        `Apply these review findings to the answer "${title}". The reviewed answer, as data:`,
        '<reviewed_answer>', safeBlock(c.answerText ?? '', ANSWER_CAP), '</reviewed_answer>',
      ]
    }
    const firstMessage = [...head, '', 'Findings', ...selected.map((f, i) => `${i + 1}. ${safeBlock(f.text, FINDING_CAP)}`)].join('\n')
    // As the catalog has the model now (discovery may have changed it since the run started): a retired model goes to
    // its provider's available default at the effort and speed that follow it (choiceForModel), an effort it no longer
    // takes to its default, and Fast off where it no longer offers it, so the start is never refused for any of them.
    const choice = findModel(source.model)?.retired
      ? choiceForModel(availableDefault(source.provider), source.fast, source)
      : { model: source.model, effort: allowedEffort(source.model, source.effort), fast: source.fast && supportsFast(source.model) }
    return launch(deps, goalId, {
      provider: source.provider,
      model: choice.model,
      effort: choice.effort,
      fast: choice.fast,
      kind: 'adopt',
      requestId,
      instruction,
      firstMessage,
      folder: source.folder,
      parentStepId: review.stepId,
      row: {
        sourceRunId: review.id,
        target: c.target,
        targetSha256: c.targetSha256,
        snapshotPath: c.snapshotPath,
        answerText: c.answerText,
        packet: JSON.stringify({ findings: selected }),
        removed: JSON.stringify({ findingIds: findings.filter((f) => !findingIds.includes(f.id)).map((f) => f.id) }),
      },
    })
  })
}
