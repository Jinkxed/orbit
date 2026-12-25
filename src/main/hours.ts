import type { DatabaseSync } from 'node:sqlite'
import { msFromIso } from '../shared/dates'
import { parseSchedule, SCHEDULE_KEY, weekBounds, type WeekHours } from '../shared/schedule'
import { OUTSIDE_STALE_AFTER_MS } from '../shared/status'
import type { Provider } from '../shared/types'
import { inBatches, watchedLastTurn } from './outside/observe'
import type { ProviderHistory } from './providers/types'
import {
  execution,
  markTurnsRead,
  pruneAgentTurns,
  sessionsToScan,
  upsertBackground,
  upsertOutsideTurns,
  type BackgroundBlock,
  type OutsideTurn,
  type SessionToScan,
} from './store/agentTurns'
import { stmt, transaction } from './store/db'
import { getSetting, HOURS_WAITS_SINCE } from './store/settings'

// Two calendar weeks can outlast fourteen 24-hour days when the clocks go back.
export const HOURS_HORIZON_MS = 15 * 24 * 60 * 60_000

/** A second view can share a recent scan between the renderer's minute ticks. */
export const HOURS_REUSE_MS = 30_000

/**
 * What the hours scan reads of a session's record: its turns, oldest first, whether another process runs its last, and
 * the background work it ran beside them.
 */
export type TurnsRecord = Pick<ProviderHistory, 'turns' | 'openElsewhere' | 'background'> & {
  /** Its background work could not all be read (a Codex sub-agent listing failed): what was read is stored, unmarked. */
  readAgain?: true
  /** Stable coverage gap. Recheck only when activity advances. */
  partial?: boolean
}

/**
 * Reads a provider's record of an outside session, with what it knows of its work since `since` (epoch ms, the scan's
 * horizon); null when no record is found for it.
 */
export type ReadTurns = (provider: Provider, nativeRef: string, since: number, through?: string) => Promise<TurnsRecord | null>

/** An unfinished turn can only use its own last observation. A later session write may belong to a child. */
function ledgerTurns(record: TurnsRecord, activity: number): OutsideTurn[] {
  const running = watchedLastTurn(record) === 'in_progress'
  const out: OutsideTurn[] = []
  for (const [i, t] of record.turns.entries()) {
    const startedAt = msFromIso(t.startedAt)
    if (startedAt === null) continue
    const last = i === record.turns.length - 1
    const recorded = msFromIso(t.endedAt)
    const seen = msFromIso(t.abandonedAt ?? t.lastAt)
    const open = last && running && recorded === null
    const interrupted = t.status === 'interrupted' || t.status === 'failed'
    const abandoned = interrupted && recorded !== null && recorded - (seen ?? startedAt) >= OUTSIDE_STALE_AFTER_MS
    const endedAt = open ? null : recorded ?? seen ?? startedAt
    const timing = {
      ...(t.pauses?.length ? { pauses: t.pauses } : {}),
      ...(open ? { last: seen ?? activity } : {}),
      ...(abandoned ? { cutoff: seen ?? startedAt } : {}),
      ...(!open && (recorded === null || abandoned) ? { partial: true } : {}),
    }
    out.push({ startedAt, endedAt, turnKey: t.turnId, timing: Object.keys(timing).length ? timing : undefined })
  }
  return out
}

/** No grace period or activity borrowed from the parent. Keep each worker separate until the final union. */
function backgroundBlocks(record: TurnsRecord): BackgroundBlock[] {
  const blocks: BackgroundBlock[] = []
  for (const span of record.background ?? []) {
    const startedAt = msFromIso(span.startedAt)
    const endedAt = msFromIso(span.endedAt ?? span.lastAt)
    if (startedAt === null || endedAt === null || endedAt <= startedAt) continue
    blocks.push({ key: span.id, startedAt, endedAt, timing: { worker: span.worker, pauses: span.pauses } })
  }
  return blocks
}

/** Keep unreadable sessions due and report their coverage gaps to the caller. */
export async function scanOutsideTurns(deps: {
  db: DatabaseSync
  readHistory: ReadTurns
  now?: number
  log?: (message: string) => void
  onGap?: (session: SessionToScan) => void
  onCoverage?: ((agentIds: string[]) => void) | undefined
}): Promise<void> {
  const { db, readHistory } = deps
  const now = deps.now ?? Date.now()
  const horizon = now - HOURS_HORIZON_MS
  const log = deps.log ?? console.warn
  const read: { session: SessionToScan; turns: OutsideTurn[]; blocks: BackgroundBlock[]; readAgain: boolean; partial: boolean }[] = []
  await inBatches(sessionsToScan(db, horizon), () => false, async (session) => {
    let incomplete = true
    try {
      // Revisit the latest closed turn and any open successor. A partial read or an
      // expanded window still needs the full record to establish coverage.
      const through = session.provider === 'codex' && stmt(db, `SELECT t.turn_key FROM agent_turns t
        JOIN agent_turn_reads r USING(provider, native_ref)
        WHERE t.provider='codex' AND t.native_ref=? AND r.partial=0 AND r.read_since<=?
          AND t.ended_at IS NOT NULL AND t.turn_key!=''
        ORDER BY t.started_at DESC, t.rowid DESC LIMIT 1`).get(session.nativeRef, horizon)?.['turn_key']
      const record = typeof through === 'string'
        ? await readHistory(session.provider, session.nativeRef, horizon, through)
        : await readHistory(session.provider, session.nativeRef, horizon)
      if (record) {
        const turns = ledgerTurns(record, session.activity)
        incomplete = !!record.readAgain
        const partial = !!record.partial || turns.length !== record.turns.length ||
          (record.background ?? []).some((b) => !b.startedAt || (!b.endedAt && !b.lastAt))
        read.push({ session, turns, blocks: backgroundBlocks(record), readAgain: incomplete, partial })
      }
    } catch {
      log(`[orbit] agent hours: could not read a ${session.provider} record`)
    }
    if (incomplete) deps.onGap?.(session)
  })
  transaction(db, () => {
    for (const { session: s, turns, blocks, readAgain, partial } of read) {
      upsertOutsideTurns(db, s.provider, s.nativeRef, turns)
      upsertBackground(db, s.provider, s.nativeRef, blocks)
      if (!readAgain) markTurnsRead(db, s.provider, s.nativeRef, s.mark, partial, horizon, s.activity)
    }
    pruneAgentTurns(db, horizon)
  })
  // A usage scan can finish first. Only a fresh managed turn needs this second
  // signal when the ledger supplies (or invalidates) evidence for its cost.
  if (deps.onCoverage && read.length) {
    const refs = read.map(({ session }) => [session.provider, session.nativeRef])
    const rows = stmt(db, `SELECT DISTINCT a.agent_id AS id FROM json_each(?) s
      JOIN runs r ON r.provider = json_extract(s.value, '$[0]') AND r.native_ref = json_extract(s.value, '$[1]')
      JOIN managed_attempts a ON a.run_id = r.id
      WHERE a.after_seq = 1 AND a.outcome = 'completed'`).all(JSON.stringify(refs))
    if (rows.length) deps.onCoverage(rows.map(row => String(row['id'])))
  }
}

export function createHours(deps: {
  db: DatabaseSync
  discoverOutsideSessions?(): Promise<boolean>
  onCoverage?: (agentIds: string[]) => void
  readHistory: ReadTurns
  now?: () => number
  log?: (message: string) => void
}): { get(): Promise<WeekHours> } {
  const { db } = deps
  const clock = deps.now ?? Date.now
  const log = deps.log ?? console.warn
  let pending: Promise<WeekHours> | null = null
  let last: { start: number; hours: WeekHours } | null = null
  const waitsSince = Number(getSetting(db, HOURS_WAITS_SINCE))

  async function read(now: number, timeZone: string, { start, previousStart }: ReturnType<typeof weekBounds>): Promise<WeekHours> {
    let partial = false
    let previousPartial = false
    try {
      const discovered = (await deps.discoverOutsideSessions?.()) !== false
      await scanOutsideTurns({
        db, readHistory: deps.readHistory, now, log, onCoverage: deps.onCoverage,
        onGap: (session) => {
          const row = stmt(db, 'SELECT session_started_at FROM external_sessions WHERE provider = ? AND native_ref = ?')
            .get(session.provider, session.nativeRef)
          const startedAt = Number(row?.session_started_at ?? -Infinity)
          if (session.mark >= start && startedAt < now) partial = true
          if (session.mark >= previousStart && startedAt < start) previousPartial = true
        },
      })
      if (!discovered) partial = previousPartial = true
    } catch {
      partial = previousPartial = true
      log('[orbit] agent hours: incomplete refresh')
    }
    const current = now > start ? execution(db, start, now, now, waitsSince) : null
    const previous = execution(db, previousStart, start, now, waitsSince)
    const hours: WeekHours = { agentMs: current?.agentMs ?? 0, previousAgentMs: previous.agentMs, asOf: now, timeZone }
    if (current && (partial || current.partial)) hours.partial = true
    if (previousPartial || previous.partial) hours.previousPartial = true
    last = { start, hours }
    return hours
  }

  return {
    async get() {
      const now = clock()
      const { timeZone } = parseSchedule(getSetting(db, SCHEDULE_KEY))
      const bounds = weekBounds(now, timeZone)
      while (pending) await pending
      if (last && last.start === bounds.start && last.hours.timeZone === timeZone &&
        now >= last.hours.asOf && now - last.hours.asOf < HOURS_REUSE_MS) return last.hours
      pending = read(now, timeZone, bounds).finally(() => (pending = null))
      return pending
    },
  }
}
