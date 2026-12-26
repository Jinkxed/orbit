import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { GROUP_KEYS_MAX } from '../../shared/board'
import { errorMessage } from '../../shared/errors'
import { CONTEXT_OPENER, cleanItem } from '../../shared/orbitContext'
import { GROUP_SIMILAR_MAX, type GroupTasksOutput, planGrouping } from '../../shared/taskGroups'
import { joinParagraphs } from '../../shared/text'
import { GROUP_NEEDS_HOUSEKEEPING, isUnsent, NOT_SCREENED_OFF, unsentInGroup } from '../../shared/todos'
import type { GroupSimilarResult, SendPreview, SendPreviewRow, SendRequest, SendResult, TaskScreenResult, Todo, TodoKind } from '../../shared/types'
import { SCRATCH } from '../../shared/thread'
import { endOf, safeBlock } from '../../shared/untrusted'
import type { Housekeeper, ScreenTasksOutput } from '../housekeeping/types'
import { validateExtraFolders } from '../extraFolders'
import { parseNewSession, startSession, type SessionsDeps } from '../sessions'
import { isLiveGroup, joinGroup, makeGroup, runCardKey } from '../store/board'
import { stmt, transaction } from '../store/db'
import { createTaskGroup, getTaskGroup, listTaskGroups, moveTodo, recordScreen, recordSend, setBoardGroup } from '../store/taskGroups'
import { openTodos, openTodosInGroup, ungroupedOpenTodos } from '../store/todos'
import { resolveTaskFolder, usableFolder } from './folders'
import { acceptVerdicts, groupTasksInput, screenChunks, screenTasksInput, type ScreenInputTask } from './plan'

/** How much of the source turn a sent session's first message quotes, from its end. */
const TURN_EXCERPT_MAX = 1_500

/** What grouping, screening and sending need from the rest of main; tests pass fakes. */
export interface TaskGroupsDeps {
  db: DatabaseSync
  /** The housekeeper now, or null when housekeeping is off (or Orbit is quitting). */
  housekeeper: () => Housekeeper | null
  /** Runs one housekeeping call in the shared model-call slots (HousekeeperJobs.limited). */
  limit<T>(fn: () => Promise<T>): Promise<T>
  sessions: SessionsDeps
  /** Whether a folder is there to work in now, rejecting when that cannot be told; default: usableFolder. */
  exists?(p: string): Promise<boolean>
  /** Told each time a screen call's verdicts are stored, so the windows read the tasks again as they land. */
  screened?(): void
  log?(m: string): void
}

/**
 * Work in flight per database: the screens under way, by todo id and the text being judged (a second screen of the
 * same tasks waits on the first's call instead of making another), and the tasks whose sessions are starting (a send
 * that overlaps refuses them rather than start them twice).
 */
interface InFlight {
  screens: Map<string, Promise<TaskScreenResult>>
  sending: Set<string>
}
const inFlight = new WeakMap<DatabaseSync, InFlight>()
function inFlightOf(db: DatabaseSync): InFlight {
  let f = inFlight.get(db)
  if (!f) inFlight.set(db, (f = { screens: new Map(), sending: new Set() }))
  return f
}
const screenKey = (t: { id: string; text: string }) => JSON.stringify([t.id, t.text])

/** Where a task came from: its source session's title and folder, and the source turn's text while it is kept. */
interface SourceFacts {
  title: string | null
  folder: string | null
  turn: string | null
}

/**
 * The todos' sources, by todo id, in one read: each session's name (session_titles, else its listing's, its filed
 * run's, the run Orbit drives under that ref, the turn's record), its folder (the turn's, else the listing's, the filed
 * run's, Orbit's run's) and the turn's text, which is the empty string once cleared (read as null).
 */
export function sourcesOf(db: DatabaseSync, todoIds: string[]): Map<string, SourceFacts> {
  const rows = stmt(
    db,
    `SELECT t.id, coalesce(st.title, e.title, r.title, ro.title, ti.session_title) AS title,
            coalesce(ti.folder, e.folder, r.folder, ro.folder) AS folder, ti.final_text AS turn
     FROM todos t
     LEFT JOIN todo_inputs ti ON ti.provider = t.source_provider AND ti.native_ref = t.source_ref AND ti.turn_key = t.source_turn
     LEFT JOIN external_sessions e ON e.provider = t.source_provider AND e.native_ref = t.source_ref
     LEFT JOIN runs r ON r.id = e.run_id
     LEFT JOIN runs ro ON ro.rowid = (SELECT max(rowid) FROM runs WHERE provider = t.source_provider AND native_ref = t.source_ref)
     LEFT JOIN session_titles st ON st.provider = t.source_provider AND st.native_ref = t.source_ref
     WHERE t.id IN (SELECT value FROM json_each(?))`,
  ).all(JSON.stringify(todoIds)) as { id: string; title: string | null; folder: string | null; turn: string | null }[]
  return new Map(rows.map((r) => [r.id, { title: r.title, folder: r.folder, turn: r.turn || null }]))
}

const NO_SOURCE: SourceFacts = { title: null, folder: null, turn: null }

/** The group's open tasks not yet sent: what its dialog screens and sends. */
const unsentIn = (db: DatabaseSync, groupId: string): Todo[] => unsentInGroup(openTodosInGroup(db, groupId), groupId)

/**
 * Group similar within one kind: one group_tasks call over the GROUP_SIMILAR_MAX newest open tasks of `kind` in no group,
 * applied at once in one batch (undoBatch on the returned id reverses it). The groups offered to join are those with
 * open tasks of that kind (a done group takes no new ones, and a group holds one kind). The answer is checked against
 * the tasks as they are once it is back, so a task placed or closed meanwhile never moves, and one not asked about never does either. `created` counts new groups and `joined` the tasks
 * placed in any group; `considered` of `total` were asked about. A call that places nothing returns a null batch id.
 * Throws GROUP_NEEDS_HOUSEKEEPING with housekeeping off.
 */
export async function groupSimilar(deps: TaskGroupsDeps, kind: TodoKind): Promise<GroupSimilarResult> {
  const hk = deps.housekeeper()
  if (!hk) throw new Error(GROUP_NEEDS_HOUSEKEEPING)
  const { db } = deps
  const ungrouped = ungroupedOpenTodos(db, kind)
  const asked = ungrouped.slice(0, GROUP_SIMILAR_MAX)
  const counts = { considered: asked.length, total: ungrouped.length }
  const nothing = { batchId: null, created: 0, joined: 0, ...counts }
  if (!asked.length) return nothing
  const targets = () => listTaskGroups(db).filter((g) => g.kind === kind)
  const sources = sourcesOf(db, asked.map((t) => t.id))
  const input = groupTasksInput(
    asked.map((t) => {
      const s = sources.get(t.id) ?? NO_SOURCE
      return { id: t.id, text: t.text, auto: t.origin === 'session', source: s.title, folder: s.folder }
    }),
    targets(),
  )
  const { value } = await deps.limit(() => hk.run<GroupTasksOutput>('group_tasks', input))
  return transaction(db, () => {
    const askedIds = new Set(asked.map((t) => t.id))
    const fresh = new Set(ungroupedOpenTodos(db, kind).flatMap((t) => (askedIds.has(t.id) ? [t.id] : [])))
    const plan = planGrouping(value, fresh, targets())
    if (!plan.create.length && !plan.join.length) return nothing
    const batchId = randomUUID()
    for (const c of plan.create) createTaskGroup(db, { name: c.name, by: 'housekeeping', todoIds: c.ids, batchId })
    // Chad pressed the button, so the moves are his.
    for (const j of plan.join) for (const id of j.ids) moveTodo(db, id, j.groupId, 'chad', batchId)
    return { batchId, created: plan.create.length, joined: [...plan.create, ...plan.join].reduce((n, p) => n + p.ids.length, 0), ...counts }
  })
}

/** The todo's text while it is open and not deleted; null otherwise. */
const openText = (db: DatabaseSync, todoId: string): string | null =>
  (stmt(db, "SELECT text FROM todos WHERE id = ? AND state = 'open' AND deleted_at IS NULL").get(todoId) as { text: string } | undefined)?.text ?? null

/**
 * One screen_tasks call over `chunk`: each verdict stored with the text it judged, in one write, then `deps.screened`
 * told. Resolves, per task, to its new screen or why it has none: the call failing, no verdict for it, or the task
 * changed or closed while it was screened (then nothing is stored for it, as the verdict speaks for words it no longer
 * has).
 */
async function screenChunk(deps: TaskGroupsDeps, hk: Housekeeper, groupId: string, chunk: ScreenInputTask[]): Promise<Map<string, TaskScreenResult>> {
  const { db } = deps
  const out = new Map<string, TaskScreenResult>()
  try {
    const res = await deps.limit(() => hk.run<ScreenTasksOutput>('screen_tasks', screenTasksInput(chunk)))
    const verdicts = new Map(acceptVerdicts(res.value, new Set(chunk.map((t) => t.id))).map((v) => [v.id, v]))
    let stored = false
    transaction(db, () => {
      for (const t of chunk) {
        const v = verdicts.get(t.id)
        if (!v) out.set(t.id, { error: 'Not screened: no verdict came back for it' })
        else if (openText(db, t.id) !== t.text) out.set(t.id, { error: 'Not screened: it changed while it was screened' })
        else {
          out.set(t.id, recordScreen(db, t.id, { text: t.text, verdict: v.verdict, reason: v.reason, rewrite: v.rewrite, backend: res.backend, model: res.model }))
          stored = true
        }
      }
    })
    if (stored) deps.screened?.()
  } catch (err) {
    deps.log?.(`[orbit] screen_tasks failed for task group ${groupId}: ${errorMessage(err)}`)
    for (const t of chunk) out.set(t.id, { error: `Not screened: ${errorMessage(err)}` })
  }
  return out
}

/**
 * Screens the group's open, unsent Auto tasks with no screen of their current text: screen_tasks calls of at most
 * SCREEN_CHUNK tasks, in parallel within the shared call slots, each call's verdicts stored as it lands (screenChunk).
 * A task already being screened with the same text (another screen under way) waits on that call instead of joining
 * a new one. Returns, for every open unsent Auto task of the group, its current screen (new or earlier) or why it has
 * none: housekeeping off, or as screenChunk says.
 */
export async function screenGroup(deps: TaskGroupsDeps, groupId: string): Promise<Record<string, TaskScreenResult>> {
  const { db } = deps
  getTaskGroup(db, groupId)
  const out: Record<string, TaskScreenResult> = {}
  const unscreened: Todo[] = []
  for (const t of unsentIn(db, groupId)) {
    if (t.origin !== 'session') continue
    if (t.screen) out[t.id] = t.screen
    else unscreened.push(t)
  }
  if (!unscreened.length) return out
  const hk = deps.housekeeper()
  if (!hk) {
    for (const t of unscreened) out[t.id] = { error: NOT_SCREENED_OFF }
    return out
  }
  const { screens } = inFlightOf(db)
  const pending: Promise<void>[] = []
  const mine: Todo[] = []
  for (const t of unscreened) {
    const shared = screens.get(screenKey(t))
    if (shared) pending.push(shared.then((r) => void (out[t.id] = r)))
    else mine.push(t)
  }
  if (mine.length) {
    const sources = sourcesOf(db, mine.map((t) => t.id))
    const toScreen = mine.map((t): ScreenInputTask => {
      const s = sources.get(t.id) ?? NO_SOURCE
      return { id: t.id, text: t.text, source: s.title, folder: s.folder, turn: s.turn }
    })
    for (const chunk of screenChunks(toScreen)) {
      const call = screenChunk(deps, hk, groupId, chunk)
      for (const t of chunk) {
        const key = screenKey(t)
        const result = call.then((m) => m.get(t.id)!)
        screens.set(key, result)
        pending.push(
          result.then((r) => {
            out[t.id] = r
            if (screens.get(key) === result) screens.delete(key)
          }),
        )
      }
    }
  }
  await Promise.all(pending)
  return out
}

/**
 * For each open unsent task of the group, where it would run now and why (or why it has nowhere), and whether the
 * group's saved folder is gone. `sourceGone`: it had a source folder that is gone and no repo of a worktree left in
 * its place, so it needs the group's folder. A task whose folder cannot be read (macOS refused it) carries why in
 * `error`, with no folder: it is not known to be gone, and the other rows stand.
 */
export async function sendPreview(deps: TaskGroupsDeps, groupId: string): Promise<SendPreview> {
  const group = getTaskGroup(deps.db, groupId)
  const exists = deps.exists ?? usableFolder
  const unsent = unsentIn(deps.db, groupId)
  const sources = sourcesOf(deps.db, unsent.map((t) => t.id))
  const rows = Promise.all(
    unsent.map(async (t): Promise<SendPreviewRow> => {
      const source = sources.get(t.id)?.folder ?? null
      try {
        const where = await resolveTaskFolder(source, group.folder, exists)
        const folderState = where.folder === null ? where.reason : where.from
        return { todoId: t.id, folder: where.folder, folderState, sourceGone: source !== null && (folderState === 'gone' || folderState === 'group'), error: null }
      } catch (err) {
        return { todoId: t.id, folder: null, folderState: 'none', sourceGone: false, error: errorMessage(err) }
      }
    }),
  )
  // A saved folder that cannot be read is not known to be gone.
  const groupFolderGone = group.folder !== null && (await exists(group.folder).then((ok) => !ok, () => false))
  return { rows: await rows, groupFolderGone }
}

/**
 * A sent session's first message, self-contained: the task (the instruction), then where it came from and the end of
 * the turn it came from, fenced as Orbit's context (data, not instructions: each line sanitized, the turn through
 * safeBlock), then how to finish. No fence when nothing about the source is known.
 */
export function firstMessage(task: { text: string; sourceTitle: string | null; sourceFolder: string | null; turn: string | null }): string {
  const { sourceTitle: title, sourceFolder: folder } = task
  const turn = task.turn?.trim() ? safeBlock(endOf(task.turn.trim(), TURN_EXCERPT_MAX), TURN_EXCERPT_MAX) : ''
  const facts = [
    ...(title !== null ? [`Session it came up in: ${cleanItem(title)}`] : []),
    ...(folder !== null ? [`Folder: ${cleanItem(folder)}`] : []),
    ...(turn ? [`End of that session's turn:\n${turn}`] : []),
  ]
  return joinParagraphs(
    task.text,
    facts.length ? [...CONTEXT_OPENER, ...facts, '</orbit_context>'].join('\n') : '',
    'When done, say so plainly in your final message.',
  )
}

/**
 * Gathers the sessions just started on Home under the task group's name: they join its Home group while that is live;
 * otherwise a new Home group holds this send's sessions alone, when they are two or more (at most GROUP_KEYS_MAX), so
 * earlier sends' sessions Chad took out of a group or dismissed stay where he left them. Records the Home group on the
 * task group (null when none was made) and returns it.
 */
function gatherOnHome(deps: TaskGroupsDeps, group: { id: string; name: string; boardGroupId: string | null }, runIds: string[]): string | null {
  const { db } = deps
  return transaction(db, () => {
    const keys = runIds.map((id) => runCardKey(db, id)).filter((k): k is string => k !== null)
    const home = group.boardGroupId
    if (home !== null && isLiveGroup(db, home)) {
      for (const key of keys) {
        try {
          joinGroup(db, key, home)
        } catch (err) {
          // A full group (GROUP_KEYS_MAX) refuses before writing anything; the session stays on its own card.
          deps.log?.(`[orbit] session ${key} stays out of Home group ${home}: ${errorMessage(err)}`)
        }
      }
      return home
    }
    const fresh = [...new Set(keys)].slice(0, GROUP_KEYS_MAX)
    const boardGroupId = fresh.length >= 2 ? makeGroup(db, fresh, group.name).id : null
    setBoardGroup(db, group.id, boardGroupId)
    return boardGroupId
  })
}

type Sent = { todoId: string; runId: string }
type Refused = { todoId: string; error: string }

/** The screen id the dialog showed for a task, when it is a screen of that task; null otherwise (ignored, never refused). */
function shownScreen(db: DatabaseSync, screens: SendRequest['screens'], todoId: string): string | null {
  if (!Object.hasOwn(screens, todoId)) return null
  const screenId = screens[todoId]
  return stmt(db, 'SELECT 1 FROM task_screens WHERE id = ? AND todo_id = ?').get(screenId, todoId) ? screenId : null
}

/**
 * Screen and send: one session per ticked task on the given choice, its first message from firstMessage, each start
 * recorded as a send (with the screen the dialog showed for it), each held task as held. A ticked task is refused, by
 * itself, when it is no longer open, no longer in this group, already sent (a task whose session failed is not), being
 * sent by an overlapping send, or has no folder left (or its folder cannot be read); a start that fails (rejected, or
 * its run failed to start) is named the same way, and the others still go. A session that started is reported started
 * even when recording its send or a hold fails (logged). The started sessions are then gathered on Home (gatherOnHome).
 * Throws before anything starts for an unknown group or a choice parseNewSession refuses.
 */
export async function sendGroup(deps: TaskGroupsDeps, req: SendRequest): Promise<SendResult> {
  const { db } = deps
  const group = getTaskGroup(db, req.groupId)
  const base = { ...req.choice, permissionProfile: req.permissionProfile }
  // Checks the choice alone before anything starts: each task's own folder is checked per task below, so a folder
  // parseNewSession accepts (the scratch marker) stands in here.
  if (parseNewSession({ ...base, folder: SCRATCH }).provider === 'copilot')
    throw new Error('Start Copilot interactively in the Mac composer.')
  // The extras are checked once, before anything starts: a gone one refuses the whole send (never trimmed). Each task
  // then drops an extra that is its own folder (dropMain), checked once per distinct folder, since main refuses an extra
  // equal to the session's main folder.
  const extras = await validateExtraFolders(null, req.extraFolders)
  const perFolder = new Map<string, Promise<string[]>>()
  const extrasFor = (folder: string): Promise<string[]> => {
    let kept = perFolder.get(folder)
    if (!kept) perFolder.set(folder, (kept = validateExtraFolders(folder, extras, { dropMain: true })))
    return kept
  }
  const exists = deps.exists ?? usableFolder
  const groupFolder = req.folder ?? group.folder
  const inGroup = new Map(openTodosInGroup(db, group.id).map((t) => [t.id, t]))
  const ticked = [...new Set(req.todoIds)]
  const sources = sourcesOf(db, ticked.filter((id) => inGroup.has(id)))
  const open = new Set(ticked.some((id) => !inGroup.has(id)) ? openTodos(db).map((t) => t.id) : [])
  const { sending } = inFlightOf(db)
  const results = await Promise.all(
    ticked.map(async (todoId): Promise<Sent | Refused> => {
      const t = inGroup.get(todoId)
      if (!t) return { todoId, error: open.has(todoId) ? 'It is no longer in this group' : 'It is no longer open' }
      // A task whose session failed counts as unsent: it can be sent again.
      if (!isUnsent(t)) return { todoId, error: 'It was already sent' }
      // Claimed before the first await, so a send that overlaps this one sees it.
      if (sending.has(todoId)) return { todoId, error: 'It is already being sent' }
      sending.add(todoId)
      // Released when the task ends unsent, or sent and recorded; a send recorded failing keeps it claimed.
      let release = true
      try {
        const source = sources.get(todoId) ?? NO_SOURCE
        const where = await resolveTaskFolder(source.folder, groupFolder, exists)
        if (where.folder === null) {
          return { todoId, error: where.reason === 'gone' ? 'Its folder is gone: choose a folder for the group' : 'It has no folder: choose a folder for the group' }
        }
        const text = firstMessage({ text: t.text, sourceTitle: source.title, sourceFolder: source.folder, turn: source.turn })
        const extraFolders = extras.length ? await extrasFor(where.folder) : []
        const run = await startSession(deps.sessions, { ...base, folder: where.folder, text, images: [], extraFolders })
        // A start the adapter refused resolves with the run failed: nothing is working on the task.
        if (run.status === 'failed') return { todoId, error: run.error ?? 'Its session failed to start' }
        try {
          recordSend(db, todoId, 'sent', run.id, shownScreen(db, req.screens, todoId))
        } catch (err) {
          // The session is working on it: it stays claimed so no later send in this run of Orbit starts it again.
          release = false
          deps.log?.(`[orbit] recording task ${todoId}'s send to run ${run.id} failed: ${errorMessage(err)}`)
        }
        return { todoId, runId: run.id }
      } catch (err) {
        return { todoId, error: errorMessage(err) }
      } finally {
        if (release) sending.delete(todoId)
      }
    }),
  )
  const tickedSet = new Set(ticked)
  for (const id of new Set(req.held)) {
    if (!inGroup.has(id) || tickedSet.has(id)) continue
    // Sessions may have started: a hold that fails to record is logged, never a rejected send.
    try {
      recordSend(db, id, 'held', null, shownScreen(db, req.screens, id))
    } catch (err) {
      deps.log?.(`[orbit] recording task ${id} as held failed: ${errorMessage(err)}`)
    }
  }
  const started = results.filter((r): r is Sent => 'runId' in r)
  const failed = results.filter((r): r is Refused => 'error' in r)
  let boardGroupId = group.boardGroupId !== null && isLiveGroup(db, group.boardGroupId) ? group.boardGroupId : null
  if (started.length) {
    try {
      boardGroupId = gatherOnHome(deps, group, started.map((s) => s.runId))
    } catch (err) {
      deps.log?.(`[orbit] gathering task group ${group.id}'s sessions on Home failed: ${errorMessage(err)}`)
    }
  }
  return { started, failed, boardGroupId }
}
