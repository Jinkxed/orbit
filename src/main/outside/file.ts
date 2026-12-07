import type { DatabaseSync } from 'node:sqlite'
import { sessionCardKey, sessionRefKey } from '../../shared/board'
import type { SessionCost } from '../../shared/cost'
import { errorMessage } from '../../shared/errors'
import { isObserved, LAST_TURN, outsideLine, UNKNOWN_MODEL } from '../../shared/outside'
import { runDisplayTitle } from '../../shared/runs'
import { isActive, needsYouReason } from '../../shared/status'
import type { GitProgress } from '../../shared/git'
import { oneLine } from '../../shared/text'
import { sessionStep, timedStep } from '../../shared/thread'
import type { LinearTicket } from '../../shared/tickets'
import type { NeedsYouReason, OutsideRow, Provider, Run, RunOutside, SessionStep } from '../../shared/types'
import { cap } from '../../shared/untrusted'
import { parseJsonObject } from '../jsonl'
import type { ProviderHistory } from '../providers/types'
import { dropCard } from '../store/board'
import { costsBySession, rowCost } from '../store/costs'
import { iso, stmt, transaction } from '../store/db'
import { getExternalSession, listExternalSessions, markDismissed, markFiled, outsideWaitingReason, outsideWaitsOnChad } from '../store/external'
import type { ExternalSession } from '../store/external'
import { gitProgressByFolder } from '../store/gitProgress'
import { getGoalMeta } from '../store/goals'
import { createStepAndRun, getRun, listLooseRuns } from '../store/runs'
import { ticketsBySession } from '../store/tickets'
import { workFolderIn, workFoldersByRef } from '../store/workFolders'
import { applyRecord } from './observe'
import { folderFields } from './worktree'
import type { OpenWays, SessionLinks } from './sources/types'

/** The step action of a filed outside session. */
export const EXTERNAL_ACTION = 'external'

/** The most of a first message the filing list shows and a filed step keeps, in characters. */
export const FIRST_MESSAGE_MAX = 500

/**
 * How much of a first message is read where only its line is wanted (a search result's name): four times what the
 * line shows, room for what a line drops on the way (a slash command's wrapper tags, the whitespace it collapses).
 */
export const FIRST_LINE_READ = FIRST_MESSAGE_MAX * 4

/** The session's first message as one plain line, at most FIRST_MESSAGE_MAX code points (cut with an ellipsis). */
export function firstLine(text: string): string {
  const line = outsideLine(text)
  return Array.from(line).length <= FIRST_MESSAGE_MAX ? line : cap(line, FIRST_MESSAGE_MAX - 1)
}

export interface FileDeps {
  /** The provider's own record of the session (read only); null when it has none. */
  readHistory(provider: Provider, nativeRef: string): Promise<ProviderHistory | null>
  log?: (message: string) => void
  /** Told once the claim transaction commits (for a session filed already too), before the history read. */
  onClaimed?: () => void
}

export { sessionRefKey }

/**
 * The board row of each tracked session by its sessionRefKey, in one query of ids and refs only: an outside session
 * awaiting filing (its outside id) and a goal-less run (its run id; an outside session filed without a goal is that
 * run, under the same native ref). A parent filed under a goal, dismissed or gone has no row, so its children show on
 * their own. Built once per board read and passed to outsideRows and looseRunRows.
 */
export function boardRowsByRef(db: DatabaseSync): Map<string, string> {
  const rows = stmt(
    db,
    `SELECT provider, native_ref AS ref, id FROM external_sessions WHERE state = 'new'
     UNION ALL SELECT provider, native_ref, id FROM runs WHERE goal_id IS NULL AND native_ref IS NOT NULL`,
  ).all() as { provider: Provider; ref: string; id: string }[]
  return new Map(rows.map((r) => [sessionRefKey(r.provider, r.ref), r.id]))
}

/** How board rows are built: the rows by provider session (built once per board read), and open approvals. */
export interface BoardRowOptions {
  rowByRef?: Map<string, string>
  /** Whether a tool approval of this session is open in Orbit (it needs Chad too); absent, none is. */
  waiting?: (provider: Provider, nativeRef: string) => boolean
}

/**
 * A row's needsYou and waitingReason with an approval the permission hook holds for its session folded in: it waits
 * when one is held or its record says so (`waits`, by default whenever the record names a reason), and a held approval
 * outranks the record's reason.
 */
function waitingFields(approval: boolean, reason: NeedsYouReason | undefined, waits = reason !== undefined): Pick<OutsideRow, 'needsYou' | 'waitingReason'> {
  const waitingReason = needsYouReason(approval && 'approval', reason)
  return { needsYou: approval || waits, ...(waitingReason ? { waitingReason } : {}) }
}

/**
 * The sessions awaiting Chad, newest activity first, as the filing list shows them. A row opens in its provider's app
 * when its source has a link for it, and resumes in a terminal by the command its source gives (`sources` are the
 * watcher's). A side session names its parent's row while the parent is on the board too. A session's own name
 * (session_titles, joined in the same read) comes before the title its listing gave.
 */
export function outsideRows(
  db: DatabaseSync,
  home: string,
  sources: SessionLinks[],
  { rowByRef = boardRowsByRef(db), waiting }: BoardRowOptions = {},
): OutsideRow[] {
  const tickets = ticketsBySession(db)
  const costs = costsBySession(db)
  const git = gitProgressByFolder(db)
  const work = workFoldersByRef(db)
  return listExternalSessions(db, 'new').map((s) => {
    const at = workFolderIn(work, s.provider, s.nativeRef, s.folder)
    const { url, resume } = openWays(sources, s)
    return {
      id: s.id,
      kind: 'outside',
      provider: s.provider,
      title: s.sessionTitle ?? s.title,
      sync: s.sessionSync,
      firstMessage: firstLine(s.firstMessage),
      ...folderFields(s.folder, home, 'background', at),
      lastActivityAt: new Date(s.lastActivityAt).toISOString(),
      suggestion: s.suggestedGoalId && s.suggestionSource ? { goalId: s.suggestedGoalId, source: s.suggestionSource } : null,
      lastTurn: (s.lastTurn as OutsideRow['lastTurn']) ?? null,
      recordActivityAt: iso(s.recordActivityAt),
      processRunning: s.processRunning,
      opensIn: url ? s.provider : null,
      resumeCommand: resume,
      ...waitingFields(waiting?.(s.provider, s.nativeRef) ?? false, outsideWaitingReason(s), outsideWaitsOnChad(s)),
      ...(s.jobs.length ? { jobs: s.jobs } : {}),
      ...(s.step ? { step: s.step } : {}),
      seenAt: iso(s.seenAt),
      markedDoneAt: iso(s.markedDoneAt),
      parentId: (s.parentRef && rowByRef.get(sessionRefKey(s.provider, s.parentRef))) || null,
      cardKey: sessionCardKey(s.provider, s.nativeRef),
      ...ticketsField(tickets.get(sessionRefKey(s.provider, s.nativeRef))),
      ...costField(rowCost(costs, s.provider, s.nativeRef)),
      ...gitField(at ? git.get(at) : undefined),
    }
  })
}

/**
 * Goal-less runs as board cards (kind 'run'), newest activity first, placed by sessionPlacement like outside rows.
 * Titled by its session's own name, else the generated title, else the instruction; working while active; needs Chad
 * while a request is open; seen unless its output is new since he looked (a run with no output has nothing to see).
 * It opens in its app and resumes in a terminal by its source's rules (a Codex thread opens in the Codex app; a Claude
 * run goes to the Claude app by the link that hands it over, runOpenWays). A run started under a card from its thread view folds under that
 * card's row while it is on the board. While its turn runs it shows that turn's latest step: its record's while Orbit only
 * observes it, else Orbit's own events' (LooseRun.eventStep).
 */
export function looseRunRows(
  db: DatabaseSync,
  home: string,
  sources: SessionLinks[],
  { rowByRef = boardRowsByRef(db), waiting }: BoardRowOptions = {},
): OutsideRow[] {
  const tickets = ticketsBySession(db)
  const costs = costsBySession(db)
  const git = gitProgressByFolder(db)
  const work = workFoldersByRef(db)
  return listLooseRuns(db).map(({ run, instruction, doneAt, waitingReason, parentRef, eventStep: event, turnStartedAt }) => {
    const at = workFolderIn(work, run.provider, run.nativeRef, run.folder)
    const step = run.outside?.step ?? eventStep(event, turnStartedAt)
    const { url, resume } = runOpenWays(sources, run)
    const { lastActivityAt, recordActivityAt } = runActivity(run)
    return {
      id: run.id,
      kind: 'run',
      provider: run.provider,
      title: looseRunTitle(run, instruction),
      sync: run.sessionSync,
      firstMessage: firstLine(instruction),
      ...folderFields(run.folder, home, 'background', at),
      lastActivityAt,
      suggestion: null,
      lastTurn: LAST_TURN[run.status],
      recordActivityAt,
      // Observed, by the process registry; driven, Orbit's supervisor knows its own process.
      processRunning: isObserved(run) ? run.outside.processRunning : isActive(run.status),
      opensIn: url ? run.provider : null,
      resumeCommand: resume,
      ...waitingFields(run.nativeRef !== null && (waiting?.(run.provider, run.nativeRef) ?? false), waitingReason),
      seenAt: !run.hasOutput || run.outputSeenAt ? lastActivityAt : null,
      markedDoneAt: doneAt,
      parentId: (parentRef && rowByRef.get(parentRef)) || null,
      cardKey: sessionCardKey(run.provider, run.nativeRef, run.id),
      ...(run.outside?.jobs.length ? { jobs: run.outside.jobs } : {}),
      ...(step ? { step } : {}),
      ...ticketsField(run.nativeRef ? tickets.get(sessionRefKey(run.provider, run.nativeRef)) : undefined),
      // A run with no native ref yet may still be starting (its provider has not answered): its card waits on it.
      ...costField(rowCost(costs, run.provider, run.nativeRef, run.status === 'starting' || run.status === 'running')),
      ...gitField(at ? git.get(at) : undefined),
    }
  })
}

/** A goal-less run's title on its card: runDisplayTitle, falling back to the line the card shows for its instruction. */
export const looseRunTitle = (run: Pick<Run, 'sessionTitle' | 'generatedTitle' | 'title'>, instruction: string): string =>
  runDisplayTitle(run, firstLine(instruction) || run.title)

/**
 * A goal-less run's activity as its row carries it. The record is not read while Orbit runs a turn, so Orbit's own
 * later event stands in for it then. Jobs the record lists count from the record's own write, never from Orbit's event.
 */
export function runActivity(
  run: Pick<Run, 'lastEventAt' | 'startedAt'> & { outside: Pick<RunOutside, 'recordActivityAt' | 'jobs'> | null },
): Pick<OutsideRow, 'lastActivityAt' | 'recordActivityAt'> {
  const lastActivityAt = run.lastEventAt ?? run.startedAt
  const record = run.outside?.recordActivityAt ?? null
  const stale = record !== null && !run.outside?.jobs.length && Date.parse(record) < Date.parse(lastActivityAt)
  return { lastActivityAt, recordActivityAt: stale ? lastActivityAt : record }
}

/**
 * A driven run's newest tool call or assistant message (LooseRun.eventStep) as a step, the call's summary on one line,
 * with when its turn began (LooseRun.turnStartedAt); a step with only that start while the turn shows none yet.
 */
function eventStep(json: string | null, startedAt: string | null): SessionStep | undefined {
  const e = parseJsonObject<{ type: string; name: string; summary: string | null; text: string | null }>(json)
  const step = e?.type === 'tool.started' ? sessionStep({ name: e.name, summary: oneLine(e.summary) }, null) : e?.type === 'message' ? sessionStep(null, e.text) : null
  return timedStep(step, startedAt)
}

/** A row's or thread's `tickets` field: present only when the session created any. */
export const ticketsField = (tickets: LinearTicket[] | undefined): { tickets?: LinearTicket[] } => (tickets?.length ? { tickets } : {})

/** A row's `cost` field (rowCost): present for any session with a record to read, nothing so far until it is read. */
export const costField = (cost: SessionCost | undefined): { cost?: SessionCost } => (cost ? { cost } : {})

/** A row's or thread's `git` field: present only once its folder was read in a repository. */
export const gitField = (git: GitProgress | null | undefined): { git?: GitProgress } => (git ? { git } : {})

/**
 * Files an outside session under goalId, the only way one reaches a goal; with goalId null it becomes a goal-less run
 * (Chad replied to it from its thread view) that the board shows as a run card. In one transaction the row is claimed (new
 * to filed) and a step (action 'external') and run (origin 'external', the session's provider, native ref and
 * folder) are created, so a second call finds it filed and returns the same run. Then the provider's record is read
 * (read only) and its last completed turn imported: the run is idle with output when the last turn completed,
 * running while one is in progress (with output when an earlier turn completed). A failed read leaves it idle without
 * output. No CLI is started or driven.
 */
export async function fileOutsideSession(db: DatabaseSync, id: string, goalId: string | null, deps: FileDeps): Promise<Run> {
  const claimed = transaction(db, () => {
    const s = getExternalSession(db, id)
    if (!s) throw new Error(`Unknown outside session ${id}`)
    if (s.state === 'filed' && s.runId) return { run: getRun(db, s.runId)!, created: false }
    if (s.state === 'dismissed') throw new Error('That session was dismissed')
    const goal = goalId === null ? null : getGoalMeta(db, goalId)
    if (goalId !== null && !goal) throw new Error(`Unknown goal ${goalId}`)
    const run = createStepAndRun(db, {
      goalId,
      instruction: s.title?.trim() || firstLine(s.firstMessage),
      action: EXTERNAL_ACTION,
      provider: s.provider,
      model: UNKNOWN_MODEL,
      effort: null,
      permissionProfile: 'auto',
      folder: s.folder ?? goal?.homeFolder ?? '',
      origin: 'external',
      nativeRef: s.nativeRef,
      status: 'idle',
      // A side session continued in Orbit stays under the session that started it.
      parentRef: goalId === null && s.parentRef ? sessionRefKey(s.provider, s.parentRef) : null,
    })
    if (!markFiled(db, id, run.id)) throw new Error(`Outside session ${id} changed while filing`)
    // Under a goal it leaves the board; as a goal-less run it keeps its card, group and pin.
    if (goalId !== null) dropCard(db, sessionCardKey(s.provider, s.nativeRef))
    return { run, created: true }
  })
  deps.onClaimed?.()
  if (!claimed.created) return claimed.run
  const { run } = claimed
  const nativeRef = run.nativeRef!

  let history: ProviderHistory | null
  try {
    history = await deps.readHistory(run.provider, nativeRef)
  } catch (err) {
    // The watcher reads it again on its next scan; until a read succeeds Orbit will not continue it.
    ;(deps.log ?? console.warn)(`[orbit] history read failed for filed session ${nativeRef}: ${errorMessage(err)}`)
    return getRun(db, run.id)!
  }
  applyRecord(db, run.id, history)
  return getRun(db, run.id)!
}

/** Hides a new session for good, taking its card out of its group and pins. A filed session stays filed. */
export function dismissOutsideSession(db: DatabaseSync, id: string): void {
  transaction(db, () => {
    const s = getExternalSession(db, id)
    if (s && markDismissed(db, id)) dropCard(db, sessionCardKey(s.provider, s.nativeRef))
  })
}

/**
 * How a session opens, by its provider's source and built only from stored ids: a link to its app (Claude desktop for
 * a session it has, by the desktop's own id; the Codex app for any Codex thread) and the command that resumes it in a
 * terminal; each null when its provider has no source or the session has none.
 */
export function openWays(sources: SessionLinks[], s: Pick<ExternalSession, 'provider' | 'nativeRef' | 'desktopSessionId'>): OpenWays {
  return sources.find((source) => source.provider === s.provider)?.open(s) ?? { url: null, resume: null }
}

/**
 * How a run's session opens, by its provider and native ref: a Claude one by the link that hands it to the Claude app
 * (claudeResumeLink, which imports it the first time); none before it has a native ref.
 */
export function runOpenWays(sources: SessionLinks[], run: Pick<Run, 'provider' | 'nativeRef'>): OpenWays {
  const source = run.nativeRef ? sources.find((s) => s.provider === run.provider) : undefined
  return source && run.nativeRef ? source.open({ nativeRef: run.nativeRef, desktopSessionId: null, ofRun: true }) : { url: null, resume: null }
}
