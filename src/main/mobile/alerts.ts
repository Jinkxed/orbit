import { createHash } from 'node:crypto'
import { stmt } from '../store/db'
import type { MobileState } from './explore'
import { mobileDisplay, summaryCards } from './home'
import type { MobileDeps } from './run'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const active = (state: MobileState) => state === 'working' || state === 'needsYou'

// A provider start or a new send begins a turn. Taking the first end in
// that turn keeps duplicate end events from changing its identity or time.
function summaryEvent({ db }: MobileDeps, session: string, state: MobileState) {
  // A working snapshot establishes visibility only. It never generates an alert.
  if (state === 'working') return { identity: null }
  const runId = session.split(':')[0]!
  const turn = stmt(db, `SELECT coalesce((
      SELECT max(seq) FROM events WHERE run_id = ?1 AND type = 'message' AND seq > started
        AND json_extract(payload, '$.role') = 'user'
        AND json_extract(payload, '$.historical') IS NULL AND json_extract(payload, '$.steer') IS NULL
    ), started) AS seq FROM (
      SELECT coalesce(max(seq), 0) AS started FROM events WHERE run_id = ?1 AND type = 'turn.started'
    )`).get(runId)?.seq
  if (state === 'needsYou') {
    const open = stmt(db, `SELECT id, created_at FROM pending_requests WHERE run_id = ? AND state = 'open'
      ORDER BY created_at DESC, rowid DESC`).all(runId)
    return { identity: [turn, open[0]], open: open.map(row => JSON.stringify([turn, row.id, row.created_at])) }
  }

  const failure = state === 'failed' ? stmt(db, 'SELECT status, ended_at FROM runs WHERE id = ?').get(runId) : undefined
  if (failure?.status === 'interrupted') return { identity: [turn, 'interrupted'] }

  const end = stmt(db, `SELECT seq, coalesce(
      CAST(round(unixepoch(json_extract(payload, '$.completedAt'), 'subsec') * 1000) AS INTEGER),
      CASE WHEN json_extract(payload, '$.replayed') IS NULL THEN at END
    ) AS at FROM events WHERE run_id = ? AND type = ? AND seq > ? ORDER BY seq LIMIT 1`)
    .get(runId, state === 'idle' ? 'turn.completed' : 'run.failed', turn ?? 0)
  // A launch or delivery can fail directly in Orbit. Use its recorded failure
  // time only if there was no provider end. A replay with unknown time stays unknown.
  const at = end ? end.at : failure?.ended_at
  return { identity: [turn, end?.seq ?? failure?.ended_at], at: typeof at === 'number' ? at : undefined }
}

export function mobileAlerts(deps: MobileDeps, peer: string, display = mobileDisplay(deps)) {
  // Keep links from older phones valid and give both endpoints the same keys.
  const link = (session: string) => digest([peer, session])
  type Entry = ReturnType<typeof summaryCards>[number]['entry']
  type Item = { key: string; state: MobileState; event: string; at?: number }
  type Identity = { entry: Entry; item: Item; open?: Set<string> }
  let identities = new Map<string, Identity>()
  let revision = deps.controlRevision?.()

  function summarize(runs: ReturnType<typeof display>['runs']) {
    const cards = summaryCards(runs)
    const counts = { working: 0, needsYou: 0, completed: 0, failed: 0 }
    const working: typeof cards = []
    const settled: typeof cards = []
    for (const card of cards) {
      const { state } = card
      counts[state === 'idle' ? 'completed' : state]++
      const list = active(state) ? working : settled
      if (list.length < 200) list.push(card)
    }
    return { cards, counts, selected: working.concat(settled).slice(0, 200) }
  }

  type Sample = { runs: ReturnType<typeof display>['runs']; cards: ReturnType<typeof summaryCards>; summary: ReturnType<typeof summarize>['counts'] & {
    items: Item[]; available: boolean; registeredDevice: boolean; registeredActivity: boolean; failedPush: boolean
  } }
  let sample: Sample | undefined
  function snapshot() {
    const current = deps.controlRevision?.()
    if (current !== revision) {
      revision = current
      identities.clear()
      sample = undefined
    }
    const { runs } = display()
    if (sample?.runs === runs) return sample
    const { cards, counts, selected } = summarize(runs)
    const next = new Map<string, Identity>()
    const items = selected.map(({ entry, session, state }) => {
      const before = identities.get(session)
      if (before && before.entry === entry) {
        next.set(session, before)
        return before.item
      }
      const key = before?.item.key ?? link(session)
      const { identity, at, open } = summaryEvent(deps, session, state)
      // Closing a subset of requests keeps the event the phone already saw.
      const observed = before?.open
      const event = observed && open?.length && open.every(id => observed.has(id))
        ? before.item.event : digest([key, session, state, identity])
      const item = { key, state, event, at }
      next.set(session, { entry, item, open: open && new Set(open) })
      return item
    })
    identities = next
    const summary = {
      ...counts, items, available: false, registeredDevice: false, registeredActivity: false, failedPush: false,
    }
    return sample = { runs, cards, summary }
  }

  return {
    summary() {
      return { status: 'ok', explore: JSON.stringify(snapshot().summary) }
    },
    foreground(request: Record<string, unknown>) {
      const { cards, summary } = snapshot()
      const session = typeof request.session === 'string'
        ? cards.find(card => link(card.session) === request.session)?.session
        : undefined
      const viewing = cards.find(card => card.session === request.id)
      return { status: 'ok', session, explore: JSON.stringify({ ...summary, viewing: viewing && link(viewing.session) }) }
    },
  }
}
