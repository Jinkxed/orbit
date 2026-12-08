import type { Housekeeper, HousekeepingBackend, HousekeepingTask } from '../../src/main/housekeeping/index.ts'
import { agentMessageBlock } from '../../src/shared/untrusted.ts'
import type { SessionSample } from './sessions.ts'

/** The bake-off compares Claude and Codex housekeeping. */
export type BakeoffBackend = Extract<HousekeepingBackend, 'claude' | 'codex'>

export type Side = 'A' | 'B'
/** Each task, the session text it reads, and that text as Orbit sends it (judgeWaiting fences the agent's message). */
export const BAKEOFF_TASKS: { task: HousekeepingTask; source: 'firstUser' | 'lastAssistant'; prepare: (text: string) => string }[] = [
  { task: 'title', source: 'firstUser', prepare: (text) => text },
  { task: 'waiting', source: 'lastAssistant', prepare: agentMessageBlock },
]
/** How much of the input the report shows so Chad can judge the outputs. */
export const PREVIEW_CHARS = 200

export interface CallOutcome {
  text: string | null
  error: string | null
  ms: number
}

export interface BakeoffRow {
  id: string
  session: { folder: string; date: string; source: BakeoffBackend }
  task: HousekeepingTask
  inputPreview: string
  /** Which backend produced side A and side B in this row. Kept in results.json only, never in the page. */
  mapping: Record<Side, BakeoffBackend>
  A: CallOutcome
  B: CallOutcome
}

/** Randomized per row: which backend is shown as A. */
export function assignSides(rng: () => number = Math.random): Record<Side, BakeoffBackend> {
  return rng() < 0.5 ? { A: 'claude', B: 'codex' } : { A: 'codex', B: 'claude' }
}

function formatValue(task: HousekeepingTask, value: any): string {
  return task === 'title' ? String(value.title) : `waiting: ${String(value.waiting)}`
}

async function call(hk: Housekeeper, task: HousekeepingTask, input: string): Promise<CallOutcome> {
  const start = Date.now()
  try {
    const r = await hk.run<unknown>(task, input)
    return { text: formatValue(task, r.value), error: null, ms: r.ms }
  } catch (e) {
    return { text: null, error: e instanceof Error ? e.message : String(e), ms: Date.now() - start }
  }
}

export interface RunDeps {
  housekeepers: Record<BakeoffBackend, Housekeeper>
  rng?: () => number
  onRow?: (row: BakeoffRow, done: number, total: number) => void
}

/** Items run one after another; the two backends run in parallel per item. A failed call becomes an error row. */
export async function runBakeoff(sessions: SessionSample[], deps: RunDeps): Promise<BakeoffRow[]> {
  const rows: BakeoffRow[] = []
  const total = sessions.length * BAKEOFF_TASKS.length
  for (const [si, s] of sessions.entries()) {
    for (const { task, source, prepare } of BAKEOFF_TASKS) {
      const input = s[source]
      const [claude, codex] = await Promise.all([
        call(deps.housekeepers.claude, task, prepare(input)),
        call(deps.housekeepers.codex, task, prepare(input)),
      ])
      const mapping = assignSides(deps.rng)
      const by = { claude, codex }
      const row: BakeoffRow = {
        id: `s${si + 1}-${task}`,
        session: { folder: s.folder, date: s.date, source: s.backend },
        task,
        inputPreview: input.slice(0, PREVIEW_CHARS),
        mapping,
        A: by[mapping.A],
        B: by[mapping.B],
      }
      rows.push(row)
      deps.onRow?.(row, rows.length, total)
    }
  }
  return rows
}

export interface BackendSummary {
  ok: number
  errored: number
  medianMs: number | null
}

export function summarize(rows: BakeoffRow[]): Record<BakeoffBackend, BackendSummary> {
  const out = {} as Record<BakeoffBackend, BackendSummary>
  for (const b of ['claude', 'codex'] as const) {
    const calls = rows.map((r) => (r.mapping.A === b ? r.A : r.B))
    const ms = calls.filter((c) => !c.error).map((c) => c.ms).sort((x, y) => x - y)
    const mid = Math.floor(ms.length / 2)
    out[b] = {
      ok: ms.length,
      errored: calls.length - ms.length,
      medianMs: ms.length === 0 ? null : ms.length % 2 ? ms[mid]! : Math.round((ms[mid - 1]! + ms[mid]!) / 2),
    }
  }
  return out
}
