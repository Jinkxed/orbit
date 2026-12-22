import { homedir } from 'node:os'
import type { DatabaseSync } from 'node:sqlite'
import { parseCardKey, sessionCardKey, sessionRefKey } from '../../shared/board'
import { DOT_PARENT_REF } from '../../shared/dot'
import type { SessionCost } from '../../shared/cost'
import { errorMessage } from '../../shared/errors'
import { isObserved, LAST_TURN, outsideLine, UNKNOWN_MODEL } from '../../shared/outside'
import { allowShown, type OutsideApproval } from '../../shared/outsideApproval'
import { runDisplayTitle } from '../../shared/runs'
import { isActive, needsYouReason } from '../../shared/status'
import type { GitProgress } from '../../shared/git'
import { oneLine } from '../../shared/text'
import { sessionStep, thoughtStep, timedStep } from '../../shared/thread'
import type { LinearTicket } from '../../shared/tickets'
import type { ShiftLink } from '../../shared/shifts'
import { modelRoute } from '../../shared/models'
import type { ModelRoute } from '../../shared/openrouter'
import type { BackgroundJob, CheckRef, NeedsYouReason, OutsideRow, Provider, Run, RunOutside, SessionStep } from '../../shared/types'
import { parseJsonObject } from '../jsonl'
import { hasManagedReview } from '../managedRequests'
import type { ProviderHistory } from '../providers/types'
import { dropCard } from '../store/board'
import { costOfSession, costsBySession, rowCost, runCost } from '../store/costs'
import { iso, stmt, transaction } from '../store/db'
import { getExternalSession, listExternalSessions, markDismissed, markFiled, outsideWaitingReason, outsideWaitsOnChad } from '../store/external'
import type { ExternalSession } from '../store/external'
import { gitProgressByFolder, gitProgressOf } from '../store/gitProgress'
import { shiftLinks } from '../store/shifts'
import { createRun, getRun, listBoardRuns, refsOfSession, type TurnStep } from '../store/runs'
import { ticketsBySession, ticketsForSession } from '../store/tickets'
import { openChecks } from '../store/todos'
import { workFolderIn, workFolderOf, workFoldersByRef } from '../store/workFolders'
import { applyRecord } from './observe'
import { folderFields } from './worktree'
import type { OpenWays, SessionLinks } from './sources/types'

/** The most of a first message the filing list shows and a filed run keeps, in characters. */
export const FIRST_MESSAGE_MAX = 500

/**
 * How much of a first message is read where only its line is wanted (a search result's name): four times what the
 * line shows, room for what a line drops on the way (a slash command's wrapper tags, the whitespace it collapses).
 */
export const FIRST_LINE_READ = FIRST_MESSAGE_MAX * 4

/** The session's first message as one plain line, at most FIRST_MESSAGE_MAX code points (cut with an ellipsis). */
export function firstLine(text: string): string {
  return outsideLine(text, FIRST_MESSAGE_MAX)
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
 * awaiting filing (its outside id) and a run (its run id; an outside session continued in Orbit is that run, under
 * the same native ref). A parent dismissed or gone has no row, so its children show on their own. Built once per board read and passed to outsideRows and runRows.
 */
export function boardRowsByRef(db: DatabaseSync): Map<string, string> {
  const rows = stmt(
    db,
    `SELECT provider, native_ref AS ref, id FROM external_sessions WHERE state = 'new'
     UNION ALL SELECT provider, native_ref, id FROM runs WHERE native_ref IS NOT NULL`,
  ).all() as { provider: Provider; ref: string; id: string }[]
  return new Map(rows.map((r) => [sessionRefKey(r.provider, r.ref), r.id]))
}

/** A small patch only needs its parents and the current dot room, with runs taking precedence as in boardRowsByRef. */
export function parentRows(db: DatabaseSync, keys: (string | null)[], dot?: DotBoard | null): Map<string, string> {
  const rows = new Map<string, string>()
  if (dot) keys.push(sessionRefKey('dot', dot.roomId))
  for (const key of new Set(keys)) {
    const ref = key && parseCardKey(key)
    if (!ref || ref.kind !== 'session') continue
    const ids = refsOfSession(db, ref.provider, ref.nativeRef)
    const id = ids.runs.at(-1) ?? ids.outside[0]
    if (id) rows.set(key, id)
  }
  return rows
}

/**
 * The ChatGPT dot's delegated tasks as the board shows them (DotTasks): the ones still running are background jobs on
 * the dot's run's row, and a local Codex thread whose id is one of its tasks is its side session, folded under it.
 */
export interface DotBoard {
  /** The dot's room: its run's native ref. */
  roomId: string
  /** Its tasks still running. */
  jobs: BackgroundJob[]
  /** Every task it delegated, by thread id. */
  taskIds: ReadonlySet<string>
}

type HeldApproval = Pick<OutsideApproval, 'id' | 'cut' | 'expandable'>

/**
 * How board rows are built: the rows by provider session and the open checks by session (each built once per board
 * read), open approvals, and the dot's tasks while the dot is connected.
 */
export interface BoardRowOptions {
  /** Only the fields used by board placement, the menu, dot and phone. */
  placementOnly?: boolean
  /** Limit run rows to these ids, keeping the whole board's parent and task relationships. */
  runIds?: string[]
  outsideIds?: string[]
  rowByRef?: Map<string, string>
  checks?: Map<string, CheckRef[]>
  /** The oldest tool approval Orbit holds for this session, when there is one. */
  approvalFor?: (provider: Provider, nativeRef: string) => HeldApproval | undefined
  dot?: DotBoard | null
  /**
   * Every task id the dot named this launch, whatever its connection: a row of one is the dot's own work (dotTask) even
   * while the dot is not connected (`dot` null).
   */
  dotTaskIds?: ReadonlySet<string>
}

/**
 * Whether a session is the dot's own work (OutsideRow.dotTask): one its listing names as the dot's (`parentKey`
 * DOT_PARENT_REF), a thread named by the dot or a row whose explicit parent is a dot room.
 * The only implicit dot links are tasks and the marker, already covered here.
 */
function dotOwnWork(
  provider: Provider,
  nativeRef: string | null,
  parentKey: string | null,
  parentId: string | null,
  dot: DotBoard | null | undefined,
  launch: ReadonlySet<string> | undefined,
): boolean {
  if (provider === 'dot') return false
  return parentKey === DOT_PARENT_REF || (parentId !== null && !!parentKey?.startsWith(sessionRefKey('dot', ''))) ||
    (nativeRef !== null && (launch?.has(nativeRef) === true || dot?.taskIds.has(nativeRef) === true))
}

/** An outside session's recorded parent ref as a parent key: its provider's session, or the dot's marker as it is. */
export const parentKeyOf = (provider: Provider, parentRef: string): string => (parentRef === DOT_PARENT_REF ? DOT_PARENT_REF : sessionRefKey(provider, parentRef))

/**
 * The row id of a session's parent while the parent is on the board, else null. `parentKey` is the parent's session key,
 * or DOT_PARENT_REF for a dot's local task. A Codex session that is one of the dot's tasks (the only parent across
 * providers) has the dot's run's row: a local task names the dot when listed, and the room's task ids cover the rest.
 */
function parentRowId(
  dot: DotBoard | null | undefined,
  rowByRef: Map<string, string>,
  provider: Provider,
  nativeRef: string | null,
  parentKey: string | null,
): string | null {
  const own = parentKey && parentKey !== DOT_PARENT_REF ? rowByRef.get(parentKey) : undefined
  if (own) return own
  if (!dot || provider !== 'codex' || !nativeRef) return null
  if (parentKey !== DOT_PARENT_REF && !dot.taskIds.has(nativeRef)) return null
  return rowByRef.get(sessionRefKey('dot', dot.roomId)) ?? null
}

/** The dot's running tasks when `run` is the dot's run on its room and some are running: that row's jobs. Else null. */
const dotJobs = (dot: DotBoard | null | undefined, run: Pick<Run, 'provider' | 'nativeRef'>): BackgroundJob[] | null =>
  dot && run.provider === 'dot' && run.nativeRef === dot.roomId && dot.jobs.length > 0 ? dot.jobs : null

/**
 * A row's needsYou and waitingReason with an approval the permission hook holds for its session folded in: it waits
 * when one is held or its record says so (`waits`, by default whenever the record names a reason), and a held approval
 * outranks the record's reason.
 */
function waitingFields(
  held: HeldApproval | undefined,
  reason: NeedsYouReason | undefined,
  waits = reason !== undefined,
): Pick<OutsideRow, 'needsYou' | 'waitingReason' | 'approval'> {
  const waitingReason = needsYouReason(held && 'approval', reason)
  return {
    needsYou: !!held || waits,
    ...(waitingReason ? { waitingReason } : {}),
    ...(held && allowShown(held, false) ? { approval: { source: 'outside', id: held.id } } : {}),
  }
}

/**
 * The sessions awaiting Chad, newest activity first, as the filing list shows them. A row opens in its provider's app
 * when its source has a link for it, and resumes in a terminal by the command its source gives (`sources` are the
 * watcher's). A side session names its parent's row while the parent is on the board too (a Codex thread that is one of
 * the dot's tasks, the dot's: parentRowId). A session's own name (session_titles, joined in the same read) comes before
 * the title its listing gave.
 */
export function outsideRows(
  db: DatabaseSync,
  home: string,
  sources: SessionLinks[],
  { rowByRef: sharedRefs, checks: sharedChecks, approvalFor, dot, dotTaskIds, outsideIds, placementOnly }: BoardRowOptions = {},
  sessions = listExternalSessions(db, 'new', outsideIds),
): OutsideRow[] {
  if (!sessions.length) return []
  const small = placementOnly || (outsideIds && sessions.length <= 8)
  const checks = placementOnly ? null : sharedChecks ?? openChecks(db, small ? sessions : undefined)
  const rowByRef = sharedRefs ?? (outsideIds ? parentRows(db, sessions.map(s => s.parentRef && parentKeyOf(s.provider, s.parentRef)), dot) : boardRowsByRef(db))
  const tickets = small ? null : ticketsBySession(db)
  const costs = small ? null : costsBySession(db)
  const git = small ? null : gitProgressByFolder(db)
  const work = small ? null : workFoldersByRef(db)
  return sessions.map((s) => {
    const at = placementOnly ? null : work ? workFolderIn(work, s.provider, s.nativeRef, s.folder) : workFolderOf(db, s.provider, s.nativeRef, s.folder)
    const { url, resume } = placementOnly ? { url: null, resume: null } : openWays(sources, s)
    const parentKey = s.parentRef && parentKeyOf(s.provider, s.parentRef)
    const parentId = parentRowId(dot, rowByRef, s.provider, s.nativeRef, parentKey)
    return {
      id: s.id,
      kind: 'outside',
      provider: s.provider,
      title: s.sessionTitle ?? s.title,
      sync: s.sessionSync,
      firstMessage: firstLine(s.firstMessage),
      ...(placementOnly ? { folder: null, extraFolders: [] } : folderFields(s.folder, home, 'background', at)),
      lastActivityAt: new Date(s.lastActivityAt).toISOString(),
      lastTurn: (s.lastTurn as OutsideRow['lastTurn']) ?? null,
      recordActivityAt: iso(s.recordActivityAt),
      processRunning: s.processRunning,
      opensIn: url ? s.provider : null,
      resumeCommand: resume,
      ...waitingFields(approvalFor?.(s.provider, s.nativeRef), outsideWaitingReason(s), outsideWaitsOnChad(s)),
      ...(s.jobs.length ? { jobs: s.jobs } : {}),
      ...(s.step ? { step: s.step } : {}),
      seenAt: iso(s.seenAt),
      markedDoneAt: iso(s.markedDoneAt),
      parentId,
      ...(dotOwnWork(s.provider, s.nativeRef, parentKey, parentId, dot, dotTaskIds) ? { dotTask: true as const } : {}),
      cardKey: sessionCardKey(s.provider, s.nativeRef),
      ...(!placementOnly && ticketsField(tickets ? tickets.get(sessionRefKey(s.provider, s.nativeRef)) : ticketsForSession(db, s.provider, s.nativeRef))),
      ...checksField(checks?.get(sessionRefKey(s.provider, s.nativeRef))),
      ...(!placementOnly && costField(rowCost(costs ?? costOfSession(db, s.provider, s.nativeRef), s.provider, s.nativeRef))),
      ...gitField(at ? (git ? git.get(at) : gitProgressOf(db, at)) : undefined),
    }
  })
}

/**
 * Runs as board cards (kind 'run'), newest activity first, placed by sessionPlacement like
 * outside rows. Titled by its session's own name, else the generated title, else the instruction; working while active;
 * needs Chad while a request is open; seen unless its output is new since he looked (a run with no output has nothing
 * to see). It opens in its app and resumes in a terminal by its source's rules (a Codex thread opens in the Codex app;
 * a Claude run goes to the Claude app by the link that hands it over, runOpenWays). A run started under a card from its
 * thread view folds under that card's row while it is on the board (a Codex run that is one of the dot's tasks, under
 * the dot's: parentRowId). While its turn runs it shows that turn's latest step: its record's while Orbit only observes
 * it, else Orbit's own events' (runStep). The dot's run carries its running tasks as jobs (dotJobs).
 */
export function runRows(
  db: DatabaseSync,
  home: string,
  sources: SessionLinks[],
  { rowByRef: sharedRefs, checks: sharedChecks, approvalFor, dot, dotTaskIds, runIds, placementOnly }: BoardRowOptions = {},
  runs = listBoardRuns(db, runIds),
): OutsideRow[] {
  if (!runs.length) return []
  // Keep point lookups bounded even when many sessions stream together. Full snapshots use one read per table.
  const smallBatch = placementOnly || (runIds && runs.length <= 8)
  const tickets = smallBatch ? null : ticketsBySession(db)
  const git = smallBatch ? null : gitProgressByFolder(db)
  const work = smallBatch ? null : workFoldersByRef(db)
  const costs = smallBatch ? null : costsBySession(db)
  const checks = placementOnly ? null : sharedChecks ?? openChecks(db, smallBatch ? runs.map(r => r.run) : undefined)
  const needsParent = runs.some(({ run, parentRef }) => parentRef || (run.provider === 'codex' && run.nativeRef && dot?.taskIds.has(run.nativeRef)))
  const rowByRef = sharedRefs ?? (!needsParent ? new Map<string, string>()
    : runIds ? parentRows(db, runs.map(r => r.parentRef), dot) : boardRowsByRef(db))
  const shifts = placementOnly ? null : shiftLinks(db, Date.now(), runIds)
  return runs.map(({ run, instruction, startedByManagedAgent, doneAt, waitingReason, approvalId, parentRef, ...turn }) => {
    const at = placementOnly ? null : work ? workFolderIn(work, run.provider, run.nativeRef, run.folder) : workFolderOf(db, run.provider, run.nativeRef, run.folder)
    const linked = !placementOnly && run.nativeRef ? (tickets ? tickets.get(sessionRefKey(run.provider, run.nativeRef)) : ticketsForSession(db, run.provider, run.nativeRef)) : undefined
    const parentId = parentRowId(dot, rowByRef, run.provider, run.nativeRef, parentRef)
    const managedReview = hasManagedReview(db, run.id)
    const step = runStep(run, turn)
    const firstMessage = firstLine(instruction)
    const { url, resume } = placementOnly ? { url: null, resume: null } : runOpenWays(sources, run)
    const activity = runActivity(run)
    const { lastActivityAt } = activity
    // The dot's running tasks count from their last read, so its card works in background while they run however long
    // ago the dot last spoke.
    const tasks = dotJobs(dot, run)
    const jobs = tasks ?? run.outside?.jobs
    const read = tasks ? Math.max(...tasks.map((j) => (j.activity ? Date.parse(j.activity.at) : 0))) : 0
    const recordActivityAt =
      read > (activity.recordActivityAt === null ? 0 : Date.parse(activity.recordActivityAt)) ? new Date(read).toISOString() : activity.recordActivityAt
    return {
      id: run.id,
      kind: 'run',
      provider: run.provider,
      ...(startedByManagedAgent ? { startedByManagedAgent } : {}),
      ...routeField(run),
      title: boardRunTitle(run, firstMessage),
      ...(boardRunUntitled(run) ? { instructionTitle: true as const } : {}),
      sync: run.sessionSync,
      firstMessage,
      ...(placementOnly ? { folder: null, extraFolders: [] } : folderFields(run.folder, home, 'background', at, run.extraFolders)),
      lastActivityAt,
      lastTurn: LAST_TURN[run.status],
      recordActivityAt,
      // Observed, by the process registry; driven, Orbit's supervisor knows its own process.
      processRunning: isObserved(run) ? run.outside.processRunning : isActive(run.status),
      opensIn: url ? run.provider : null,
      resumeCommand: resume,
      ...waitingFields(run.nativeRef ? approvalFor?.(run.provider, run.nativeRef) : undefined, managedReview ? 'approval' : waitingReason),
      ...(managedReview ? { managedReview: true as const } : {}),
      ...(approvalId ? { approval: { source: 'pending' as const, id: approvalId } } : {}),
      seenAt: !run.hasOutput || run.outputSeenAt ? lastActivityAt : null,
      markedDoneAt: doneAt,
      parentId,
      ...(dotOwnWork(run.provider, run.nativeRef, parentRef, parentId, dot, dotTaskIds) ? { dotTask: true as const } : {}),
      cardKey: sessionCardKey(run.provider, run.nativeRef, run.id),
      ...(jobs?.length ? { jobs } : {}),
      ...(step ? { step } : {}),
      ...ticketsField(linked),
      ...checksField(run.nativeRef ? checks?.get(sessionRefKey(run.provider, run.nativeRef)) : undefined),
      ...(!placementOnly ? costField(runCost(costs ?? (run.nativeRef ? costOfSession(db, run.provider, run.nativeRef) : new Map()), run)) : {}),
      ...gitField(at ? (git ? git.get(at) : gitProgressOf(db, at)) : undefined),
      ...shiftField(shifts?.get(run.id)),
    }
  })
}

/** A run's route when its model takes one (OpenRouter's), so its card shows that host's mark before any cost is read. */
export function routeField(run: Pick<Run, 'provider'> & { model: string | null }): { route?: ModelRoute } {
  const route = modelRoute(run.model, run.provider)
  return route ? { route } : {}
}

/** A run's title on its card: runDisplayTitle, falling back to the line the card shows for its instruction. */
export const boardRunTitle = (run: Pick<Run, 'sessionTitle' | 'generatedTitle' | 'title'>, firstMessage: string): string =>
  runDisplayTitle(run, firstMessage || run.title)

/** Whether boardRunTitle falls back to the instruction: the run has neither a session title nor a generated one. */
export const boardRunUntitled = (run: Pick<Run, 'sessionTitle' | 'generatedTitle'>): boolean => (run.sessionTitle ?? run.generatedTitle ?? null) === null

/**
 * The board's rows as the board reads them, from one rows-by-ref read: the outside sessions' (outsideRows) and the
 * runs' (runRows), or only one kind (`only`). Its lists and the dot's updates build them here alike.
 */
export function boardRows(
  db: DatabaseSync,
  sources: SessionLinks[],
  { home = homedir(), only, ...opts }: BoardRowOptions & { home?: string; only?: 'outside' | 'runs' } = {},
): OutsideRow[] {
  if (only === 'runs') return runRows(db, home, sources, opts)
  if (only === 'outside') return outsideRows(db, home, sources, opts)
  const options = { ...opts, rowByRef: opts.rowByRef ?? boardRowsByRef(db), checks: opts.placementOnly ? undefined : opts.checks ?? openChecks(db) }
  return [...outsideRows(db, home, sources, options), ...runRows(db, home, sources, options)]
}

/**
 * A run's activity as its row carries it. The record is not read while Orbit runs a turn, so Orbit's own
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
 * A run's step while its turn runs, as its card and its thread show it: its record's while Orbit only observes it, else
 * its running turn's from Orbit's own events (`turn`; none when it was not read): the turn's newest tool call or
 * assistant message (TurnStep.eventStep), the call's summary on one line, with what it last thought about since it wrote
 * (TurnStep.eventThought) and when its turn began (TurnStep.turnStartedAt); a step with only that thought, or only that
 * start, while the turn shows nothing more yet.
 */
export function runStep(run: Pick<Run, 'outside'>, turn: TurnStep | null): SessionStep | undefined {
  if (run.outside?.step || !turn) return run.outside?.step
  const e = parseJsonObject<{ type: string; name: string; summary: string | null; text: string | null }>(turn.eventStep)
  const step = e?.type === 'tool.started' ? sessionStep({ name: e.name, summary: oneLine(e.summary) }, null) : e?.type === 'message' ? sessionStep(null, e.text) : null
  return timedStep(thoughtStep(step, turn.eventThought), turn.turnStartedAt)
}

/** A row's or thread's `tickets` field: present only when the session created any. */
export const ticketsField = (tickets: LinearTicket[] | undefined): { tickets?: LinearTicket[] } => (tickets?.length ? { tickets } : {})

/** A row's or thread's `cost` field (rowCost): present for any session with a record to read, nothing so far until it is read. */
export const costField = (cost: SessionCost | undefined): { cost?: SessionCost } => (cost ? { cost } : {})

/** A row's or thread's `git` field: present only once its folder was read in a repository. */
export const gitField = (git: GitProgress | null | undefined): { git?: GitProgress } => (git ? { git } : {})
const shiftField = (shift: ShiftLink | undefined): { shift?: ShiftLink } => (shift ? { shift } : {})

/**
 * Files an outside session as a run Orbit drives (Chad replied to it from its thread view), which the board shows as a
 * run card. In one transaction the row is claimed (new
 * to filed) and a run (origin 'external', the session's provider, native ref and
 * folder) are created, so a second call finds it filed and returns the same run. Then the provider's record is read
 * (read only) and its last completed turn imported: the run is idle with output when the last turn completed,
 * running while one is in progress (with output when an earlier turn completed). A failed read leaves it idle without
 * output. No CLI is started or driven.
 */
export async function fileOutsideSession(db: DatabaseSync, id: string, deps: FileDeps): Promise<Run> {
  const claimed = transaction(db, () => {
    const s = getExternalSession(db, id)
    if (!s) throw new Error(`Unknown outside session ${id}`)
    if (s.state === 'filed' && s.runId) return { run: getRun(db, s.runId)!, created: false }
    if (s.state === 'dismissed') throw new Error('That session was dismissed')
    const run = createRun(db, {
      instruction: s.title?.trim() || firstLine(s.firstMessage),
      provider: s.provider,
      model: UNKNOWN_MODEL,
      effort: null,
      permissionProfile: 'auto',
      folder: s.folder ?? '',
      origin: 'external',
      nativeRef: s.nativeRef,
      status: 'idle',
      // A side session continued in Orbit stays under the session that started it.
      // A dot's local task keeps the dot marker as it is (the board resolves it to the dot's row).
      parentRef: s.parentRef ? parentKeyOf(s.provider, s.parentRef) : null,
    })
    // As a run it keeps its card, group and pin.
    if (!markFiled(db, id, run.id)) throw new Error(`Outside session ${id} changed while filing`)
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
export function runOpenWays(sources: SessionLinks[], run: Pick<Run, 'provider' | 'nativeRef' | 'origin'> & { model: string | null }): OpenWays {
  // A session Orbit started on a route (OpenRouter's) has its model provider only in what Orbit gives Codex: the Codex
  // app or a plain `codex resume` would find it unconfigured (modelProviderNotConfigured), so neither is offered. One
  // taken over from outside runs on a provider of its own config, which they find as before.
  if (run.origin === 'orbit' && routeField(run).route) return { url: null, resume: null }
  const source = run.nativeRef ? sources.find((s) => s.provider === run.provider) : undefined
  return source && run.nativeRef ? source.open({ nativeRef: run.nativeRef, desktopSessionId: null, ofRun: true }) : { url: null, resume: null }
}

/** A board row's `checks` field: present only when the session made open checks (tasks of kind check). */
export const checksField = (checks: CheckRef[] | undefined): Pick<OutsideRow, 'checks'> => (checks?.length ? { checks } : {})
