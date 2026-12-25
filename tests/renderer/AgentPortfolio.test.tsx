import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import * as outside from '../../src/shared/outside'
import { deferred } from '../deferred'
import { dt, outsideRow } from './helpers'
import type { RunningJob } from '../../src/renderer/agents/running'
import { Scorecard } from '../../src/renderer/agents/Scorecard'
import { Agents } from '../../src/renderer/agents/Agents'
import * as weekly from '../../src/renderer/agents/weekly'
import { summarize } from '../../src/renderer/agents/weekly'
import type { StandingAgent, StandingList } from '../../src/shared/standing'
import type { ChangeEvent, OutsideRow } from '../../src/shared/types'
import type { DraftList, PortableBridge } from '../../src/shared/portableAgents'

const monday = Date.parse('2026-12-21T05:00:00Z')
const now = monday + 3600000
const attempt = {
  id: 'one', at: monday, trigger: 'scheduled', outcome: 'completed', runId: 'r', sessionLink: null,
  costUsd: 2, activeMs: 120000,
} as const
const snapshot = { folder: '/Projects/Atlas', provider: 'codex' as const, history: [attempt] }
const entry = { id: 'a', name: 'Reviewer', snapshot }
const assumptions = { minutes: { a: 15 }, useful: { one: monday }, rate: 60 }

it('keeps time saved separate from execution, charges for unconfirmed runs and withholds incomplete totals', () => {
  expect(summarize(entry, monday, now, assumptions)).toMatchObject({ cost: 2, runtime: 120000, net: 13, saved: 900000, roi: 6.5 })
  expect(summarize(entry, monday, now, { ...assumptions, useful: {} })).toMatchObject({ net: -2, saved: 0, roi: -1 })
  const free = { ...snapshot, history: [{ ...attempt, costUsd: 0 }] }
  expect(summarize({ ...entry, snapshot: free }, monday, now, assumptions)).toMatchObject({ net: 15, roi: null })
  const unpriced = { ...snapshot, history: [{ ...attempt, costUsd: null }] }
  expect(summarize({ ...entry, snapshot: unpriced }, monday, now, assumptions)).toMatchObject({ net: null, roi: null, runtime: 120000, saved: 900000 })
  const full = { ...snapshot, history: Array.from({ length: 10 }, (_, i) => ({ ...attempt, id: String(i) })) }
  expect(summarize({ ...entry, snapshot: full }, monday, now, assumptions))
    .toMatchObject({ count: 10, partial: true, runtime: null, cost: null, net: null, saved: null })
})

const latest = { id: 'latest', at: new Date(now).toISOString(), result: 'ok' as const, opens: true }
const external: StandingAgent = {
  key: 'claude-desktop:brief', name: 'Brief', provider: 'claude', source: 'claude-desktop',
  schedule: '0 9 * * *', enabled: true, state: 'scheduled', lastRun: latest, nextRunAt: null,
  runs: [{ ...latest, id: 'old', at: new Date(monday - 1).toISOString() }], opens: true, freshness: { kind: 'live' },
}

it('counts a provider trigger ahead of its listing only once as the listing catches up', () => {
  const row = { id: external.key, name: external.name, external }
  expect(summarize(row, monday, now, assumptions).count).toBe(1)
  expect(summarize({ ...row, external: { ...external, runs: [latest] } }, monday, now, assumptions).count).toBe(1)
  const sunday = { ...latest, at: new Date(monday - 1).toISOString() }
  expect(summarize({ ...row, external: { ...external, runs: [sunday] } }, monday, now, assumptions).count).toBe(0)
})

function mount() {
  const data: DraftList = {
    drafts: [{ id: 'a', revision: 1, updatedAt: new Date(now).toISOString(),
      definition: { schemaVersion: 2, name: entry.name, instructions: 'Review new work.' } }],
    portfolio: { a: { ...snapshot, history: [attempt, { ...attempt, id: 'old', at: monday - 1 }] } },
    problems: [], model: null,
  }
  let change: (event: ChangeEvent) => void
  const list = vi.fn(async (ids?: string[]) => {
    const next = structuredClone(data)
    if (ids) next.portfolio = Object.fromEntries(Object.entries(next.portfolio!).filter(([id]) => ids.includes(id)))
    return next
  })
  const bridge = {
    portable: { list } as unknown as PortableBridge,
    onChange: (cb: typeof change) => { change = cb; return () => {} },
  }
  const standing: StandingList = { agents: [external], problems: [] }
  const onGoTo = vi.fn()
  const investigation = vi.fn(async () => {})
  const byRun = new Map<string, OutsideRow>()
  const managedWork = { active: new Map<string, outside.SessionFamily>(), running: [] as RunningJob[] }
  const view = (focus?: { key: string }, at = now) => <Agents bridge={bridge} timeZone="America/New_York" focus={focus ?? null}
    standing={standing} onInvestigate={investigation}
    errors={[]} running={[]} now={at} onRefresh={vi.fn()} onOpen={vi.fn()} onGoTo={onGoTo} byRun={byRun} managedWork={managedWork} />
  const { rerender } = render(view())
  return { list, data, standing, minute: () => rerender(view(undefined, now + 60000)), onGoTo, investigation, byRun, managedWork, boardChange: () => rerender(view(undefined, now + 10)), focus: (key?: string) => rerender(view(key ? { key } : undefined)), emit: (event: ChangeEvent) => act(async () => change(event)) }
}

it('combines Home filters, reviews only results since local Monday and recalculates with local assumptions', async () => {
  mount()
  await screen.findByText('Reviewer')
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
  click('Managed by Orbit')
  click('Anthropic only')
  expect(screen.queryByText('Reviewer')).toBeNull()
  expect(screen.queryAllByRole('region')).toHaveLength(0)
  click('Anthropic only')
  fireEvent.click(screen.getByText('Reviewer'))
  expect(screen.getAllByRole('button', { name: /Open session for/ })[0]!.querySelector('svg')).toBeTruthy()
  fireEvent.click(screen.getByRole('checkbox', { name: /Useful result/ }))
  click('Adjust assumptions')
  fireEvent.change(screen.getByLabelText('Reviewer minutes saved'), { target: { value: '15' } })
  const table = within(screen.getByRole('table', { name: 'Weekly agent value' }))
  expect(table.getByText('650%')).toBeVisible()
  expect(table.getByText('$13.00')).toBeVisible()
  fireEvent.change(screen.getByRole('slider'), { target: { value: '100' } })
  expect(table.getByText('$23.00')).toBeVisible()
  expect(table.getByText('2m')).toBeVisible()
  expect(table.getByText('15m')).toBeVisible()
  click('Reset assumptions')
  expect(table.getByText('Set minutes saved')).toBeVisible()
})

it('leaves a removed selection closed and skips summaries while browsing templates', async () => {
  const { standing, boardChange, minute } = mount()
  fireEvent.click(await screen.findByText('Brief'))
  expect(screen.getByRole('complementary', { name: 'Brief' })).toBeVisible()
  standing.agents = []
  boardChange()
  standing.agents = [external]
  boardChange()
  expect(screen.queryByRole('complementary')).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: 'Templates' }))
  const summaries = vi.spyOn(weekly, 'summarize')
  summaries.mockClear()
  minute()
  expect(summaries).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('tab', { name: 'ROI' }))
  expect(summaries).toHaveBeenCalled()
  summaries.mockRestore()
})

it('keeps a search result visible alongside the unsaved editor after consuming the landing', async () => {
  const { focus } = mount()
  fireEvent.click(await screen.findByText('Reviewer'))
  fireEvent.click(screen.getByRole('button', { name: 'Manage agent' }))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Unsaved' } })
  focus(external.key)
  focus()
  expect(screen.getByText('Brief')).toBeVisible()
  expect(screen.getByLabelText('Name')).toHaveValue('Unsaved')
})

it('coalesces hidden changes, patching only linked sessions even when pricing arrives after completion', async () => {
  const { list, data, emit } = mount()
  await screen.findByText('Reviewer')
  expect(list).toHaveBeenCalledTimes(1)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    data.portfolio!.a!.history[0]!.outcome = 'handed_off'
    await emit({ kind: 'portable' })
    await emit({ kind: 'managed' })
    expect(list).toHaveBeenCalledTimes(1)
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(list).toHaveBeenCalledTimes(2)
    await emit({ kind: 'sessions', runIds: ['elsewhere'] })
    expect(list).toHaveBeenCalledTimes(2)
    data.portfolio!.a!.history[0]!.outcome = 'completed'
    await emit({ kind: 'sessions', runIds: ['r'], settledAgentIds: ['a'] })
    expect(list).toHaveBeenCalledTimes(3)
    expect(list).toHaveBeenLastCalledWith(['a'])
    data.portfolio!.a!.history[0]!.costUsd = 6
    await emit({ kind: 'sessions', runIds: ['r'] })
    expect(screen.getByText('$6.00 API est.')).toBeVisible()
    expect(list).toHaveBeenCalledTimes(4)
    expect(list).toHaveBeenLastCalledWith(['a'])
    await emit({ kind: 'managed', agentId: 'a' })
    expect(list).toHaveBeenCalledTimes(5)
    expect(list).toHaveBeenLastCalledWith(['a'])
  } finally { hidden.mockRestore() }
})

it.each(['resolves', 'rejects'])('keeps a hidden update pending when an older read %s before the window returns', async result => {
  const { list, data, emit } = mount()
  await screen.findByText('Reviewer')
  const stale = structuredClone(data)
  const pending = deferred<DraftList>()
  list.mockReturnValueOnce(pending.promise)
  await emit({ kind: 'managed', agentId: 'a' })
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    data.portfolio!.a!.history[0] = { ...attempt, costUsd: 8 }
    await emit({ kind: 'managed-coverage', agentIds: ['a'] })
    await act(async () => {
      if (result === 'resolves') pending.resolve(stale)
      else pending.reject(new Error('Superseded read'))
    })
    expect(screen.queryByText(/Superseded read/)).toBeNull()
    expect(list).toHaveBeenCalledTimes(2)
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(list).toHaveBeenCalledTimes(3)
    expect(list).toHaveBeenLastCalledWith(['a'])
    expect(screen.getByText('$8.00 API est.')).toBeVisible()
  } finally { hidden.mockRestore() }
})

it('renders just the card with new coverage and ignores a late handoff after archive', async () => {
  const { list, data, emit, boardChange } = mount()
  await screen.findByText('Reviewer')
  data.drafts.push({ ...data.drafts[0]!, id: 'b', definition: { schemaVersion: 2, name: 'Second', instructions: 'Inspect updates.' } })
  data.portfolio!.b = { ...snapshot, history: [{ ...attempt, runId: 'other' }] }
  await emit({ kind: 'portable' })
  const renders = vi.spyOn(weekly, 'activity')
  try {
    boardChange()
    data.portfolio!.a!.history[0]!.costUsd = 7
    await emit({ kind: 'managed-coverage', agentIds: ['a'] })
    expect(list).toHaveBeenLastCalledWith(['a'])
    expect(screen.getByText('$7.00 API est.')).toBeVisible()
    expect(renders.mock.calls.map(([s]) => s.id)).toEqual(['a'])
  } finally { renders.mockRestore() }
  delete data.portfolio!.a
  data.drafts.shift()
  await emit({ kind: 'portable', archivedId: 'a' })
  const count = list.mock.calls.length
  await emit({ kind: 'managed', agentId: 'a' })
  expect(list).toHaveBeenCalledTimes(count)
  expect(screen.getByText('Second')).toBeVisible()
})

it('opens the provider card independently of its app link and closes its detail panel', async () => {
  mount()
  await screen.findByText('Reviewer')
  fireEvent.click(screen.getByRole('button', { name: 'Brief' }))
  const panel = within(screen.getByRole('complementary', { name: 'Brief' }))
  expect(panel.getByRole('button', { name: 'Open Brief' })).toBeEnabled()
  fireEvent.click(panel.getByRole('button', { name: 'Close panel' }))
  expect(screen.queryByRole('complementary')).toBeNull()
})

it('keeps assumptions closed on entry to ROI until explicitly opened', async () => {
  mount()
  await screen.findByText('Reviewer')
  const view = (name: string) => fireEvent.click(screen.getByRole('tab', { name }))
  const panel = () => screen.queryByRole('complementary', { name: 'Assumptions' })
  view('ROI')
  expect(panel()).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Show assumptions' }))
  expect(panel()).toBeVisible()
  view('Overview')
  view('ROI')
  expect(panel()).toBeNull()
})

it('opens the agent panel from both a metric and the name button in the ROI row', async () => {
  mount()
  await screen.findByText('Reviewer')
  fireEvent.click(screen.getByRole('tab', { name: 'ROI' }))
  const row = within(screen.getByRole('row', { name: /Reviewer/ }))
  fireEvent.click(row.getByRole('cell', { name: '2m' }))
  expect(screen.getByRole('complementary', { name: 'Reviewer' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
  fireEvent.click(row.getByRole('button', { name: 'Reviewer' }))
  expect(screen.getByRole('complementary', { name: 'Reviewer' })).toBeVisible()
})

it('opens the panel from the activity cell of an unconfigured ROI draft', async () => {
  const { data, emit } = mount()
  await screen.findByText('Reviewer')
  delete data.portfolio!.a
  await emit({ kind: 'portable' })
  fireEvent.click(screen.getByRole('tab', { name: 'ROI' }))
  fireEvent.click(screen.getByRole('cell', { name: 'No attempts this week' }))
  const panel = within(screen.getByRole('complementary', { name: 'Reviewer' }))
  expect(panel.getByText('Review new work.')).toBeVisible()
  expect(panel.getByRole('button', { name: 'Manage agent' })).toBeEnabled()
})

it('groups ROI by manager and keeps activity-only provider rows out of the return calculation', async () => {
  mount()
  await screen.findByText('Reviewer')
  fireEvent.click(screen.getByRole('tab', { name: 'ROI' }))
  const managed = within(screen.getByRole('region', { name: 'Orbit Managed' }))
  expect(managed.getByRole('table')).toHaveTextContent('Reviewer')
  expect(managed.getByRole('table')).not.toHaveTextContent('Brief')
  const provider = within(screen.getByRole('region', { name: '3rd Party Agents' }))
  expect(provider.getByText('Activity only')).toBeVisible()
  fireEvent.click(provider.getByRole('button', { name: /Brief.*1 attempt/ }))
  expect(screen.getByRole('complementary', { name: 'Brief' })).toHaveTextContent('Provider history includes activity only')
})

it('calculates portfolio ROI from totals, sorts by return and excludes incomplete evidence', () => {
  const rows = [2, 8, null].map((costUsd, i) => summarize({
    ...entry, id: String(i), name: 'Agent ' + i, snapshot: { ...snapshot, history: [{ ...attempt, costUsd }] },
  }, monday, now, { ...assumptions, minutes: { [i]: 15 } }))
  render(<Scorecard rows={rows} select={vi.fn()} />)
  expect(screen.getByText('200%')).toBeVisible()
  expect(screen.getByText(/2 of 3 agents included/)).toBeVisible()
  const table = within(screen.getByRole('table'))
  const sort = table.getByRole('button', { name: 'ROI' })
  fireEvent.click(sort)
  expect(table.getAllByRole('rowheader').map(el => el.querySelector('button')?.textContent)).toEqual(['Agent 0', 'Agent 1', 'Agent 2'])
  fireEvent.click(sort)
  expect(table.getAllByRole('rowheader').map(el => el.querySelector('button')?.textContent)).toEqual(['Agent 1', 'Agent 0', 'Agent 2'])
})

it('groups all sources by status, marks managed cards and removes the last running card on an approval request', async () => {
  const { data, emit, byRun, boardChange, list, onGoTo } = mount()
  await screen.findByText('Reviewer')
  const add = (name: string) => {
    data.drafts.push({ ...data.drafts[0]!, id: name, definition: { schemaVersion: 2, name, instructions: 'Check notes.' } })
  }
  add('Idle')
  add('Active')
  add('Draft')
  add('Failed')
  data.portfolio!.Idle = { ...snapshot, history: [] }
  data.portfolio!.Failed = { ...snapshot, history: [{ ...attempt, runId: null, outcome: 'failed' }] }
  data.portfolio!.Active = { ...snapshot, history: [{ ...attempt, runId: 'live', outcome: 'handed_off' }] }
  const live = outsideRow({ id: 'live', kind: 'run', lastActivityAt: new Date(now).toISOString(), lastTurn: 'in_progress', processRunning: true })
  byRun.set('live', live)
  await emit({ kind: 'portable' })
  const regions = () => screen.getAllByRole('region').map(el => el.getAttribute('aria-label'))
  const cards = (name: string) => {
    const section = within(screen.getByRole('region', { name }))
    const items = section.getAllByRole('listitem').filter(el => el.hasAttribute('aria-label'))
    expect(section.getByRole('heading', { name }).nextElementSibling).toHaveTextContent(String(items.length))
    return items.map(el => el.getAttribute('aria-label'))
  }
  expect(regions()).toEqual(['Needs you', 'Running', 'Ran this week', 'Idle'])
  expect(cards('Needs you')).toEqual(['Failed', 'Draft'])
  expect(cards('Running')).toEqual(['Active'])
  expect(cards('Ran this week')).toEqual(['Reviewer', 'Brief'])
  expect(cards('Idle')).toEqual(['Idle'])
  for (const name of ['Failed', 'Draft', 'Active', 'Reviewer', 'Idle']) {
    const card = within(screen.getByRole('listitem', { name }))
    expect(card.getByRole('img', { name: 'Orbit Managed' })).toBeVisible()
  }
  expect(within(screen.getByRole('listitem', { name: 'Brief' })).queryByRole('img', { name: 'Orbit Managed' })).toBeNull()
  expect(screen.getByRole('listitem', { name: 'Draft' })).toHaveTextContent('Needs you')
  const active = within(screen.getByRole('listitem', { name: 'Active' }))
  fireEvent.click(active.getByRole('button', { name: 'Sessions of Active' }))
  const session = () => within(screen.getByRole('list', { name: 'Recent sessions of Active' })).getByRole('button')
  session().focus()
  expect(session()).toHaveFocus()
  byRun.set('live', { ...live, needsYou: true, waitingReason: 'approval' })
  boardChange()
  expect(regions()).toEqual(['Needs you', 'Ran this week', 'Idle'])
  expect(session()).toHaveFocus()
  expect(cards('Needs you')).toEqual(['Active', 'Failed', 'Draft'])
  expect(screen.getByText(/Approval ·/)).toBeVisible()
  fireEvent.click(screen.getByText('Review session'))
  expect(onGoTo).toHaveBeenCalledWith({ ref: { type: 'run', id: 'live' } })
  expect(list).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByText('Review draft'))
  expect(screen.getByLabelText('Name')).toHaveValue('Draft')
})

it('opens the newest linked session past quiet checks and unfolds distinct older conversations newest first', async () => {
  const { data, emit, onGoTo, byRun } = mount()
  await screen.findByText('Reviewer')
  data.portfolio!.a!.history = [
    { ...attempt, id: 'quiet', at: now, outcome: 'quiet', runId: null },
    { ...attempt, id: 'again', at: now - 1000 },
    attempt,
    { ...attempt, id: 'previous', runId: 'older', at: monday - 1 },
  ]
  byRun.set('r', outsideRow({ id: 'r', title: 'Fresh brief' }))
  byRun.set('older', outsideRow({ id: 'older', title: 'Last week' }))
  await emit({ kind: 'portable' })
  fireEvent.click(screen.getByText('Latest session'))
  expect(onGoTo).toHaveBeenCalledExactlyOnceWith({ ref: { type: 'run', id: 'r' } })
  fireEvent.click(screen.getByText('2 sessions'))
  const list = within(screen.getByRole('list', { name: 'Recent sessions of Reviewer' }))
  expect(list.getAllByRole('button').map(b => b.textContent)).toEqual(['Fresh brief', 'Last week'])
  fireEvent.click(list.getByText('Last week'))
  expect(onGoTo).toHaveBeenLastCalledWith({ ref: { type: 'run', id: 'older' } })
  fireEvent.click(screen.getByRole('button', { name: 'Manage Reviewer' }))
  expect(screen.getByLabelText('Name')).toHaveValue('Reviewer')
})

it('keeps a persistent conversation available when quiet checks fill the history window', async () => {
  const { data, emit, onGoTo, byRun } = mount()
  await screen.findByText('Reviewer')
  data.portfolio!.a = {
    ...snapshot, runId: 'persistent',
    history: Array.from({ length: 10 }, (_, i) => ({ ...attempt, id: String(i), runId: null, outcome: 'quiet' })),
  }
  byRun.set('persistent', outsideRow({ id: 'persistent', lastActivityAt: new Date(monday - 1).toISOString() }))
  await emit({ kind: 'portable' })
  expect(screen.getByText('Partial history')).toBeVisible()
  expect(screen.getByText('1 session')).toBeVisible()
  fireEvent.click(screen.getByText('Latest session'))
  expect(onGoTo).toHaveBeenCalledExactlyOnceWith({ ref: { type: 'run', id: 'persistent' } })
})

it('reuses session placements across unrelated board changes and recomputes only the affected agent', async () => {
  const { data, emit, byRun, boardChange } = mount()
  await screen.findByText('Reviewer')
  data.drafts.push({ ...data.drafts[0]!, id: 'b', definition: { schemaVersion: 2, name: 'Monitor', instructions: 'Check results.' } })
  data.portfolio!.b = { ...snapshot, history: [{ ...attempt, runId: 'second' }] }
  for (const id of ['r', 'second']) byRun.set(id, outsideRow({ id, kind: 'run' }))
  await emit({ kind: 'portable' })
  const placement = vi.spyOn(outside, 'sessionPlacement')
  try {
    boardChange()
    expect(placement).not.toHaveBeenCalled()
    byRun.set('second', outsideRow({ id: 'second', kind: 'run', needsYou: true }))
    boardChange()
    expect(placement.mock.calls.map(([row]) => row.id)).toEqual(['second'])
  } finally { placement.mockRestore() }
})

it('sends Review session to the waiting child and clears the alert when the child finishes', async () => {
  const { managedWork, byRun, boardChange, onGoTo } = mount()
  await screen.findByText('Reviewer')
  const parent = outsideRow({ id: 'r', kind: 'run', lastActivityAt: new Date(now).toISOString() })
  const child = outsideRow({ ...parent, id: 'child', parentId: 'r', needsYou: true, waitingReason: 'question' })
  byRun.set('r', parent)
  managedWork.active.set('r', outside.sessionFamilies([parent, child], now)[0]!)
  boardChange()
  expect(screen.getByText(/Question ·/)).toBeVisible()
  fireEvent.click(screen.getByText('Review session'))
  expect(onGoTo).toHaveBeenCalledExactlyOnceWith({ ref: { type: 'run', id: 'child' } })
  managedWork.active.clear()
  boardChange()
  expect(screen.getByText('Latest session')).toBeVisible()
})

it('keeps the headline menu available when a session starts waiting for approval', async () => {
  const { byRun, boardChange } = mount()
  await screen.findByText('Reviewer')
  const live = outsideRow({ id: 'r', kind: 'run', lastActivityAt: new Date(now).toISOString(), lastTurn: 'in_progress', processRunning: true })
  byRun.set('r', live)
  boardChange()
  fireEvent.click(screen.getByRole('button', { name: /Headline metric for Reviewer/ }))
  expect(screen.getByRole('listbox')).toHaveFocus()
  byRun.set('r', { ...live, needsYou: true, waitingReason: 'approval' })
  boardChange()
  expect(within(screen.getByRole('region', { name: 'Needs you' })).getByRole('listbox')).toHaveFocus()
})

it('keeps quiet checks out of runs and distinguishes an unapproved revision from a paused schedule', async () => {
  const { data, emit } = mount()
  await screen.findByText('Reviewer')
  data.portfolio!.a = { ...snapshot, history: [{ ...attempt, outcome: 'quiet', runId: null }] }
  await emit({ kind: 'portable' })
  const section = (name: string) => screen.getByRole('region', { name })
  expect(section('Idle')).toHaveTextContent('Reviewer')
  expect(section('Ran this week')).toHaveTextContent('Brief')
  expect(screen.getByRole('listitem', { name: 'Reviewer' })).not.toHaveTextContent('1 run')
  data.portfolio!.a = { ...snapshot, history: [{ ...attempt, outcome: 'failed', runId: null }] }
  await emit({ kind: 'portable' })
  expect(screen.getByRole('listitem', { name: 'Reviewer' })).toHaveTextContent('Failed')
  expect(screen.getByRole('listitem', { name: 'Reviewer' })).not.toHaveTextContent('1 run')
  data.portfolio!.a = { ...snapshot, needsApproval: true }
  await emit({ kind: 'portable' })
  expect(section('Needs you')).toHaveTextContent('Reviewer')
  expect(screen.queryByRole('region', { name: 'Idle' })).toBeNull()
  expect(screen.getByText('Latest session')).toBeVisible()
  fireEvent.click(screen.getByText('Review revision'))
  expect(screen.getByLabelText('Name')).toHaveValue('Reviewer')
})

it('keeps a refused check out of runs and opens a live conversation during revision review', async () => {
  const refused = { ...attempt, outcome: 'failed' as const, notDispatched: true as const }
  expect(summarize({ ...entry, snapshot: { ...snapshot, history: [refused] } }, monday, now, assumptions))
    .toMatchObject({ runs: 0, count: 1 })
  const { data, emit, byRun, onGoTo } = mount()
  await screen.findByText('Reviewer')
  data.portfolio!.a = { ...snapshot, needsApproval: true,
    history: [attempt, { ...attempt, id: 'previous', runId: 'older', at: monday - 1 }] }
  byRun.set('older', outsideRow({ id: 'older', lastActivityAt: new Date(now).toISOString(), lastTurn: 'in_progress', processRunning: true }))
  await emit({ kind: 'portable' })
  expect(screen.getByText('Review revision')).toBeVisible()
  fireEvent.click(screen.getByText('Open session'))
  expect(onGoTo).toHaveBeenCalledExactlyOnceWith({ ref: { type: 'run', id: 'older' } })
})

it('opens a failure without a session, starts a separate diagnosis and keeps the chosen attempt distinct', async () => {
  const { data, investigation, emit, list, onGoTo } = mount()
  await screen.findByText('Reviewer')
  const agent = data.portfolio!.a!
  agent.history = [
    { ...attempt, outcome: 'failed', runId: null, notDispatched: true, folder: snapshot.folder,
      failure: 'The selected model is unavailable.' },
    { ...attempt, id: 'earlier', trigger: 'manual', at: monday - 1, outcome: 'failed',
      folder: '/Projects/River', failure: 'Upload refused.', sessionLink: 'orbit://session/codex/earlier' },
  ]
  await emit({ kind: 'managed', agentId: 'a' })
  const card = within(screen.getByRole('listitem', { name: 'Reviewer' }))
  fireEvent.click(card.getByRole('button', { name: /^Failed/ }))
  const details = () => within(screen.getByRole('region', { name: 'Failure details' }))
  expect(details().getByText('The selected model is unavailable.')).toBeVisible()
  expect(details().getByRole('heading', { name: 'Failed' })).toBeVisible()
  expect(details().queryByText(/test-model/)).toBeNull()
  expect(investigation).not.toHaveBeenCalled()
  const pending = deferred()
  investigation.mockReturnValueOnce(pending.promise)
  const investigate = () => details().getByRole('button', { name: 'Investigate' })
  expect(details().getByText('The selected model is unavailable.')).toAppearBefore(investigate())
  await act(async () => fireEvent.click(investigate()))
  fireEvent.click(screen.getByRole('button', { name: /Failed manual run/ }))
  fireEvent.click(card.getByRole('button', { name: /^Failed/ }))
  expect(details().getByRole('button')).toBeDisabled()
  expect(investigation).toHaveBeenCalledTimes(1)
  expect(investigation).toHaveBeenCalledWith({ id: 'a', revision: 1 }, 'one')
  await act(async () => pending.reject(new Error('Cannot start this model.')))
  expect(details().getByRole('alert')).toHaveTextContent('Cannot start this model.')
  expect(details().getByRole('alert')).toAppearBefore(investigate())
  fireEvent.click(screen.getByRole('button', { name: /Failed manual run/ }))
  expect(details().queryByRole('alert')).toBeNull()
  expect(details().getByText('Upload refused.')).toBeVisible()
  await act(async () => fireEvent.click(investigate()))
  expect(investigation).toHaveBeenLastCalledWith({ id: 'a', revision: 1 }, 'earlier')
  fireEvent.click(card.getByRole('button', { name: /^Failed/ }))
  expect(details().getByText('The selected model is unavailable.')).toBeVisible()
  expect(onGoTo).not.toHaveBeenCalled()
  expect(list).toHaveBeenCalledTimes(2)
})

it('keeps a selected failure across new results and handles older failures with no saved error', async () => {
  const { data, investigation, emit } = mount()
  await screen.findByText('Reviewer')
  data.portfolio!.a!.history.push({ ...attempt, id: 'previous', at: monday - 2, outcome: 'failed',
    folder: snapshot.folder, notDispatched: true, sessionLink: 'orbit://session/codex/unrelated' })
  await emit({ kind: 'managed', agentId: 'a' })
  fireEvent.click(screen.getByText('Reviewer'))
  expect(screen.queryByText('Investigate')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /Failed scheduled run/ }))
  expect(screen.getByText(/didn’t record an error/)).toBeVisible()
  await act(async () => fireEvent.click(screen.getByText('Investigate')))
  expect(investigation).toHaveBeenCalledWith({ id: 'a', revision: 1 }, 'previous')
  data.portfolio!.a!.history.unshift({ ...attempt, id: 'new', outcome: 'failed', failure: 'New failure' })
  await emit({ kind: 'managed', agentId: 'a' })
  const card = within(screen.getByRole('listitem', { name: 'Reviewer' }))
  fireEvent.click(card.getByRole('button', { name: /^Failed/ }))
  data.portfolio!.a!.history.unshift({ ...attempt, id: 'subsequent' })
  await emit({ kind: 'managed', agentId: 'a' })
  expect(screen.getByText('New failure')).toBeVisible()
})

const card = (name: string) => screen.getByRole('listitem', { name })
const region = (name: string) => screen.getByRole('region', { name })
async function drag(from: HTMLElement, to: HTMLElement) {
  const dataTransfer = dt()
  fireEvent.dragStart(from, { dataTransfer })
  fireEvent.dragOver(to, { dataTransfer })
  await act(async () => fireEvent.drop(to, { dataTransfer }))
  fireEvent.dragEnd(from, { dataTransfer })
}

it('groups across statuses, suggests a common folder and remembers the name, membership and card actions', async () => {
  const { data, emit, list, onGoTo, focus } = mount()
  await screen.findByText('Reviewer')
  data.drafts.push({ ...data.drafts[0]!, id: 'b', definition: { schemaVersion: 2, name: 'Second', instructions: 'Inspect updates.' } })
  data.portfolio!.b = { ...snapshot, history: [] }
  await emit({ kind: 'portable' })
  const reads = list.mock.calls.length
  fireEvent.click(screen.getByRole('button', { name: 'Sessions of Reviewer' }))
  await drag(card('Reviewer'), card('Second'))
  const input = screen.getByRole('textbox', { name: 'Group name' })
  expect(input).toHaveFocus()
  expect(input).toHaveValue('Atlas')
  fireEvent.change(input, { target: { value: '  Launch  ' } })
  await act(async () => fireEvent.keyDown(input, { key: 'Enter' }))
  expect(within(region('Launch')).getByRole('list', { name: 'Recent sessions of Reviewer' })).toBeVisible()
  fireEvent.click(within(card('Reviewer')).getByRole('button', { name: 'Latest session' }))
  expect(onGoTo).toHaveBeenCalledWith({ ref: { type: 'run', id: 'r' } })
  await drag(card('Brief'), card('Reviewer'))
  expect(within(region('Launch')).getByRole('listitem', { name: 'Brief' })).toBeVisible()
  expect(list).toHaveBeenCalledTimes(reads)
  fireEvent.click(screen.getByRole('tab', { name: 'ROI' }))
  expect(screen.queryByRole('region', { name: 'Launch' })).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: 'Overview' }))
  fireEvent.click(screen.getByRole('button', { name: 'Anthropic only' }))
  expect(within(region('Launch')).getAllByRole('listitem')).toHaveLength(1)
  focus('a')
  expect(card('Reviewer')).toHaveAttribute('data-flash')
  focus()
  data.portfolio!.a!.history[0]!.outcome = 'failed'
  await emit({ kind: 'managed', agentId: 'a' })
  expect(within(region('Launch')).getByRole('listitem', { name: 'Reviewer' })).toHaveTextContent('Failed')
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Remove Brief from group' })))
  expect(within(region('Ran this week')).getByRole('listitem', { name: 'Brief' })).toBeVisible()
  await drag(card('Second'), region('Ran this week'))
  expect(screen.queryByRole('region', { name: 'Launch' })).toBeNull()
  expect(within(region('Idle')).getByRole('listitem', { name: 'Second' })).toBeVisible()
  expect(within(region('Needs you')).getByRole('listitem', { name: 'Reviewer' })).toBeVisible()
})

it('rejects unrelated and no-op drops, and dissolves a mixed group without extra provider reads', async () => {
  const { list } = mount()
  await screen.findByText('Reviewer')
  const save = vi.spyOn(localStorage, 'setItem')
  try {
    await drag(card('Brief'), card('Brief'))
    fireEvent.drop(card('Reviewer'), { dataTransfer: dt(['Files']) })
    expect(save).not.toHaveBeenCalled()
    await drag(card('Brief'), card('Reviewer'))
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Group name' }), { key: 'Escape' })
    await drag(card('Brief'), card('Reviewer'))
    expect(save).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'More actions for New group' }))
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Dissolve' })))
    expect(screen.queryByRole('region', { name: 'New group' })).toBeNull()
    expect(list).toHaveBeenCalledTimes(1)
    save.mockImplementationOnce(() => { throw new Error('Full') })
    await drag(card('Brief'), card('Reviewer'))
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save agent groups')
    expect(screen.queryByRole('region', { name: 'New group' })).toBeNull()
  } finally { save.mockRestore() }
})

it('refuses drops on background work and returns the survivor to its status section after archive', async () => {
  const { data, emit, managedWork, boardChange } = mount()
  await screen.findByText('Reviewer')
  managedWork.running.push({
    key: 'job', provider: 'codex', kind: 'agent', label: 'Testing', session: 'Build',
    ref: { type: 'run', id: 'background' }, startedAt: null,
  })
  boardChange()
  await drag(card('Reviewer'), card('Brief'))
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Group name' }), { key: 'Escape' })
  const job = card('Testing in Build')
  expect(job).not.toHaveAttribute('draggable')
  await drag(card('Brief'), job)
  expect(within(region('New group')).getAllByRole('listitem')).toHaveLength(2)
  data.drafts = []
  delete data.portfolio!.a
  await emit({ kind: 'portable', archivedId: 'a' })
  expect(screen.queryByRole('region', { name: 'New group' })).toBeNull()
  expect(within(region('Ran this week')).getByRole('listitem', { name: 'Brief' })).toBeVisible()
})

it('distinguishes an unreadable member from an archive even when another draft is damaged', async () => {
  const { data, emit } = mount()
  await screen.findByText('Reviewer')
  await drag(card('Reviewer'), card('Brief'))
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Group name' }), { key: 'Escape' })
  const reviewer = data.drafts.pop()!
  data.unreadableIds = ['a', 'other']
  data.problems = ['Could not read local drafts']
  await emit({ kind: 'portable' })
  expect(within(region('New group')).getByRole('listitem', { name: 'Brief' })).toBeVisible()
  data.drafts.push(reviewer)
  data.unreadableIds = ['other']
  await emit({ kind: 'portable' })
  data.drafts = []
  await emit({ kind: 'portable', archivedId: 'a' })
  expect(screen.queryByRole('region', { name: 'New group' })).toBeNull()
  expect(within(region('Ran this week')).getByRole('listitem', { name: 'Brief' })).toBeVisible()
})

it.each(['loading', 'unavailable'])('keeps a named group as the drop target while a provider is %s', async state => {
  const { data, emit, standing } = mount()
  await screen.findByText('Reviewer')
  await drag(card('Reviewer'), card('Brief'))
  const input = screen.getByRole('textbox', { name: 'Group name' })
  fireEvent.change(input, { target: { value: 'Reports' } })
  await act(async () => fireEvent.keyDown(input, { key: 'Enter' }))
  standing.agents = []
  if (state === 'unavailable') standing.problems = [{ source: external.source, message: 'Unavailable' }]
  data.drafts.push({ ...data.drafts[0]!, id: 'b', definition: { schemaVersion: 2, name: 'Second', instructions: 'Inspect updates.' } })
  await emit({ kind: 'portable' })
  await drag(card('Second'), card('Reviewer'))
  expect(within(region('Reports')).getAllByRole('listitem')).toHaveLength(2)
  standing.agents = [external]
  standing.problems = []
  await emit({ kind: 'portable' })
  expect(within(region('Reports')).getAllByRole('listitem')).toHaveLength(3)
})
