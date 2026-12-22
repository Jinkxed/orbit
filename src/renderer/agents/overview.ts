import { sessionPlacement, rowTitle, type SessionFamily } from '../../shared/outside'
import { NEEDS_YOU_LABEL } from '../../shared/status'
import type { OutsideRow } from '../../shared/types'
import type { Summary } from './weekly'

export const groups = {
  'needs-you': { label: 'Needs you', column: 'needs_you' },
  running: { label: 'Running', column: 'working' },
  ran: { label: 'Ran this week', column: 'recent' },
  idle: { label: 'Idle', column: 'previous' },
} as const
export type Group = keyof typeof groups
export const groupOrder = Object.keys(groups) as Group[]

export type RecentSession = {
  runId: string
  at: number
  title?: string
  waiting?: string
  waitingOn?: OutsideRow | null
  running: boolean
}

/** A persistent conversation can cover several turns. Quiet checks have no session at all.
 * Reuse the list until a linked board row changes, the snapshot changes or the minute turns. */
export function sessionReader(now: number) {
  const empty: RecentSession[] = []
  type Link = { row?: OutsideRow; family?: SessionFamily }
  const cache = new WeakMap<NonNullable<Summary['snapshot']>, {
    linked: Map<string, Link>
    sessions: RecentSession[]
  }>()
  return ({ snapshot }: Summary, byRun?: ReadonlyMap<string, OutsideRow>, active?: ReadonlyMap<string, SessionFamily>): RecentSession[] => {
    if (!snapshot) return empty
    const previous = cache.get(snapshot)
    if (previous) {
      let changed = false
      for (const [id, link] of previous.linked) {
        const family = active?.get(id)
        if (link.row !== byRun?.get(id) || link.family?.placement.column !== family?.placement.column ||
            link.family?.waitingOn !== family?.waitingOn) {
          changed = true
          break
        }
      }
      if (!changed) return previous.sessions
    }
    const linked = new Map<string, Link>()
    const sessions: RecentSession[] = []
    function add(runId: string | null | undefined, at?: number) {
      if (!runId || linked.has(runId)) return
      const run = byRun?.get(runId)
      const family = active?.get(runId)
      linked.set(runId, { row: run, family })
      if (at === undefined && !run) return
      const placement = family?.placement ?? (run && sessionPlacement(run, now))
      const waiting = placement?.column === 'needs_you'
        ? (placement.reason ? NEEDS_YOU_LABEL[placement.reason] : 'Needs you') : undefined
      sessions.push({
        runId, at: at ?? Date.parse(run!.lastActivityAt), title: run && rowTitle(run),
        waiting, waitingOn: family?.waitingOn, running: placement?.column === 'working',
      })
    }
    for (const attempt of snapshot.history) add(attempt.runId, attempt.at)
    add(snapshot.runId)
    cache.set(snapshot, { linked, sessions })
    return sessions
  }
}

export function groupOf(row: Summary, sessions: RecentSession[] = []): Group {
  if (row.external) {
    const state = row.external.state
    if (state === 'failed' || state === 'needs-you') return 'needs-you'
    if (state === 'running') return 'running'
  } else {
    const last = row.snapshot?.history[0]?.outcome
    if (!row.snapshot || row.snapshot.needsApproval || last === 'failed' || last === 'interrupted' || sessions.some(s => s.waiting)) return 'needs-you'
    if (last === 'starting' || sessions.some(s => s.running)) return 'running'
  }
  return row.runs ? 'ran' : 'idle'
}
