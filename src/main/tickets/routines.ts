/**
 * Claude cloud routines as a session's own RemoteTrigger calls returned them (Orbit holds no claude.ai login of its
 * own). The tool's result is `HTTP <status>` on its first line and the API's JSON after it: `list` gives every routine,
 * `get`, `create` and `update` one (`{trigger}`), and `list_runs` one routine's recent runs. A scheduled create can
 * append a confirmation after the JSON. Only what a row shows is kept: never the routine's prompt, its connectors
 * or its failure text.
 */
import { isRecord } from '../../shared/guards'
import { STANDING_RUNS_MAX } from '../../shared/standing'
import { oneLine } from '../../shared/text'
import { httpUrl } from '../../shared/urls'
import { parseJsonObject } from '../jsonl'
import { isoAt } from '../outside/thread/tail'

/** The Claude Code tool that manages cloud routines. */
const ROUTINE_TOOL = 'RemoteTrigger'

/** Text every line naming the tool contains (its name as a JSON string): a line without it calls no RemoteTrigger. */
export const ROUTINE_TOOL_MARK = `"${ROUTINE_TOOL}"`

/** How much of a routine's name, and of a status or reason, is kept. */
const ROUTINE_NAME_MAX = 200
const ROUTINE_FIELD_MAX = 80

/** The actions whose results name routines or their runs. */
const ROUTINE_ACTIONS = ['list', 'get', 'create', 'update', 'list_runs'] as const
type RoutineAction = (typeof ROUTINE_ACTIONS)[number]

/** A routine's last run, as its trigger said. */
export interface RoutineLastRun {
  /** As the API names it, like ROUTINE_RUN_STATUS_SUCCEEDED; null when it did not say. */
  status: string | null
  firedAt: string | null
  finishedAt: string | null
  /** The cloud session the run started (the id list_runs gives the run). */
  sessionId: string | null
}

/** A routine as one result showed it. */
export interface Routine {
  id: string
  name: string
  /** Its cron expression; null for a routine that runs once. */
  cron: string | null
  enabled: boolean | null
  endedReason: string | null
  suspensionReason: string | null
  /** Undefined when the result did not carry the field (a list leaves out next_run_at, a create has no last_run):
   *  the stored value then stands. */
  nextRunAt?: string | null
  lastRun?: RoutineLastRun | null
}

/** One run of a routine, as list_runs showed it. */
export interface RoutineRun {
  id: string
  status: string | null
  workerStatus: string | null
  createdAt: string | null
  /** Its page: always an https claude.ai URL (routineUrl); null when the result gave none. */
  url: string | null
}

/** What one session's record showed of its RemoteTrigger results, each at its result line's time (epoch ms). */
export interface RoutineFinds {
  routines: { routine: Routine; at: number }[]
  /** Each complete `list` (its first page, with no further page): the ids it held. A routine a newer complete list leaves out is gone. */
  lists: { ids: string[]; at: number }[]
  /** A routine's recent runs, newest first, at most STANDING_RUNS_MAX. */
  runs: { routineId: string; runs: RoutineRun[]; at: number }[]
}

export const noRoutineFinds = (): RoutineFinds => ({ routines: [], lists: [], runs: [] })

/** What a pending RemoteTrigger call is waiting to read; null for a call whose result names no routine. */
export interface RoutineCall {
  action: RoutineAction
  /** The routine a list_runs call asked about, for a result that does not repeat it. */
  routineId: string | null
  /** The call asked for a listing's first page (it passed no cursor): only a list from there can hold every routine. */
  firstPage: boolean
}

export function routineCall(name: unknown, input: unknown): RoutineCall | null {
  if (name !== ROUTINE_TOOL || !isRecord(input)) return null
  const action = (ROUTINE_ACTIONS as readonly unknown[]).includes(input.action) ? (input.action as RoutineAction) : null
  return action ? { action, routineId: str(input.trigger_id), firstPage: str(input.cursor) === null } : null
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const short = (v: unknown): string | null => (typeof v === 'string' && oneLine(v, ROUTINE_FIELD_MAX)) || null

/** `raw` when it is an https page on claude.ai itself: the only links a routine opens. */
export function routineUrl(raw: unknown): string | null {
  const url = httpUrl(raw)
  return url?.protocol === 'https:' && url.hostname === 'claude.ai' ? url.href : null
}

/** A create can end with a blank line and Claude's confirmation. The timing prose can vary. */
function confirmedCreate(raw: string): Record<string, unknown> | null {
  const lines = raw.trimEnd().split('\n')
  if (/^→\s*Connectors:\s*\S/.test(lines.at(-1)?.trim() ?? '')) lines.pop()
  const manage = lines.pop()?.trim() ?? ''
  const scheduled = lines.pop()?.trim() ?? ''
  const id = /^→\s*View\/manage:\s*https:\/\/claude\.ai\/code\/routines\/([^\s/?#]+)$/.exec(manage)?.[1]
  const cron = /^→\s*Scheduled:\s*next\s+run\s*\(cron\s+([^\s)][^)]*)\)/.exec(scheduled)?.[1].trimEnd()
  if (!id || !cron || lines.pop()?.trim() !== '') return null

  const body = parseJsonObject<unknown>(lines.join('\n'))
  if (!isRecord(body) || body.outcome !== 'CREATE_TRIGGER_OUTCOME_CREATED' || !isRecord(body.trigger)) return null
  return body.trigger.cron_expression === cron && body.trigger.id === id ? body : null
}

/** The JSON of a successful result (`HTTP 2xx`, then the body); null for an error, a refusal or another shape. */
function resultBody(text: string, action: RoutineAction): Record<string, unknown> | null {
  const head = /^HTTP (\d{3})\b[^\n]*\n/.exec(text)
  if (!head || !head[1].startsWith('2')) return null
  const raw = text.slice(head[0].length)
  const body = parseJsonObject<unknown>(raw)
  if (isRecord(body)) return body
  return action === 'create' ? confirmedCreate(raw) : null
}

function toLastRun(v: unknown): RoutineLastRun | null {
  if (!isRecord(v)) return null
  return { status: short(v.status), firedAt: isoAt(v.fired_at), finishedAt: isoAt(v.finished_at), sessionId: str(v.session_id) }
}

function toRoutine(v: unknown): Routine | null {
  if (!isRecord(v)) return null
  const id = str(v.id)
  if (!id) return null
  return {
    id,
    name: (typeof v.name === 'string' && oneLine(v.name, ROUTINE_NAME_MAX)) || id,
    cron: str(v.cron_expression),
    enabled: typeof v.enabled === 'boolean' ? v.enabled : null,
    endedReason: short(v.ended_reason),
    suspensionReason: short(v.suspension_reason),
    ...('next_run_at' in v ? { nextRunAt: isoAt(v.next_run_at) } : {}),
    ...('last_run' in v ? { lastRun: toLastRun(v.last_run) } : {}),
  }
}

function toRun(v: unknown): RoutineRun | null {
  if (!isRecord(v)) return null
  const id = str(v.id)
  if (!id) return null
  return { id, status: short(v.status), workerStatus: short(v.worker_status), createdAt: isoAt(v.created_at), url: routineUrl(v.url) }
}

/** Runs newest first (a run of unknown time last; runs of the same time in the order given), at most STANDING_RUNS_MAX. */
export const newestRuns = <T extends RoutineRun>(runs: T[]): T[] =>
  runs
    .map((run, i) => ({ run, t: run.createdAt ? Date.parse(run.createdAt) : -Infinity, i }))
    .sort((a, b) => b.t - a.t || a.i - b.i)
    .slice(0, STANDING_RUNS_MAX)
    .map(({ run }) => run)

/** Adds what one RemoteTrigger result (its text pieces) showed, at its line's time `at`, to `finds`. */
export function addRoutineResult(call: RoutineCall, texts: string[], at: number, finds: RoutineFinds): void {
  const body = resultBody(texts.join(''), call.action)
  if (!body) return
  if (call.action === 'list_runs') {
    const routineId = str(body.trigger_id) ?? call.routineId
    if (!routineId || !Array.isArray(body.data)) return
    finds.runs.push({ routineId, runs: newestRuns(body.data.map(toRun).filter((r): r is RoutineRun => r !== null)), at })
    return
  }
  const items = call.action === 'list' ? (Array.isArray(body.data) ? body.data : []) : [isRecord(body.trigger) ? body.trigger : body]
  const routines = items.map(toRoutine).filter((r): r is Routine => r !== null)
  for (const routine of routines) finds.routines.push({ routine, at })
  // Only a first page with no page after it is every routine: a later page (asked with a cursor) holds only its own,
  // and taken as the whole list it would mark the earlier pages' routines deleted.
  if (call.action === 'list' && call.firstPage && Array.isArray(body.data) && routines.length === items.length && body.has_more === false) {
    finds.lists.push({ ids: routines.map((r) => r.id), at })
  }
}
