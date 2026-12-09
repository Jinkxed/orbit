import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import { isTodoKind } from '../../shared/todos'
import type { Housekeeper, KindTasksOutput } from '../housekeeping/types'
import { transaction } from '../store/db'
import { closeChecksOfDoneSessions, markKindLabeled, unlabeledTodos, updateTodo } from '../store/todos'
import { sourcesOf } from '../taskGroups'

/** The open tasks one kind_tasks call labels at most. */
export const KIND_CHUNK = 40

export interface RelabelDeps {
  db: DatabaseSync
  /** The housekeeper now, or null when housekeeping is off (or Orbit is quitting). */
  housekeeper: () => Housekeeper | null
  /** Runs one housekeeping call in the shared model-call slots; default: runs it at once. */
  limit?<T>(fn: () => Promise<T>): Promise<T>
  /** Tells the windows the tasks changed (the 'todos' broadcast); called after each chunk that changed one. */
  notify(): void
  log?(message: string): void
}

/**
 * Labels the open tasks that never had a kind (unlabeledTodos: made before kinds existed), run at each launch: each is
 * asked about in chunks of KIND_CHUNK (manual tasks stay yours), and each answered non-yours kind is applied in one
 * batch (undoBatch reverses it). A task answered yours keeps its kind and gets kind_at (no event: nothing visible
 * changed), so it is not asked again. A task a chunk makes a check for a session already marked done closes after
 * that chunk, in its own write under the done mark's batch (closeChecksOfDoneSessions): undoing the relabel batch then
 * restores its kind and leaves it closed, as yours, in Done this week, where that close is undone on its own. Each
 * chunk that changed a task calls `notify`. The housekeeper is read when a
 * chunk's call slot opens (`limit`), so one turned off meanwhile is asked nothing. An answer is never trusted: an id
 * not asked, a task closed, deleted, given a kind or whose text changed while its chunk was asked, or a malformed entry
 * leaves its task as it was. Whatever stays unlabeled (left out of an answer, rejected, closed during the pass and
 * reopened later, or not reached after a failure: housekeeping off, a call failing, which stops the pass) is asked
 * about at the next launch; chunks already applied stay. Resolves 'skipped' with no call when nothing is unlabeled.
 */
export async function relabelKinds(deps: RelabelDeps): Promise<'done' | 'skipped' | 'failed'> {
  const { db } = deps
  // A task the Tasks session or Chad labeled (unlabeledTodos) is never asked about again.
  const tasks = unlabeledTodos(db)
  if (tasks.length === 0) return 'skipped'
  const batchId = randomUUID()
  try {
    for (let i = 0; i < tasks.length; i += KIND_CHUNK) {
      const chunk = tasks.slice(i, i + KIND_CHUNK)
      const sent = new Map(chunk.map((t) => [t.id, t.text]))
      const sources = sourcesOf(db, chunk.map((t) => t.id))
      const input = JSON.stringify({ tasks: chunk.map((t) => ({ id: t.id, text: t.text, source: sources.get(t.id)?.title ?? null })) })
      const run = () => {
        const hk = deps.housekeeper()
        if (!hk) throw new Error('housekeeping is off')
        return hk.run<KindTasksOutput>('kind_tasks', input)
      }
      const { value } = await (deps.limit ? deps.limit(run) : run())
      const applied = transaction(db, () => {
        // The chunk's tasks still open and unlabeled, with the text that was asked about, now that the answer is back:
        // the only ones it may label.
        const asked = new Set(unlabeledTodos(db, chunk.map((t) => t.id)).filter((t) => sent.get(t.id) === t.text).map((t) => t.id))
        const answered = new Set<string>()
        const now = Date.now()
        for (const entry of value.tasks) {
          const e = entry as { id?: unknown; kind?: unknown } | null
          if (typeof e?.id !== 'string' || !isTodoKind(e.kind)) continue
          if (!asked.has(e.id) || answered.has(e.id)) continue
          answered.add(e.id)
          if (e.kind === 'yours') markKindLabeled(db, e.id, now)
          else updateTodo(db, e.id, { kind: e.kind }, 'for_you', batchId)
        }
        return [...answered]
      })
      if (applied.length > 0) deps.notify()
      // A task it made a check for a session already marked done closes now, after the chunk, in the mark's batch. The
      // chunk has committed either way, so a failed close is logged and left to the check sweep, not the pass's failure.
      try {
        if (closeChecksOfDoneSessions(db, applied) > 0) deps.notify()
      } catch (err) {
        deps.log?.(`[orbit] relabeling could not close the checks of sessions marked done: ${errorMessage(err)}`)
      }
    }
  } catch (err) {
    deps.log?.(`[orbit] relabeling open tasks failed: ${errorMessage(err)}`)
    return 'failed'
  }
  return 'done'
}
