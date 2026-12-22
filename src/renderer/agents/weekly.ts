import { useMemo, useState } from 'react'
import type { AgentDraft, DraftList } from '../../shared/portableAgents'
import { STANDING_RUNS_MAX, type StandingAgent } from '../../shared/standing'
import { formatHours } from '../../shared/schedule'
import { formatUsd } from '../../shared/cost'

type Snapshot = NonNullable<DraftList['portfolio']>[string]
type Assumptions = { metrics?: Record<string, string>; rate: number; minutes: Record<string, number>; useful: Record<string, number> }
const storageKey = 'orbit.agents.assumptions.v1'
const defaults = (): Assumptions => ({ rate: 60, minutes: {}, useful: {} })

function load(): Assumptions {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (data && Number.isFinite(data.rate) && data.rate >= 0 && data.minutes && data.useful) return data
  } catch { /* Storage may be unavailable. */ }
  return defaults()
}

export function useAssumptions(start: number) {
  const [values, set] = useState(load)
  const [failed, setFailed] = useState(false)
  return useMemo(() => {
    function save(next: Assumptions) {
      next.useful = Object.fromEntries(Object.entries(next.useful).filter(([, at]) => at >= start))
      set(next)
      try {
        localStorage.setItem(storageKey, JSON.stringify(next))
        setFailed(false)
      } catch { setFailed(true) }
    }
    return {
      values, failed,
      metric: (id: string, metric: string) => save({ ...values, metrics: { ...values.metrics, [id]: metric } }),
      rate: (rate: number) => save({ ...values, rate }),
      minutes: (id: string, minutes: number) => save({ ...values, minutes: { ...values.minutes, [id]: minutes } }),
      confirm: (id: string, at: number, checked: boolean) => {
        const useful = { ...values.useful }
        if (checked) useful[id] = at
        else delete useful[id]
        save({ ...values, useful })
      },
      reset: () => save({ ...defaults(), useful: values.useful, metrics: values.metrics }),
    }
  }, [values, failed, start])
}

export type Controls = ReturnType<typeof useAssumptions>
export type Entry = { id: string; name: string; draft?: AgentDraft; snapshot?: Snapshot; external?: StandingAgent }
export type Summary = ReturnType<typeof summarize>

/** Count confirmed results only. Even ten entries could mean the eleventh was evicted. */
export function summarize(entry: Entry, start: number, now: number, values: Assumptions) {
  const { snapshot, external, id } = entry
  const attempts = (snapshot?.history ?? []).filter(a => a.at >= start && a.at <= now)
  // A provider can report a new trigger before that run reaches its history listing.
  const recent = new Map(external?.runs.map(run => [run.id, run]))
  if (external?.lastRun && !recent.has(external.lastRun.id)) recent.set(external.lastRun.id, external.lastRun)
  const thisWeek = [...recent.values()].filter(r => Date.parse(r.at) >= start && Date.parse(r.at) <= now)
  const count = external ? thisWeek.length : attempts.length
  // Keep checks in the bounded accounting history, but only label executions as runs.
  const runs = external ? thisWeek.filter(r => r.result !== 'skipped').length
    : attempts.filter(a => !a.notDispatched && a.runId && a.outcome !== 'quiet' && a.outcome !== 'filtered').length
  const partial = count >= STANDING_RUNS_MAX
  const useful = attempts.filter(a => a.outcome === 'completed' && values.useful[a.id] === a.at).length
  const minutes = values.minutes[id] ?? 0
  const total = (field: 'activeMs' | 'costUsd') =>
    !partial && attempts.length && attempts.every(a => a[field] != null) ? attempts.reduce((sum, a) => sum + a[field]!, 0) : null
  const cost = total('costUsd')
  const runtime = total('activeMs')
  const saved = !partial && attempts.length && minutes > 0 ? useful * minutes * 60000 : null
  const net = cost !== null && saved !== null ? saved * values.rate / 3600000 - cost : null
  const roi = returnOnCost(net, cost)
  const reason = partial ? 'Partial history' : external ? 'Provider history only' : !count ? 'No attempts this week'
    : !minutes ? 'Set minutes saved' : cost === null ? 'Cost unavailable' : null
  return { ...entry, attempts, count, runs, partial, useful, minutes, cost, runtime, saved, net, roi, reason }
}

export function returnOnCost(net: number | null, cost: number | null) {
  return net !== null && cost !== null && cost > 0 ? net / cost : null
}

export const hours = (ms: number | null) => ms === null ? '—' : formatHours(ms)
export const dollars = (usd: number | null) => usd === null ? '—' : formatUsd(usd)
export const outcomes = (n: number) => n === 1 ? '1 useful outcome' : `${n} useful outcomes`
export function activity(s: Summary, noun: 'attempt' | 'run' = 'attempt') {
  const count = noun === 'run' ? s.runs : s.count
  if (!count) return s.partial ? `No recent ${noun}s` : `No ${noun}s this week`
  return `${count} ${s.partial ? 'recent ' : ''}${noun}${count === 1 ? '' : 's'}`
}
