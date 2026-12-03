import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { msFromIso } from '../shared/dates'
import { errorMessage } from '../shared/errors'
import { scheduledMs, weekHours, weekStart, type WeekHours, type WorkSchedule } from '../shared/schedule'
import type { Provider } from '../shared/types'
import { inBatches, watchedLastTurn } from './outside/observe'
import type { ProviderHistory } from './providers/types'
import {
  drivenTurnMs,
  markTurnsRead,
  outsideTurnMs,
  pruneAgentTurns,
  sessionsToScan,
  upsertOutsideTurns,
  type OutsideTurn,
  type SessionToScan,
} from './store/agentTurns'
import { transaction } from './store/db'

/**
 * How far back the hours scan reads outside sessions and the ledger keeps their turns: a week (the most a week start is
 * ever behind now) and a day to spare (a daylight-saving shift). The week start moves (it follows the default agent's
 * weekly reset, and is Monday before the first usage read), so the ledger is kept against this fixed horizon and the
 * week start only bounds the sums.
 */
export const HOURS_HORIZON_MS = 8 * 24 * 60 * 60_000

/** How long a get() answers with the last result, while the schedule and the week's start are unchanged. */
export const HOURS_REUSE_MS = 30_000

/** What the hours scan reads of a session's record: its turns, oldest first, and whether another process runs its last. */
export type TurnsRecord = Pick<ProviderHistory, 'turns' | 'openElsewhere'>

/** Reads a provider's record of an outside session; null when no record is found for it. */
export type ReadTurns = (provider: Provider, nativeRef: string) => Promise<TurnsRecord | null>

/**
 * A session's turns as ledger rows: only what the record says. A turn its record shows no start for is left out. Each
 * ends at its recorded end; with none, a turn a later one follows ended where its record last shows it (lastAt: a turn
 * whose process died mid-turn, resumed hours later, is not counted through the gap), else at its start; the last one,
 * finished, ended at the session's last activity; and running (watchedLastTurn: one another process still runs is
 * running, whatever the record says), it stays open (outsideTurnMs decides how far an open turn counts). Each keeps the
 * provider's identity for it (turnId), by which the ledger counts a fork's copies of a turn once.
 */
function ledgerTurns(record: TurnsRecord, activity: number): OutsideTurn[] {
  const running = watchedLastTurn(record) === 'in_progress'
  const out: OutsideTurn[] = []
  for (const [i, t] of record.turns.entries()) {
    const startedAt = msFromIso(t.startedAt)
    if (startedAt === null) continue
    const last = i === record.turns.length - 1
    const recorded = msFromIso(t.endedAt)
    let endedAt: number | null
    if (last && running) endedAt = null
    else if (recorded !== null) endedAt = recorded
    else if (last) endedAt = Math.max(startedAt, activity)
    else endedAt = Math.max(startedAt, msFromIso(t.lastAt) ?? startedAt)
    out.push({ startedAt, endedAt, turnKey: t.turnId ?? null })
  }
  return out
}

/**
 * Reads into the ledger the turns of every Claude and Codex session (listed, or one Orbit has a run on) active within
 * HOURS_HORIZON_MS of `now` whose activity moved past its last read (or that was never read; sessionsToScan); records
 * are read a few at a time (inBatches). A session
 * whose record cannot be read is logged and skipped, and one with no record found is skipped: neither is marked read, so
 * the next scan reads it again. The others are still stored. Then, in one transaction: every read session's turns and
 * read mark, and the pruning of what is past the horizon. Gemini's outside sessions are not listed by Orbit, so none are
 * read.
 */
export async function scanOutsideTurns(deps: {
  db: DatabaseSync
  readHistory: ReadTurns
  now?: number
  log?: (message: string) => void
}): Promise<void> {
  const { db, readHistory } = deps
  const now = deps.now ?? Date.now()
  const horizon = now - HOURS_HORIZON_MS
  const log = deps.log ?? console.warn
  const read: { session: SessionToScan; turns: OutsideTurn[] }[] = []
  await inBatches(sessionsToScan(db, horizon), () => false, async (session) => {
    try {
      // No record found (not written yet, or looked for before the shell's environment named its folder): read again.
      const record = await readHistory(session.provider, session.nativeRef)
      if (record) read.push({ session, turns: ledgerTurns(record, session.activity) })
    } catch (err) {
      log(`[orbit] agent hours: could not read the ${session.provider} session ${session.nativeRef}: ${errorMessage(err)}`)
    }
  })
  transaction(db, () => {
    for (const { session: s, turns } of read) {
      upsertOutsideTurns(db, s.provider, s.nativeRef, turns)
      markTurnsRead(db, s.provider, s.nativeRef, s.activity)
    }
    pruneAgentTurns(db, horizon)
  })
}

/** What a get() result is for: the schedule and the week start it was summed against. */
interface HoursKey {
  schedule: WorkSchedule
  start: number
}

const sameKey = (a: HoursKey, b: HoursKey): boolean => a.start === b.start && isDeepStrictEqual(a.schedule, b.schedule)

/**
 * This week's agent hours against the user's scheduled hours. A get() first brings the outside-session ledger up to
 * date (reading only sessions whose activity moved since their last read), then sums Orbit's runs and the ledger over
 * the week for its own schedule and week start. Calls made while a scan runs share it, so two scans never run at once.
 * A call within HOURS_REUSE_MS of the last result, with the same schedule and week start, answers that result. A scan
 * that fails is logged and the sums still come from what the ledger holds, so get() resolves whenever the database can
 * be read.
 */
export function createHours(deps: {
  db: DatabaseSync
  schedule(): WorkSchedule
  weeklyResetsAt(): number | null
  readHistory: ReadTurns
  now?: () => number
  log?: (message: string) => void
}): { get(): Promise<WeekHours> } {
  const { db } = deps
  const clock = deps.now ?? Date.now
  const log = deps.log ?? console.warn
  let scan: Promise<void> | null = null
  let last: (HoursKey & { at: number; hours: WeekHours }) | null = null

  return {
    async get() {
      const now = clock()
      const schedule = deps.schedule()
      const key: HoursKey = { schedule, start: weekStart(now, schedule, deps.weeklyResetsAt()) }
      if (last && now - last.at < HOURS_REUSE_MS && sameKey(last, key)) return last.hours
      scan ??= scanOutsideTurns({ db, readHistory: deps.readHistory, now, log })
        .catch((err: unknown) => log(`[orbit] agent hours: the outside-session scan failed: ${errorMessage(err)}`))
        .finally(() => (scan = null))
      await scan
      const agentMs = drivenTurnMs(db, key.start, now, now) + outsideTurnMs(db, key.start, now, now)
      const hours = weekHours(agentMs, scheduledMs(key.schedule, key.start, now), key.start)
      last = { ...key, at: now, hours }
      return hours
    },
  }
}
