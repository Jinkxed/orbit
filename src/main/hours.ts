import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { msFromIso } from '../shared/dates'
import { errorMessage } from '../shared/errors'
import { parseSchedule, scheduledMs, weekHours, weekStart, type WeekHours, type WorkSchedule } from '../shared/schedule'
import { BACKGROUND_STALE_AFTER_MS, backgroundFresh } from '../shared/status'
import type { CliProvider, Provider } from '../shared/types'
import { inBatches, watchedLastTurn } from './outside/observe'
import type { ProviderHistory } from './providers/types'
import {
  drivenTurnMs,
  markTurnsRead,
  outsideTurnMs,
  pruneAgentTurns,
  sessionsToScan,
  upsertBackground,
  upsertOutsideTurns,
  type BackgroundBlock,
  type OutsideTurn,
  type SessionToScan,
} from './store/agentTurns'
import { stmt, transaction } from './store/db'

/**
 * The normal ledger horizon covers a full week plus a day for daylight-saving shifts. A late rollover temporarily
 * extends the scan through the closing week, then restores normal retention once its ratio is saved.
 */
export const HOURS_HORIZON_MS = 8 * 24 * 60 * 60_000

/** How long a get() answers with the last result, while the schedule and the week's start are unchanged. */
export const HOURS_REUSE_MS = 30_000

/**
 * What the hours scan reads of a session's record: its turns, oldest first, whether another process runs its last, and
 * the background work it ran beside them.
 */
export type TurnsRecord = Pick<ProviderHistory, 'turns' | 'openElsewhere' | 'background'> & {
  /** Its background work could not all be read (a Codex sub-agent listing failed): what was read is stored, unmarked. */
  readAgain?: true
}

/**
 * Reads a provider's record of an outside session, with what it knows of its work since `since` (epoch ms, the scan's
 * horizon); null when no record is found for it.
 */
export type ReadTurns = (provider: Provider, nativeRef: string, since: number) => Promise<TurnsRecord | null>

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
 * The session's background work (TurnsRecord.background) as ledger rows: its spans merged where they overlap or touch,
 * one row per merged block, named by its earliest span's identity, which a fork's copy of it shares (outsideTurnMs counts
 * a block only where it falls outside its session's turns). A span its own record times (ownRecord: a Codex sub-agent's
 * turn) counts as that record says: to its end, or while it runs, to its own last write. Any other counts as the board
 * shows it Working, by liveBackgroundJobs' rule: from its start, through each sign of life the record shows (its turns' starts, last lines
 * and ends, its own newest step, the session's last activity, its end) that comes within BACKGROUND_STALE_AFTER_MS of
 * the one before, and once finished, on for BACKGROUND_STALE_AFTER_MS past the last of those (up to its end), as the
 * board kept showing it; while it runs, up to its last such sign. So a job that died without a word never counts past
 * that stretch, however much later the session is used again. Once the session's process is known gone (`processGone`),
 * one its record still shows running died with it, as the board no longer shows it (liveJobs): it counts only to its own
 * newest step, and what an earlier read counted while the process ran stays (upsertBackground keeps a block's end).
 */
function backgroundBlocks(record: TurnsRecord, activity: number, processGone: boolean): BackgroundBlock[] {
  if (!record.background?.length) return []
  const signs = [activity]
  for (const t of record.turns) {
    for (const v of [t.startedAt, t.lastAt, t.endedAt]) {
      const ms = msFromIso(v)
      if (ms !== null) signs.push(ms)
    }
  }
  const spans: BackgroundBlock[] = []
  for (const span of record.background) {
    const start = msFromIso(span.startedAt)
    if (start === null) continue
    // A finished span's end is its last sign of life: what comes after it only runs the chain past the end it is held to.
    const end = msFromIso(span.endedAt)
    const last = end ?? msFromIso(span.lastAt)
    let reached = start
    if (span.ownRecord || (end === null && processGone)) reached = last ?? start
    else {
      for (const sign of (last === null ? [...signs] : [...signs, last]).sort((a, b) => a - b)) {
        if (sign <= reached) continue
        if (!backgroundFresh(reached, sign)) break
        reached = sign
      }
      // A finished job showed Working for BACKGROUND_STALE_AFTER_MS past its last sign of life, however quiet.
      if (end !== null) reached = Math.min(end, reached + BACKGROUND_STALE_AFTER_MS)
    }
    if (reached > start) spans.push({ key: span.id, startedAt: start, endedAt: reached })
  }
  spans.sort((a, b) => a.startedAt - b.startedAt)
  const blocks: BackgroundBlock[] = []
  for (const span of spans) {
    const open = blocks.at(-1)
    if (open && span.startedAt <= open.endedAt) open.endedAt = Math.max(open.endedAt, span.endedAt)
    else blocks.push(span)
  }
  return blocks
}

/**
 * Reads into the ledger the turns and background blocks of every Claude and Codex session (listed, or one Orbit has a run on) active since
 * the horizon (normally HOURS_HORIZON_MS before `now`) whose activity moved past its last read (or that was never read; sessionsToScan); records
 * are read a few at a time (inBatches). A session
 * whose record cannot be read is logged and skipped, and one with no record found is skipped: neither is marked read, so
 * the next scan reads it again. The others are still stored, and marked read unless their background work was only partly
 * read (TurnsRecord.readAgain: due again, yet never holding up the closing week). Then, in one transaction: every read
 * session's turns, blocks and read mark, and the pruning of what is past the horizon. Gemini's outside sessions are not listed by Orbit, so none are
 * read. False when a record needed for the closing week failed to read and the comparison must wait.
 */
export async function scanOutsideTurns(deps: {
  db: DatabaseSync
  readHistory: ReadTurns
  now?: number
  horizon?: number
  closing?: { start: number; end: number }
  log?: (message: string) => void
}): Promise<boolean> {
  const { db, readHistory } = deps
  const now = deps.now ?? Date.now()
  const horizon = deps.horizon ?? now - HOURS_HORIZON_MS
  const log = deps.log ?? console.warn
  let closingComplete = true
  const read: { session: SessionToScan; turns: OutsideTurn[]; blocks: BackgroundBlock[]; readAgain: boolean }[] = []
  await inBatches(sessionsToScan(db, horizon), () => false, async (session) => {
    try {
      // Missing records may never appear. Leave those sessions due for live reads, and close the week with the
      // evidence available. A thrown read error is retriable and can defer closing.
      const record = await readHistory(session.provider, session.nativeRef, horizon)
      if (record) {
        const blocks = backgroundBlocks(record, session.activity, session.processGone)
        read.push({ session, turns: ledgerTurns(record, session.activity), blocks, readAgain: record.readAgain === true })
      }
    } catch (err) {
      const closing = deps.closing
      if (closing && session.activity >= closing.start) {
        // A session known to have begun this week can't change last week's ratio. An unknown start may reach back.
        const row = stmt(db, 'SELECT session_started_at FROM external_sessions WHERE provider = ? AND native_ref = ?')
          .get(session.provider, session.nativeRef)
        if (!row?.session_started_at || Number(row.session_started_at) < closing.end) closingComplete = false
      }
      log(`[orbit] agent hours: could not read the ${session.provider} session ${session.nativeRef}: ${errorMessage(err)}`)
    }
  })
  transaction(db, () => {
    for (const { session: s, turns, blocks, readAgain } of read) {
      upsertOutsideTurns(db, s.provider, s.nativeRef, turns)
      upsertBackground(db, s.provider, s.nativeRef, blocks)
      if (!readAgain) markTurnsRead(db, s.provider, s.nativeRef, s.mark)
    }
    pruneAgentTurns(db, horizon)
  })
  return closingComplete
}

interface ReportingWeek {
  start: number
  schedule: WorkSchedule
  resetProvider: CliProvider | null
}

interface SavedWeek extends ReportingWeek {
  previousRatio: number | null
}

function savedWeek(db: DatabaseSync): SavedWeek | null {
  const row = db.prepare('SELECT week_start, schedule, reset_provider, previous_ratio FROM weekly_hours WHERE id = 1').get()
  return row ? {
    start: Number(row.week_start),
    schedule: parseSchedule(String(row.schedule)),
    resetProvider: row.reset_provider as CliProvider | null,
    previousRatio: row.previous_ratio as number | null,
  } : null
}

/**
 * On the first read after a week ends, count through the boundary using that week's last schedule. Keep just the
 * closing ratio alongside the new week. A change of reporting calendar or a skipped week has no comparable snapshot.
 * Reads take turns so rollover, pruning, and a concurrent schedule change happen in order.
 */
export function createHours(deps: {
  db: DatabaseSync
  schedule(): WorkSchedule
  /** Undefined while waiting for the first successful usage read; keep the saved boundary until it answers. */
  calendar(): { provider: CliProvider; resetsAt: number | null | undefined }
  discoverOutsideSessions?(): Promise<boolean>
  readHistory: ReadTurns
  now?: () => number
  log?: (message: string) => void
}): { get(): Promise<WeekHours> } {
  const { db } = deps
  const clock = deps.now ?? Date.now
  const log = deps.log ?? console.warn
  let saved = savedWeek(db)
  let pending: Promise<WeekHours> | null = null
  let last: { at: number; week: ReportingWeek; hours: WeekHours } | null = null

  function hoursBetween({ start, schedule }: ReportingWeek, end: number, now: number, previousRatio: number | null = null): WeekHours {
    const agentMs = drivenTurnMs(db, start, end, now) + outsideTurnMs(db, start, end, now)
    return weekHours(agentMs, scheduledMs(schedule, start, end), start, previousRatio)
  }

  async function read(now: number, week: ReportingWeek, reset: number | null): Promise<WeekHours> {
    const { schedule, start } = week
    const previousStart = weekStart(start - 1, schedule, reset)
    const closing = saved?.start === previousStart ? saved : null
    const horizon = now - HOURS_HORIZON_MS
    let previousRatio = saved?.start === start ? saved.previousRatio : null
    try {
      // A late reopening can put the beginning of the closing week outside the normal scan and prune horizon.
      const discovered = !closing || (await deps.discoverOutsideSessions?.()) !== false
      const complete = await scanOutsideTurns({
        db, readHistory: deps.readHistory, now, horizon: Math.min(horizon, closing?.start ?? horizon), log,
        ...(closing ? { closing: { start: closing.start, end: start } } : {}),
      })
      const ready = !closing || (discovered && complete)
      if (closing && ready) previousRatio = hoursBetween(closing, start, now).ratio
      const next = { ...week, previousRatio }
      if (ready && !isDeepStrictEqual(saved, next)) {
        transaction(db, () => {
          stmt(db, 'INSERT OR REPLACE INTO weekly_hours (id, week_start, schedule, reset_provider, previous_ratio) VALUES (1, ?, ?, ?, ?)')
            .run(start, JSON.stringify(schedule), next.resetProvider, previousRatio)
          if (closing && closing.start < horizon) pruneAgentTurns(db, horizon)
        })
        saved = next
      }
    } catch (err) {
      // Reads still answer from whatever the ledger holds. An unfinished rollover retries on the next read.
      log(`[orbit] agent hours: could not refresh weekly hours: ${errorMessage(err)}`)
    }
    const hours = hoursBetween(week, now, now, previousRatio)
    last = { at: now, week, hours }
    return hours
  }

  return {
    async get() {
      const now = clock()
      const schedule = deps.schedule()
      const { provider, resetsAt } = deps.calendar()
      while (pending) await pending
      const reset = resetsAt === undefined && saved?.resetProvider === provider ? saved.start : (resetsAt ?? null)
      const week = { start: weekStart(now, schedule, reset), schedule, resetProvider: reset === null ? null : provider }
      if (last && now >= last.at && now - last.at < HOURS_REUSE_MS && isDeepStrictEqual(week, last.week)) return last.hours
      pending = read(now, week, reset).finally(() => (pending = null))
      return pending
    },
  }
}
