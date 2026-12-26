import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import { FOR_YOU_ENABLED_AT_KEY } from '../../shared/foryou'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { runDisplayTitle } from '../../shared/runs'
import type { Provider, Run } from '../../shared/types'
import type { AppState } from '../outside/sources/types'
import type { ProviderHistory, ProviderHistoryTurn } from '../providers/types'
import { stmt, transaction } from '../store/db'
import { getMark, type Mark, queueInput, setMark } from '../store/followups'
import { getSetting, setSetting } from '../store/settings'
import type { RunHooks } from '../supervisor'
import { readForYouMode } from './settings'

/** A queued turn's answer keeps at most this many characters, from the end (where the outcome usually is). */
export const FINAL_TEXT_MAX = 4_000

/**
 * A turn's key: the first 16 hex characters of SHA-256 over its end time and final answer. Some turns have no id,
 * and Codex keeps whole seconds, so the answer tells apart turns that end in the same second.
 */
export const turnKey = (endedAt: string, assistantFinal: string): string =>
  createHash('sha256').update(`${endedAt}\n${assistantFinal}`).digest('hex').slice(0, 16)

/** The tracked work a history belongs to: an outside session's row or a run, and what a queued item says of it. */
export interface QueueTarget {
  kind: 'session' | 'run'
  /** The external_sessions or runs row that holds the mark. */
  id: string
  provider: Provider
  nativeRef: string
  title: string | null
  folder: string | null
}

/** A run as a queue target, when it has a session to read. */
export const runTarget = (run: Run): QueueTarget | null =>
  run.nativeRef
    ? { kind: 'run', id: run.id, provider: run.provider, nativeRef: run.nativeRef, title: runDisplayTitle(run), folder: run.folder || null }
    : null

/** A tracked outside session (not filed) as a queue target. */
export const sessionTarget = (s: Pick<QueueTarget, 'id' | 'provider' | 'nativeRef' | 'title' | 'folder'>): QueueTarget => ({
  kind: 'session',
  id: s.id,
  provider: s.provider,
  nativeRef: s.nativeRef,
  title: s.title,
  folder: s.folder,
})

/** When Tasks was first on, set now if it never was; the first sighting queues turns that ended since then. */
function enabledAt(db: DatabaseSync): number {
  const stored = Number(getSetting(db, FOR_YOU_ENABLED_AT_KEY))
  if (Number.isFinite(stored) && stored > 0) return stored
  const now = Date.now()
  setSetting(db, FOR_YOU_ENABLED_AT_KEY, String(now))
  return now
}

const isForYouSession = (db: DatabaseSync, nativeRef: string): boolean =>
  stmt(db, 'SELECT 1 FROM for_you_session WHERE native_ref = ?').get(nativeRef) !== undefined

interface Ending {
  turn: ProviderHistoryTurn & { assistantFinal: string; endedAt: string }
  index: number
  key: string
}

/**
 * The completed turns after the mark, oldest first. Keys are hashed from the newest turn back only until the mark's
 * own turn is reached, so a record with nothing new costs one hash. When the record does not show the mark's turn
 * (it fell out of the read window, an older record landed late, or the mark holds only a time), those that ended
 * after the mark's time; with no mark time (none had completed, or a first sighting), every one.
 */
function endingsAfter(history: ProviderHistory, mark: Mark): Ending[] {
  const after: Ending[] = []
  for (let index = history.turns.length - 1; index >= 0; index--) {
    const t = history.turns[index]!
    if (t.status !== 'completed' || t.assistantFinal === null || t.endedAt === null) continue
    const key = turnKey(t.endedAt, t.assistantFinal)
    if (key === mark.key) return after.reverse()
    after.push({ turn: { ...t, assistantFinal: t.assistantFinal, endedAt: t.endedAt }, index, key })
  }
  after.reverse()
  if (mark.endedAt === null) return after
  const since = Date.parse(mark.endedAt)
  return after.filter((e) => Date.parse(e.turn.endedAt) > since)
}

function markOf(ending: Ending | undefined): Mark {
  return ending ? { key: ending.key, endedAt: ending.turn.endedAt, ...(ending.turn.turnId && { turnId: ending.turn.turnId }) } : NO_MARK
}

/** Older marks and turns completed while Tasks was off have only a time to page back to.
 * A filed run also imports messages, including every turn in the last imported second. */
export function historyThrough(db: DatabaseSync, target: QueueTarget, importedThrough?: number | null) {
  if (target.provider !== 'codex') return
  let mark
  try {
    mark = getMark(db, target)
  } catch {
    // A damaged mark must not block observation. The queue reports the failure after the read.
    return
  }
  if (!mark?.endedAt) return
  if (importedThrough == null && mark.turnId) return mark.turnId
  return Math.min(Date.parse(mark.endedAt), importedThrough ?? Infinity)
}

const NO_MARK: Mark = { key: null, endedAt: null }

/**
 * Queues the history's completed turns that came after the target's mark (followups_through) as todo_inputs for the
 * Tasks session, and moves the mark to the newest. On the first sighting, the turns that ended at or after the
 * moment Tasks was first enabled (foryou.enabled_at) are queued and older ones are only marked: no backfill, and
 * no lost first turn of a session that started since. Interrupted, failed and in-progress turns are skipped, and
 * so is a completed turn with no recorded end (its key would change once the end is recorded). The app's summary
 * and wrap-up describe the session's latest turn, so they ride on the newest queued turn only, and only when it is
 * the record's last. While Tasks is off nothing is queued but the mark still advances, so turning it back on never
 * backfills; the Tasks session's own record, and those of a provider whose turns Orbit does not analyze (the dot's,
 * PROVIDER_TRAITS), are never queued or marked. Unique on (native_ref, turn_key), so a re-read queues nothing twice.
 * Returns how many were queued.
 */
export function queueTurnEndings(db: DatabaseSync, target: QueueTarget, history: ProviderHistory, appState?: AppState): number {
  if (!PROVIDER_TRAITS[target.provider].analyzed || isForYouSession(db, target.nativeRef)) return 0
  const off = readForYouMode(db) === 'off'
  const since = off ? null : enabledAt(db)
  return transaction(db, () => {
    const mark = getMark(db, target)
    if (mark === null) return 0
    let fresh: Ending[]
    let newest: Ending | undefined
    if (mark === undefined) {
      // A first sighting queues what ended since Tasks was enabled (nothing while off) and marks the rest.
      const endings = endingsAfter(history, NO_MARK)
      newest = endings.at(-1)
      fresh = since === null ? [] : endings.filter((e) => Date.parse(e.turn.endedAt) >= since)
      if (fresh.length === 0) {
        setMark(db, target, markOf(newest))
        return 0
      }
    } else {
      fresh = endingsAfter(history, mark)
      newest = fresh.at(-1)
      if (!newest) return 0
    }
    const moved = markOf(newest)
    // While off, the mark still moves: turning Tasks back on never backfills what finished meanwhile.
    if (off) {
      setMark(db, target, moved)
      return 0
    }
    const now = Date.now()
    const last = history.turns.length - 1
    let queued = 0
    for (const [i, e] of fresh.entries()) {
      const app = i === fresh.length - 1 && e.index === last ? appState : undefined
      const input = {
        provider: target.provider,
        native_ref: target.nativeRef,
        turn_key: e.key,
        session_title: target.title,
        folder: target.folder,
        final_text: e.turn.assistantFinal.slice(-FINAL_TEXT_MAX),
        app_summary: app?.summary ? JSON.stringify(app.summary) : null,
        wrap_up: app?.wrapUp ?? null,
      }
      if (queueInput(db, input, randomUUID(), now)) queued++
    }
    setMark(db, target, moved)
    return queued
  })
}

export interface ForYouHookDeps {
  /** The run's provider record, read through its adapter. */
  readHistory(provider: Provider, nativeRef: string, through?: string | number): Promise<ProviderHistory | null>
  log(message: string): void
}

/**
 * The supervisor hooks that queue Orbit's own runs' turn endings. A new run starts a fresh session, so it is marked
 * seen with no turn yet and its first completed turn is queued; each completed turn then reads the run's record
 * through its adapter and queues what is new. Only analyzed providers are marked or read, and a history read needs
 * a native ref. While Tasks is off the mark moves to now without a history read, so turning Tasks back on never
 * backfills. A read that fails is logged.
 */
export function forYouRunHooks(db: DatabaseSync, deps: ForYouHookDeps): RunHooks {
  return {
    onRunStarted(run) {
      if (!PROVIDER_TRAITS[run.provider].analyzed) return
      const holder = { kind: 'run' as const, id: run.id }
      if (getMark(db, holder) === undefined) setMark(db, holder, NO_MARK)
    },
    onTurnCompleted(run) {
      const target = runTarget(run)
      if (!target || !PROVIDER_TRAITS[target.provider].analyzed || isForYouSession(db, target.nativeRef)) return
      if (readForYouMode(db) === 'off') return setMark(db, target, { key: null, endedAt: new Date().toISOString() })
      const through = historyThrough(db, target)
      const read = through === undefined ? deps.readHistory(target.provider, target.nativeRef) : deps.readHistory(target.provider, target.nativeRef, through)
      void read
        .then((history) => {
          if (history) queueTurnEndings(db, target, history)
        })
        .catch((err: unknown) => deps.log(`[orbit] queuing run ${run.id}'s turn for Tasks failed: ${errorMessage(err)}`))
    },
  }
}
