import { sessionPlacement, rowTitle, type Placement, type SessionFamily } from '../../shared/outside'
import { NEEDS_YOU_LABEL } from '../../shared/status'
import type { DraftList } from '../../shared/portableAgents'
import type { StandingList } from '../../shared/standing'
import type { OutsideRow } from '../../shared/types'
import { sameData } from '../state/shareRows'
import type { Summary } from './weekly'

export const groups = {
  'needs-you': { label: 'Needs you', column: 'needs_you' },
  running: { label: 'Running', column: 'working' },
  assistants: { label: 'Personal Assistants', column: null },
  ran: { label: 'Ran this week', column: 'recent' },
  idle: { label: 'Idle', column: 'previous' },
} as const
type OverviewSection = keyof typeof groups
export type Group = Exclude<OverviewSection, 'assistants'>
export const sectionOrder = Object.keys(groups) as OverviewSection[]

export type RecentSession = {
  runId: string
  at: number
  title?: string
  tickets?: OutsideRow['tickets']
  waiting?: string
  waitingOn?: OutsideRow | null
  running: boolean
}

function waitingLabel(placement: Placement | null | undefined) {
  return placement?.column === 'needs_you'
    ? (placement.reason ? NEEDS_YOU_LABEL[placement.reason] : 'Needs you') : undefined
}

function* linkedRuns(snapshot: NonNullable<Summary['snapshot']>) {
  for (const { runId, at } of snapshot.history) if (runId) yield { runId, at }
  if (snapshot.runId) yield { runId: snapshot.runId, at: undefined }
}

/** Look up linked runs only. Managed parents inherit a waiting side session through their family. */
export function linkedWaits(ids: ReadonlySet<string>, byRun: ReadonlyMap<string, OutsideRow>,
  active: ReadonlyMap<string, SessionFamily>, now: number) {
  const waits: Record<string, string> = Object.create(null)
  for (const id of ids) {
    const family = active.get(id)
    const row = byRun.get(id)
    if (!family && !row?.needsYou && !row?.managedReview) continue
    const reason = waitingLabel(family?.placement ?? (row && sessionPlacement(row, now)))
    if (reason) waits[id] = reason
  }
  return waits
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
      const waiting = waitingLabel(placement)
      sessions.push({
        runId, at: at ?? Date.parse(run!.lastActivityAt), title: run && rowTitle(run), tickets: run?.tickets,
        waiting, waitingOn: family?.waitingOn, running: placement?.column === 'working',
      })
    }
    for (const { runId, at } of linkedRuns(snapshot)) add(runId, at)
    cache.set(snapshot, { linked, sessions })
    return sessions
  }
}

/** Both the global indicators and Overview use this rule, independent of filters and weekly ROI. */
export function attentionReason({ external, snapshot }: Pick<Summary, 'external' | 'snapshot'>, waiting?: string) {
  if (external) return external.state === 'failed' ? 'Failed' : external.state === 'needs-you' ? 'Review run' : null
  if (!snapshot) return 'Review draft'
  if (waiting) return waiting
  if (snapshot.needsApproval) return 'Awaiting approval'
  const last = snapshot.history[0]?.outcome
  return last === 'failed' ? 'Failed' : last === 'interrupted' ? 'Interrupted' : null
}

export function groupOf(row: Summary, sessions: RecentSession[] = []): Group {
  if (attentionReason(row, sessions.find(s => s.waiting)?.waiting)) return 'needs-you'
  if (row.external ? row.external.state === 'running'
    : row.snapshot?.history[0]?.outcome === 'starting' || sessions.some(s => s.running)) return 'running'
  return row.runs ? 'ran' : 'idle'
}

export type AgentNotice = { key: string; name: string; reason: string; asOf?: string }

export type ManagedAttention = Record<string, { name: string; reason: string | null; runs: string[] }>

/** Select only fields that can change a notice. A coverage patch checks just its own agents. */
export function updateAttention(previous: ManagedAttention, next: DraftList, ids?: string[]): ManagedAttention {
  let result: ManagedAttention = ids ? previous : {}
  const covered = new Set(next.calendarDuplicates?.ids)
  function update(id: string, name: string) {
    const snapshot = next.portfolio?.[id]
    const runs = snapshot ? [...linkedRuns(snapshot)].map(link => link.runId) : []
    const value = { name, reason: covered.has(id) ? null : attentionReason({ snapshot }), runs }
    if (ids && sameData(previous[id], value)) return
    if (result === previous) result = { ...previous }
    result[id] = value
  }
  if (ids) {
    const proposals = new Set(next.calendarDuplicates?.candidates)
    for (const id of ids) {
      if (previous[id] && (next.portfolio?.[id] || proposals.has(id))) update(id, previous[id].name)
    }
  } else for (const draft of next.drafts) update(draft.id, draft.definition.name)
  return result
}

export function agentNotices(managed: ManagedAttention, standing: StandingList | null, waiting: Record<string, string>) {
  const notices: AgentNotice[] = []
  for (const [key, agent] of Object.entries(managed)) {
    const run = agent.runs.find(id => waiting[id])
    const reason = run ? waiting[run] : agent.reason
    if (reason) notices.push({ key, name: agent.name, reason })
  }
  for (const external of standing?.agents ?? []) {
    const reason = attentionReason({ external })
    if (reason) notices.push({
      key: external.key, name: external.name, reason,
      asOf: external.freshness.kind === 'as-of' ? external.freshness.at : undefined,
    })
  }
  return notices
}
